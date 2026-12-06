import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { openSession, type Session } from './browser.ts';
import { download, ensureProject, generateBatch } from './flow.ts';
import { generateVideo, VideoError, type VideoSpec } from './video.ts';

/** An image prompt, an edit of a local image (`ref`, sent alone with the image attached), or a video (sent alone). */
export type Item = { kind: 'image'; prompt: string; ref?: string } | ({ kind: 'video' } & VideoSpec);
type VideoItem = Extract<Item, { kind: 'video' }>;

export interface RunOptions {
  accounts: string[];
  items: Item[];
  outDir: string;
  project: string;
  tabsPerAccount: number;
  batchSize: number;
  perMinute: number;
  retries: number;
  hidden: boolean;
  aspect: string;
  /** What the video is: sent at the top of every agent message. */
  context?: string;
  /** Model sheet of the recurring hero, attached to every batch message (not to edits). */
  characterRef?: string;
  /** Videos: highest price, in Flow credits, to approve for one clip. */
  maxCredits?: number;
  /** Videos: stop at the price question and decline it. */
  dryRun?: boolean;
}

export interface JobResult {
  index: number;
  prompt: string;
  account?: string;
  file?: string;
  /** Videos: the clip's name in the Flow project. */
  name?: string;
  /** Videos: the price Flow asked, in credits. */
  credits?: number;
  /** Videos, dry run: whether the clip would be approved. */
  note?: string;
  error?: string;
}

/** Sliding-window limiter: at most `limit` units (images, clips) in any 60 s window. */
class RateLimiter {
  private stamps: number[] = [];
  private chain = Promise.resolve();
  private limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }

  acquire(units: number): Promise<void> {
    const next = this.chain.then(async () => {
      for (;;) {
        const now = Date.now();
        this.stamps = this.stamps.filter((t) => now - t < 60_000);
        if (this.stamps.length + units <= this.limit) break;
        const freeAt = this.stamps[this.stamps.length + units - this.limit - 1];
        await new Promise((r) => setTimeout(r, 60_000 - (now - freeAt) + 50));
      }
      const now = Date.now();
      for (let i = 0; i < units; i++) this.stamps.push(now);
    });
    this.chain = next;
    return next;
  }
}

