import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PROFILES_DIR, spawnBrowser } from './browser.ts';
import { type PromptItem, run } from './runner.ts';

const [cmd, ...rest] = process.argv.slice(2);

async function login(account: string) {
  if (!account) throw new Error('usage: login <account>');
  // CDP port is exposed so the DOM can be inspected while logged in; the login itself is manual.
  const port = Number(process.env.FLOW_CDP_PORT ?? 9333);
  const proc = spawnBrowser(account, 'https://flow.google.com/', [], port);
  console.log(`[${account}] log in in the opened window, then close it. (CDP :${port})`);
  await new Promise((r) => proc.on('exit', r));
  console.log(`[${account}] profile saved`);
}

async function gen(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      file: { type: 'string', short: 'f' },
      accounts: { type: 'string', short: 'a' },
      out: { type: 'string', short: 'o' },
      project: { type: 'string', default: 'automation' },
      tabs: { type: 'string', default: '1' },
      batch: { type: 'string', default: '10' },
      rpm: { type: 'string', default: '10' },
      retries: { type: 'string', default: '1' },
      aspect: { type: 'string', default: '16:9' },
      hidden: { type: 'boolean', default: false },
      'context-file': { type: 'string' },
      'character-ref': { type: 'string' },
    },
  });

  // One prompt per line; a JSON line {"prompt","ref"} edits the local image at ref.
  const parse = (l: string): PromptItem => (l.startsWith('{') ? (JSON.parse(l) as { prompt: string; ref: string }) : l);
  const prompts: PromptItem[] = [
    ...positionals,
    ...(values.file ? readFileSync(values.file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map(parse) : []),
  ];
  if (!prompts.length) throw new Error('no prompts: pass them as arguments or via -f prompts.txt (one per line)');

  const accounts = values.accounts?.split(',') ?? readdirSync(PROFILES_DIR);
  if (!accounts.length) throw new Error('no accounts: run `login <account>` first');

  const outDir = resolve(values.out ?? `out/${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
  console.log(`${prompts.length} prompt(s) · accounts: ${accounts.join(', ')} · out: ${outDir}`);
  const results = await run({
    accounts,
    prompts,
    outDir,
    project: values.project,
    tabsPerAccount: Number(values.tabs),
    batchSize: Number(values.batch),
    perMinute: Number(values.rpm),
    retries: Number(values.retries),
    hidden: values.hidden,
    aspect: values.aspect,
    context: values['context-file'] ? readFileSync(values['context-file'], 'utf8').trim() : '',
    characterRef: values['character-ref'] ?? '',
  });
  const failed = results.filter((r) => !r.file);
  console.log(`done: ${results.length - failed.length}/${results.length} ok → ${outDir}`);
  for (const f of failed) console.log(`  ✗ #${f.index}: ${f.error}`);
  process.exitCode = failed.length ? 1 : 0;
}

switch (cmd) {
  case 'login':
    await login(rest[0]);
    break;
  case 'gen':
    await gen(rest);
    break;
  default:
    console.log(`usage:
  node src/cli.ts login <account>                 open a browser to sign in; profile persists in profiles/<account>
  node src/cli.ts gen [prompts...] [-f file.txt]  generate images
      -a acc1,acc2   accounts (default: all in profiles/)
      -o dir         output dir (default: out/<timestamp>)
      --project name Flow project (default: automation)
      --batch 10     prompts per agent request (the agent renames images to match them)
      --rpm 10       max images per minute per account
      --tabs 1       parallel agent sessions per account
      --aspect 16:9  --hidden (off-screen window)
      --context-file what the video is (topic, era, style); sent at the top of every agent message
      --character-ref model sheet of the recurring hero, attached to every batch message`);
}
