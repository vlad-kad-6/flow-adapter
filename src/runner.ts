import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openSession, type Session } from './browser.ts';
import { download, ensureProject, generateBatch } from './flow.ts';

/** A prompt, or an edit of a local image (sent alone, with the image attached). */
export type PromptItem = string | { prompt: string; ref: string };

export interface RunOptions {
  accounts: string[];
  prompts: PromptItem[];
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
}

export interface JobResult {
  index: number;
  prompt: string;
  account?: string;
  file?: string;
  error?: string;
}

/** Sliding-window limiter: at most `limit` units (images) in any 60 s window. */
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
  const queue = opts.prompts.map((p, index) => ({ prompt: typeof p === 'string' ? p : p.prompt, ref: typeof p === 'string' ? undefined : p.ref, index, attempts: 0 }));
  const results: JobResult[] = queue.map(({ prompt, index }) => ({ index, prompt }));
  const pad = String(opts.prompts.length - 1).length;
  const batchSize = Math.min(opts.batchSize, opts.perMinute);
  // Edits go one per message (one attachment each); plain prompts are batched up to batchSize.
  const take = () => {
    if (!queue.length) return [];
    if (queue[0]!.ref) return queue.splice(0, 1);
    const n = queue.findIndex((j) => j.ref);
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

      await Promise.all(
        pages.map(async (page, tab) => {
          const tag = `${account}#${tab}`;
          if (tab > 0) await page.goto(projectUrl, { waitUntil: 'domcontentloaded' });
          for (let jobs = take(); jobs.length; jobs = take()) {
            // Unique per batch so the project search returns only this batch's images.
            const token = `fb${randomBytes(3).toString('hex')}`;
            const items = jobs.map((job, n) => ({ job, name: `${token}_${n}`, prompt: job.prompt, ref: job.ref }));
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
                const file = `${String(it.job.index).padStart(pad, '0')}.${ext}`;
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
