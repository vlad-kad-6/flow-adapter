import type { BrowserContext, Locator, Page } from 'playwright-core';

export const FLOW_URL = 'https://flow.google.com/';
const GEN_TIMEOUT_MS = Number(process.env.FLOW_GEN_TIMEOUT_MS ?? 600_000);

// Material icon ligatures are locale-independent, unlike aria-labels (the UI follows the account language).
const iconButton = (scope: Page | Locator, icon: string) => scope.locator(`button:has(mat-icon:text-is("${icon}"))`);

/** Opens the project with this name, creating (and renaming) a new one if none exists. Returns its URL. */
export async function ensureProject(page: Page, name: string): Promise<string> {
  await page.goto(FLOW_URL, { waitUntil: 'domcontentloaded' });
  if (/accounts\.google\.com|\/about/.test(page.url())) throw new Error('not logged in — run `login <account>` first');
  const newBtn = page.locator('button.new-project-button');
  await newBtn.waitFor({ timeout: 60_000 });
  await page.locator('a[href*="/project/"]').first().waitFor({ timeout: 10_000 }).catch(() => {});

  const href = await page.evaluate((wanted) => {
    for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href*="/project/"]')) {
      const title = (a.parentElement?.innerText ?? '').split('\n')[0].trim();
      if (title === wanted) return a.getAttribute('href');
    }
    return null;
  }, name);

  if (href) {
    await page.goto(new URL(href, FLOW_URL).toString(), { waitUntil: 'domcontentloaded' });
  } else {
    await newBtn.click();
    await page.waitForURL(/\/project\//, { timeout: 60_000 });
    const title = page.locator('input.editable-text-input').first();
    await title.waitFor({ timeout: 30_000 });
    await title.click();
    await title.fill(name);
    await title.press('Enter');
    await page.waitForTimeout(1500);
  }
  await agentEditor(page).waitFor({ timeout: 60_000 });
  return page.url();
}

const agentPanel = (page: Page) => page.locator('flow-agent-panel');
const agentEditor = (page: Page) => agentPanel(page).locator('.ProseMirror[contenteditable="true"]');

export interface BatchItem {
  name: string;
  prompt: string;
}

export interface BatchResult {
  found: Map<string, { url: string; width: number; height: number }>;
  reply: string;
}

export function batchMessage(items: BatchItem[], aspect: string): string {
  const list = items.map((it) => `filename: ${it.name}\nprompt: ${it.prompt}`).join('\n\n');
  return [
    `Generate ${items.length} separate images: exactly one image per item below, aspect ratio ${aspect}.`,
    'Do not ask questions, do not merge items, do not make extra variants.',
    'After the images are generated, rename each generated image to the exact filename given for its item.',
    '',
    list,
  ].join('\n');
}

/**
 * Sends a batch of prompts to a fresh agent session and resolves each item by its filename:
 * the agent renames the images, and the project search (by the batch token) finds them.
 */
export async function generateBatch(page: Page, token: string, items: BatchItem[], aspect: string): Promise<BatchResult> {
  const panel = agentPanel(page);
  await iconButton(panel, 'edit_square').first().click();
  await page.waitForTimeout(800);

  await agentEditor(page).click();
  await page.keyboard.insertText(batchMessage(items, aspect));
  await iconButton(panel, 'arrow_forward').last().click();

  // The agent is done when the feedback row (thumb_up) is rendered under its reply.
  await iconButton(panel, 'thumb_up').first().waitFor({ timeout: GEN_TIMEOUT_MS });
  const reply = (await panel.innerText()).slice(-400);

  const wanted = new Set(items.map((it) => it.name));
  const found = new Map<string, { url: string; width: number; height: number }>();
  // Renames can land a moment after the reply; poll the search a few times.
  for (let i = 0; i < 6 && found.size < wanted.size; i++) {
    await page.waitForTimeout(i ? 5000 : 1500);
    for (const [name, img] of await searchTiles(page, token)) if (wanted.has(name)) found.set(name, img);
  }
  await clearSearch(page);
  return { found, reply };
}

/** Filters the project grid by `query` and collects tile title → image, scrolling through the virtual grid. */
async function searchTiles(page: Page, query: string) {
  const search = page.locator('input.search-input');
  await search.fill(query);
  await search.press('Enter');
  await page.waitForTimeout(2000);

  const tiles = new Map<string, { url: string; width: number; height: number }>();
  for (let i = 0; i < 20; i++) {
    const before = tiles.size;
    const batch = await page.evaluate(() =>
      [...document.querySelectorAll('flow-tile-container')].flatMap((tile) => {
        const name = tile.querySelector('span.footer-title')?.textContent?.trim();
        const img = tile.querySelector<HTMLImageElement>('img[src*="flow-content.google/image/"]');
        return name && img ? [[name, { url: img.src, width: img.naturalWidth, height: img.naturalHeight }] as const] : [];
      }),
    );
    for (const [name, img] of batch) tiles.set(name, img);
    if (i > 0 && tiles.size === before) break;
    await page.locator('flow-tile-container').last().scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(700);
  }
  return tiles;
}

async function clearSearch(page: Page) {
  const search = page.locator('input.search-input');
  await search.fill('');
  await search.press('Enter');
}

export async function download(ctx: BrowserContext, url: string): Promise<{ body: Buffer; ext: string }> {
  const res = await ctx.request.get(url);
  if (!res.ok()) throw new Error(`download ${res.status()} ${url.slice(0, 80)}`);
  const type = res.headers()['content-type'] ?? '';
  const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
  return { body: await res.body(), ext };
}
