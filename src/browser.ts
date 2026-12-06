import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';

// A real browser is spawned by us and Playwright attaches over CDP. Launching through
// Playwright adds --enable-automation / navigator.webdriver, and Google refuses sign-in there.
export const BROWSER_BIN = process.env.FLOW_BROWSER ?? '/usr/bin/brave';
export const PROFILES_DIR = resolve(process.env.FLOW_PROFILES_DIR ?? resolve(import.meta.dirname, '../profiles'));

export interface Session {
  browser: Browser;
  context: BrowserContext;
  proc: ChildProcess;
  close(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => ok(port));
    });
    srv.on('error', fail);
  });
}

export function profileDir(account: string): string {
  const dir = resolve(PROFILES_DIR, account);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function spawnBrowser(account: string, url: string, extraArgs: string[] = [], port?: number): ChildProcess {
  const args = [
    `--user-data-dir=${profileDir(account)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--hide-crash-restore-bubble',
    // Several agent tabs run at once; background tabs must not be throttled.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    ...(port ? [`--remote-debugging-port=${port}`] : []),
    ...extraArgs,
    url,
  ];
  return spawn(BROWSER_BIN, args, { stdio: 'ignore' });
}

export async function openSession(account: string, opts: { hidden?: boolean } = {}): Promise<Session> {
  const port = await freePort();
  // Off-screen instead of headless: Google treats headless as a bot much more aggressively.
  const extra = opts.hidden ? ['--window-position=-2400,-2400', '--window-size=1600,1000'] : ['--window-size=1600,1000'];
  const proc = spawnBrowser(account, 'about:blank', extra, port);

  let browser: Browser | undefined;
  for (let i = 0; i < 60 && !browser; i++) {
    await new Promise((r) => setTimeout(r, 500));
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => undefined);
  }
  if (!browser) {
    proc.kill();
    throw new Error(`[${account}] browser did not expose CDP on :${port}`);
  }
  const context = browser.contexts()[0];
  return {
    browser,
    context,
    proc,
    async close() {
      // Graceful Browser.close so the profile isn't marked as crashed and old tabs don't come back.
      const cdp = await browser.newBrowserCDPSession().catch(() => undefined);
      await cdp?.send('Browser.close').catch(() => {});
      await new Promise((r) => (proc.exitCode !== null ? r(null) : (proc.once('exit', r), setTimeout(r, 10_000))));
      proc.kill();
    },
  };
}