const log = (tag: string, msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} [${tag}] ${msg}`);

export async function run(opts: RunOptions): Promise<JobResult[]> {
  mkdirSync(opts.outDir, { recursive: true });
  type Job = { item: Item; index: number; attempts: number };
  const queue: Job[] = opts.items.map((item, index) => ({ item, index, attempts: 0 }));
  const results: JobResult[] = opts.items.map((item, index) => ({ index, prompt: item.prompt }));
  const pad = String(opts.items.length - 1).length;
  const fileName = (index: number, ext: string) => `${String(index).padStart(pad, '0')}.${ext}`;
  const batchSize = Math.min(opts.batchSize, opts.perMinute);
  // Edits and videos go one per message (their own attachments); image prompts are batched up to batchSize.
  const solo = (j: Job) => j.item.kind === 'video' || !!j.item.ref;
  const take = () => {
    if (!queue.length) return [];
    if (solo(queue[0]!)) return queue.splice(0, 1);
    const n = queue.findIndex(solo);
    return queue.splice(0, Math.min(batchSize, n < 0 ? queue.length : n));
  };

  const runAccount = async (account: string) => {
    let session: Session | undefined;
    try {
      session = await openSession(account, { hidden: opts.hidden });
      const first = session.context.pages()[0] ?? (await session.context.newPage());
      const projectUrl = await ensureProject(first, opts.project);
      log(account, `project "${opts.project}" → ${projectUrl}`);

      const limiter = new RateLimiter(opts.perMinute);
      const pages = [first];
      for (let i = 1; i < opts.tabsPerAccount; i++) pages.push(await session.context.newPage());

      const imageBatch = async (page: Page, tag: string, jobs: Job[]) => {
        // Unique per batch so the project search returns only this batch's images.
        const token = `fb${randomBytes(3).toString('hex')}`;
        const items = jobs.map((job, n) => ({ job, name: `${token}_${n}`, prompt: job.item.prompt, ref: job.item.kind === 'image' ? job.item.ref : undefined }));
        for (const job of jobs) job.attempts++;

        await limiter.acquire(jobs.length);
        log(tag, `→ batch ${token}: #${jobs.map((j) => j.index).join(', #')}`);
        let missing = items;
        try {
          const res = await generateBatch(page, token, items, opts.aspect, opts.context ?? '', opts.characterRef ?? '');
          for (const it of items) {
            const img = res.found.get(it.name);
            if (!img) continue;
            const { body, ext } = await download(session!.context, img.url);
            const file = fileName(it.job.index, ext);
            writeFileSync(join(opts.outDir, file), body);
            Object.assign(results[it.job.index], { account, file, error: undefined });
          }
          missing = items.filter((it) => !res.found.has(it.name));
          log(tag, `✓ batch ${token}: ${items.length - missing.length}/${items.length}` +
            (missing.length ? ` · agent: ${res.reply.replace(/\s+/g, ' ').slice(-160)}` : ''));
        } catch (e) {
          log(tag, `✗ batch ${token}: ${(e as Error).message.split('\n')[0]}`);
          // A broken page state is the usual cause; reload before the next batch.
          await page.goto(projectUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        for (const { job } of missing) {
          results[job.index].error = `not generated after ${job.attempts} attempt(s)`;
          if (job.attempts <= opts.retries) queue.push(job);
        }
      };

      const videoJob = async (page: Page, tag: string, job: Job) => {
        const token = `fv${randomBytes(3).toString('hex')}`;
        const result = results[job.index]!;
        job.attempts++;
        await limiter.acquire(1);
        log(tag, `→ video ${token}: #${job.index}`);
        let charged = false;
        try {
          const res = await generateVideo(page, token, job.item as VideoItem, {
            aspect: opts.aspect,
            context: opts.context ?? '',
            maxCredits: opts.maxCredits ?? 12,
            dryRun: !!opts.dryRun,
          });
          const price = res.quote ? `${res.quote.credits} credits` : 'price not confirmed: Flow did not ask';
          Object.assign(result, { account, name: res.name, credits: res.quote?.credits, error: undefined });
          if (!res.url) {
            result.note = res.problems?.length ? `would decline: ${res.problems.join('; ')}` : 'would approve';
            log(tag, `dry run ${token}: ${price}, ${result.note} · plan: ${res.quote?.plan.slice(-200) ?? '?'}`);
            return;
          }
          charged = true;
          const { body, ext } = await download(session!.context, res.url);
          result.file = fileName(job.index, ext);
          writeFileSync(join(opts.outDir, result.file), body);
          log(tag, `✓ video ${token}: ${price} → ${result.file}`);
        } catch (e) {
          charged ||= e instanceof VideoError && e.charged;
          if (charged) result.name = `${token}_0`;
          result.error = `${(e as Error).message.split('\n')[0]} (attempt ${job.attempts})`;
          log(tag, `✗ video ${token}: ${result.error}`);
          await page.goto(projectUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
          // A clip Flow was told to make is never re-requested: it may still land, and a retry could pay twice.
          if (!charged && job.attempts <= opts.retries) queue.push(job);
        }
      };

      await Promise.all(
        pages.map(async (page, tab) => {
          const tag = `${account}#${tab}`;
          if (tab > 0) await page.goto(projectUrl, { waitUntil: 'domcontentloaded' });
          for (let jobs = take(); jobs.length; jobs = take()) {
            if (jobs[0]!.item.kind === 'video') await videoJob(page, tag, jobs[0]!);
            else await imageBatch(page, tag, jobs);
          }
        }),
      );
    } catch (e) {
      log(account, `account failed: ${(e as Error).message}`);
    } finally {
      await session?.close();
    }
  };

  await Promise.all(opts.accounts.map(runAccount));
  writeFileSync(join(opts.outDir, 'manifest.json'), JSON.stringify(results, null, 2));
  return results;
}
