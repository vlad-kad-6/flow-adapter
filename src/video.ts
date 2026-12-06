import type { Locator, Page } from 'playwright-core';
import { agentPanel, attachImage, clearSearch, contextBlock, isIdle, newSession, searchFor, send } from './flow.ts';

const ASK_TIMEOUT_MS = Number(process.env.FLOW_VIDEO_ASK_TIMEOUT_MS ?? 6 * 60_000);
const VIDEO_TIMEOUT_MS = Number(process.env.FLOW_VIDEO_TIMEOUT_MS ?? 45 * 60_000);
const POLL_MS = 20_000;
/** The agent renames a clip once it is ready, but sometimes only when asked for the status. */
const STATUS_EVERY_MS = 2 * 60_000;

export interface VideoSpec {
  prompt: string;
  /** Start frame (local image). */
  first?: string;
  /** End frame (local image): the clip animates from `first` to `last`. */
  last?: string;
  seconds?: number;
  /** Flow video model, e.g. "Omni 1.2 Flash". Unset: the default from the Flow agent settings. */
  model?: string;
  /** e.g. 720p, 360p. Unset: Flow's default. */
  resolution?: string;
  /** What the clip must not have. */
  negative?: string;
}

export interface VideoOptions {
  aspect: string;
  context: string;
  /** Highest price, in Flow credits, to approve for one clip. */
  maxCredits: number;
  /** Stop at the price question and decline it: shows what the clip would cost and spends nothing. */
  dryRun: boolean;
}

/** What Flow asks before it charges ("Generate 1 video for credits (12)?") and the agent's plan above it. */
export interface Quote {
  count: number;
  credits: number;
  plan: string;
}

export interface VideoResult {
  /** The clip's name in the Flow project. */
  name: string;
  /** Unset when Flow started the clip without asking (its "confirm before creating video" setting is off). */
  quote?: Quote;
  /** Download URL of the finished clip; unset on a dry run. */
  url?: string;
  /** Dry run: why the clip would be declined (empty: it would be approved). */
  problems?: string[];
}

/** A failed clip. `charged`: Flow was told to generate it, so a retry could pay twice. */
export class VideoError extends Error {
  charged: boolean;
  constructor(message: string, charged: boolean) {
    super(message);
    this.charged = charged;
  }
}

export function videoMessage(v: VideoSpec, token: string, aspect: string, context = ''): string {
  const settings = [`aspect ratio ${aspect}`, v.seconds && `duration ${v.seconds} seconds`, v.resolution && `resolution ${v.resolution}`, '1 result'];
  const frames =
    v.first && v.last
      ? `Use the first attached image (up_${token}_first) as the FIRST frame and the second attached image (up_${token}_last) as the LAST frame, and animate between them.`
      : v.first
        ? `Use the attached image (up_${token}_first) as the first frame and animate it.`
        : '';
  return [
    ...contextBlock(context),
    `Generate exactly one video${v.model ? ` with the ${v.model} model` : ''}. Settings for this one video: ${settings.filter(Boolean).join(', ')}.`,
    'Do not ask questions, do not generate any images and do not make extra variants.',
    frames,
    `Prompt: ${v.prompt}`,
    v.negative ? `Avoid: ${v.negative}` : '',
    `After the video is generated, rename it to the exact filename: ${token}_0`,
  ]
    .filter(Boolean)
    .join('\n');
}

const statusMessage = (name: string) =>
  `Is the video you just generated ready? If it is, rename it to the exact filename: ${name}. Do not generate anything new.`;

/**
 * Reads the price question out of the panel text: the agent's part sits between our message (it ends with
 * the filename) and the approve option; the question is its last line with a count and a price.
 */
export function parseQuote(panelText: string, token: string, approveLabel: string): Quote | undefined {
  const mine = `exact filename: ${token}_0`;
  const start = panelText.lastIndexOf(mine);
  const end = approveLabel ? panelText.lastIndexOf(approveLabel) : -1;
  if (start < 0 || end < start) return undefined;
  // Icon ligatures (arrow_forward_ios, check) come through as text lines of their own.
  const lines = panelText.slice(start + mine.length, end).split('\n').map((l) => l.trim()).filter((l) => l && !/^[a-z_]+$/.test(l));
  const q = lines.findLastIndex((l) => /\?$/.test(l) && (l.match(/\d+/g)?.length ?? 0) >= 2);
  if (q < 0) return undefined;
  const nums = lines[q]!.match(/\d+/g)!.map(Number);
  return { count: nums[0]!, credits: nums[nums.length - 1]!, plan: lines.slice(0, q).join(' ') };
}

/** Why the quoted clip must not be approved; empty when it matches the request. */
export function checkQuote(q: Quote, v: VideoSpec, opts: Pick<VideoOptions, 'aspect' | 'maxCredits'>): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const problems = [
    q.count !== 1 && `${q.count} videos instead of 1`,
    !(q.credits <= opts.maxCredits) && `${q.credits} credits, over the cap of ${opts.maxCredits}`,
    !!v.seconds && !new RegExp(`(^|\\D)${v.seconds}(\\s|-)?(s\\b|sec|second|сек)`, 'i').test(q.plan) && `the plan does not say ${v.seconds} seconds`,
    !q.plan.includes(opts.aspect) && `the plan does not say ${opts.aspect}`,
    !!v.model && !norm(q.plan).includes(norm(v.model)) && `the plan does not name ${v.model}`,
  ];
  return problems.filter((p): p is string => typeof p === 'string');
}

