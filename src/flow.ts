import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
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

export const agentPanel = (page: Page) => page.locator('flow-agent-panel');
const agentEditor = (page: Page) => agentPanel(page).locator('.ProseMirror[contenteditable="true"]');

/**
 * Starts a fresh agent session, so context does not pile up: "New session" (edit_square) sits in the header
 * in the older UI and behind the session history button (forum) in the current one.
 */
export async function newSession(page: Page): Promise<void> {
  const panel = agentPanel(page);
  const fresh = iconButton(panel, 'edit_square').first();
  if (!(await fresh.isVisible().catch(() => false))) await iconButton(panel, 'forum').first().click().catch(() => {});
  if (await fresh.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false)) {
    await fresh.click();
    await page.waitForTimeout(1000);
  }
}

/** Sends a message to the agent. Returns the reply count before it, for `isIdle`. */
export async function send(page: Page, text: string, tag: string): Promise<number> {
  const panel = agentPanel(page);
  await agentEditor(page).click();
  await page.keyboard.insertText(text);
  if (process.env.FLOW_DEBUG_DIR) await page.screenshot({ path: `${process.env.FLOW_DEBUG_DIR}/${tag}-send.png` });
  const replies = await iconButton(panel, 'thumb_up').count();
  await iconButton(panel, 'arrow_forward').last().click();
  return replies;
}

/** The session may hold earlier replies: done = one more feedback row (thumb_up) than before, and no stop button. */
export async function isIdle(page: Page, replies: number): Promise<boolean> {
  const panel = agentPanel(page);
  return (await iconButton(panel, 'thumb_up').count()) > replies && (await iconButton(panel, 'stop').count()) === 0;
}

export interface BatchItem {
  name: string;
  prompt: string;
  /** Image to edit: attached to the agent message (the item is then sent alone). */
  ref?: string;
}

export interface BatchResult {
  found: Map<string, { url: string; width: number; height: number }>;
  reply: string;
}

/** The video the images belong to, so every frame is drawn in its world (era, place, looks, style). */
export const contextBlock = (context: string) => (context ? [`Context: ${context}`, ''] : []);

export function editMessage(item: BatchItem, aspect: string, context = ''): string {
  return [
    ...contextBlock(context),
    `Edit the attached image and generate exactly one new image from it, aspect ratio ${aspect}.`,
    'Do not ask questions and do not make extra variants.',
    `Instructions: ${item.prompt}`,
    `After the image is generated, rename it to the exact filename: ${item.name}`,
  ].join('\n');
}

/**
 * Attaches a local image to the agent message. The panel's add button opens the project asset picker;
 * its Upload button takes the file (copied under a unique name first), then the uploaded item is picked
 * and added to the prompt as an ingredient.
 */
export async function attachImage(page: Page, file: string, label: string): Promise<void> {
  const named = join(mkdtempSync(join(tmpdir(), 'flow-ref-')), `${label}${extname(file) || '.jpg'}`);
  copyFileSync(file, named);
  const panel = agentPanel(page);
  const before = await panel.locator('img').count();
  await iconButton(panel, 'add').first().click();
  const overlay = page.locator('.cdk-overlay-container');
  const upload = overlay.locator('button:has(mat-icon:text-is("upload"))').first();
  await upload.waitFor({ timeout: 15_000 });
  const chooser = page.waitForEvent('filechooser', { timeout: 15_000 });
  await upload.click();
  await (await chooser).setFiles(named);

  // The upload appears in the picker list (button.asset-item) under its file name, with a spinner until it is
  // processed. Filter the list down to the upload by name so nothing else can be picked by mistake.
  const search = overlay.locator('input.search-input');
  const item = overlay.locator('button.asset-item', { has: page.locator('.asset-title', { hasText: label }) }).first();
  for (let i = 0; i < 30; i++) {
    await search.fill(label);
    await page.waitForTimeout(1500);
    if (await item.isVisible().catch(() => false)) break;
  }
  await item.waitFor({ timeout: 30_000 });
  for (let i = 0; i < 120 && (await item.locator('mat-spinner').count()); i++) await page.waitForTimeout(1000);
  const listed = await overlay.locator('button.asset-item').count();
  if (listed !== 1) throw new Error(`picker search for ${label} lists ${listed} items`);
  // Clicking the item usually adds it and closes the picker; if the picker stays open, use its Add button.
  await item.click();
  if (await search.waitFor({ state: 'hidden', timeout: 5000 }).then(() => false, () => true))
    await overlay.locator('button:has-text("Добавить в запрос"), button:has-text("Add to prompt")').first().click({ timeout: 15_000 });
  for (let i = 0; i < 60; i++) {
    if ((await panel.locator('img').count()) > before && !(await search.isVisible().catch(() => false))) return;
    await page.waitForTimeout(500);
  }
  throw new Error('attachment preview did not appear');
}