// The price question is a radio group: approve (check), always approve in this project (check), decline (close).
const optionRows = (page: Page) => agentPanel(page).locator('[role="radio"].option-row');
const declineRows = (page: Page) => optionRows(page).filter({ has: page.locator('mat-icon:text-is("close")') });
const startedClips = (page: Page) => agentPanel(page).locator('mat-icon:text-is("play_circle")');

async function newestQuestion(page: Page): Promise<{ approve: Locator; decline: Locator }> {
  const rows = optionRows(page);
  const n = await rows.count();
  const icons = await Promise.all([n - 3, n - 2, n - 1].map(async (i) => (i < 0 ? '' : ((await rows.nth(i).locator('mat-icon').first().textContent()) ?? '').trim())));
  if (icons.join() !== 'check,check,close') throw new VideoError(`unexpected price question options: ${icons.join(', ')}`, false);
  return { approve: rows.nth(n - 3), decline: rows.nth(n - 1) };
}

/**
 * The clip's download URL once a video tile with this exact name is in the project.
 * Video tiles have no <img>: the <video> element with a direct URL appears only on hover.
 */
export async function findVideo(page: Page, name: string): Promise<string> {
  await searchFor(page, name);
  try {
    const tile = page.locator('flow-tile-container', { has: page.locator('flow-video-tile') }).filter({ has: page.getByText(name, { exact: true }) }).first();
    if (!(await tile.isVisible().catch(() => false))) return '';
    await tile.hover().catch(() => {});
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(500);
      const src = await tile.evaluate((e) => e.querySelector('video')?.currentSrc || e.querySelector('video')?.getAttribute('src') || '').catch(() => '');
      if (src && !src.startsWith('blob:')) return src;
    }
    return '';
  } finally {
    await clearSearch(page).catch(() => {});
  }
}

/**
 * One clip through the agent: attach the frames, send the request, check the price question against the
 * request and approve it once, then wait for the clip under its name. Anything off before the approval is
 * declined, which costs nothing (an unanswered question is cancelled by Flow too).
 */
export async function generateVideo(page: Page, token: string, v: VideoSpec, opts: VideoOptions): Promise<VideoResult> {
  const name = `${token}_0`;
  let charged = false;
  try {
    await newSession(page);
    if (v.first) await attachImage(page, v.first, `up_${token}_first`);
    if (v.last) await attachImage(page, v.last, `up_${token}_last`);
    const declinesBefore = await declineRows(page).count();
    const startedBefore = await startedClips(page).count();
    let replies = await send(page, videoMessage(v, token, opts.aspect, opts.context), token);

    // 1. The price question. Without one the agent either did not start a clip, or Flow is set not to ask.
    let quote: Quote | undefined;
    for (const t0 = Date.now(); ; ) {
      await page.waitForTimeout(2000);
      if ((await declineRows(page).count()) > declinesBefore) break;
      if (await isIdle(page, replies)) {
        if ((await startedClips(page).count()) > startedBefore) {
          charged = true;
          break;
        }
        const reply = (await agentPanel(page).innerText()).slice(-300).replace(/\s+/g, ' ');
        throw new VideoError(`no price question, agent: ${reply}`, false);
      }
      if (Date.now() - t0 > ASK_TIMEOUT_MS) throw new VideoError('no price question in time', false);
    }
    if (!charged) {
      const { approve, decline } = await newestQuestion(page);
      quote = parseQuote(await agentPanel(page).innerText(), token, (await approve.getAttribute('aria-label')) ?? '');
      const problems = quote ? checkQuote(quote, v, opts) : ['could not read the price'];
      if (opts.dryRun || problems.length) {
        await decline.click();
        if (opts.dryRun) return { name, quote, problems };
        throw new VideoError(`declined: ${problems.join('; ')}`, false);
      }
      charged = true;
      await approve.click();
    }

    // 2. The clip under its name. Another price question now means the agent is offering a new clip: decline it.
    let declines = await declineRows(page).count();
    let lastAsk = Date.now();
    for (const deadline = Date.now() + VIDEO_TIMEOUT_MS; Date.now() < deadline; ) {
      await page.waitForTimeout(POLL_MS);
      const url = await findVideo(page, name);
      if (url) return { name, quote, url };
      if ((await declineRows(page).count()) > declines) {
        await declineRows(page).last().click();
        declines = await declineRows(page).count();
      }
      if (Date.now() - lastAsk > STATUS_EVERY_MS && (await isIdle(page, replies))) {
        replies = await send(page, statusMessage(name), token);
        lastAsk = Date.now();
      }
    }
    throw new VideoError(`not in the project after ${VIDEO_TIMEOUT_MS / 60_000} min`, true);
  } catch (e) {
    const err = e instanceof VideoError ? e : new VideoError((e as Error).message.split('\n')[0]!, charged);
    // A paid clip may still land later: its name is how to find it in the Flow project.
    if (err.charged) err.message = `${name}: ${err.message}`;
    throw err;
  }
}