export function batchMessage(items: BatchItem[], aspect: string, context = '', characterRef = false): string {
  const list = items.map((it) => `filename: ${it.name}\nprompt: ${it.prompt}`).join('\n\n');
  return [
    ...contextBlock(context),
    ...(characterRef
      ? [
          'Character reference: the attached image is the model sheet of the recurring hero of this video. In every item where the hero appears, draw the hero exactly as on the sheet: same head, hair, glasses, clothes, colours and proportions, same flat drawing style. Take only the look from the sheet; the scene, pose, framing and everything else come from the item prompt. Do not edit or re-output the sheet itself.',
          '',
        ]
      : []),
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
export async function generateBatch(page: Page, token: string, items: BatchItem[], aspect: string, context = '', characterRef = ''): Promise<BatchResult> {
  await newSession(page);
  const edit = items.length === 1 && items[0]!.ref ? items[0]! : null;
  if (edit) await attachImage(page, edit.ref!, `up_${token}`);
  else if (characterRef) await attachImage(page, characterRef, `up_${token}_hero`);
  const replies = await send(page, edit ? editMessage(edit, aspect, context) : batchMessage(items, aspect, context, !!characterRef), token);
  const deadline = Date.now() + GEN_TIMEOUT_MS;
  await page.waitForTimeout(3000);
  while (!(await isIdle(page, replies))) {
    if (Date.now() > deadline) throw new Error('agent reply timed out');
    await page.waitForTimeout(1500);
  }
  const reply = (await agentPanel(page).innerText()).slice(-400);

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

/** Filters the project grid by `query`. Results come as a short "text matches" section; the rest hide behind "Show more results". */
export async function searchFor(page: Page, query: string): Promise<void> {
  const search = page.locator('input.search-input');
  await search.fill(query);
  await search.press('Enter');
  await page.waitForTimeout(2000);
  const more = page.locator('button:has-text("Показать другие результаты"), button:has-text("Show more results"), button:has-text("Show other results")').first();
  for (let i = 0; i < 10 && (await more.isVisible().catch(() => false)); i++) {
    await more.click().catch(() => {});
    await page.waitForTimeout(2000);
  }
}

/** Filters the project grid by `query` and collects tile name → image, scrolling through the virtual grid. */
export async function searchTiles(page: Page, query: string) {
  await searchFor(page, query);
  const tiles = new Map<string, { url: string; width: number; height: number }>();
  for (let i = 0; i < 20; i++) {
    const before = tiles.size;
    const batch = await page.evaluate((q) => {
      // Exact item names only: an uploaded reference (up_<token>…) must never match.
      const nameRe = new RegExp(`${q}_\\d+(?![\\w.-])`);
      return [...document.querySelectorAll('flow-tile-container')].flatMap((tile) => {
        // Older UI: span.footer-title; current UI: the name sits in the hover footer.
        const text = tile.querySelector('span.footer-title, flow-tile-hover-footer, .footer-overlay')?.textContent ?? '';
        const name = nameRe.exec(text)?.[0];
        const img = tile.querySelector<HTMLImageElement>('img[data-media-id], img.image, img[src*="flow-content.google/image/"]');
        return name && img?.src ? [[name, { url: img.src, width: img.naturalWidth, height: img.naturalHeight }] as const] : [];
      });
    }, query);
    for (const [name, img] of batch) tiles.set(name, img);
    if (i > 0 && tiles.size === before) break;
    await page.locator('flow-tile-container').last().scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(700);
  }
  return tiles;
}

export async function clearSearch(page: Page): Promise<void> {
  const search = page.locator('input.search-input');
  await search.fill('');
  await search.press('Enter');
}

export async function download(ctx: BrowserContext, url: string): Promise<{ body: Buffer; ext: string }> {
  // Grid thumbnails are resized webp (=s1600-rw); =s0 asks for the original. Video URLs carry no size suffix.
  const full = url.replace(/=s\d+(-rw)?$/, '=s0');
  let res = await ctx.request.get(full);
  if (!res.ok() && full !== url) res = await ctx.request.get(url);
  if (!res.ok()) throw new Error(`download ${res.status()} ${url.slice(0, 80)}`);
  const type = res.headers()['content-type'] ?? '';
  const ext = type.startsWith('video/') ? 'mp4' : type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
  return { body: await res.body(), ext };
}
