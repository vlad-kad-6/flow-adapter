import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PROFILES_DIR, spawnBrowser } from './browser.ts';
import { type Item, type JobResult, run, type RunOptions } from './runner.ts';
import type { VideoSpec } from './video.ts';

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

const shared = {
  file: { type: 'string', short: 'f' },
  accounts: { type: 'string', short: 'a' },
  out: { type: 'string', short: 'o' },
  project: { type: 'string', default: 'automation' },
  tabs: { type: 'string', default: '1' },
  retries: { type: 'string', default: '1' },
  aspect: { type: 'string', default: '16:9' },
  hidden: { type: 'boolean', default: false },
  'context-file': { type: 'string' },
} as const;

type SharedValues = { file?: string; accounts?: string; out?: string; project: string; tabs: string; retries: string; aspect: string; hidden: boolean; 'context-file'?: string };

/** Non-empty lines of a list file; # starts a comment line. */
const lines = (file?: string) => (file ? readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : []);

async function execute(values: SharedValues, items: Item[], extra: Partial<RunOptions>, ok: (r: JobResult) => boolean) {
  if (!items.length) throw new Error('nothing to generate: pass prompts as arguments or via -f <file> (one per line)');
  const accounts = values.accounts?.split(',') ?? (existsSync(PROFILES_DIR) ? readdirSync(PROFILES_DIR) : []);
  if (!accounts.length) throw new Error('no accounts: run `login <account>` first');

  const outDir = resolve(values.out ?? `out/${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
  console.log(`${items.length} item(s) · accounts: ${accounts.join(', ')} · out: ${outDir}`);
  const results = await run({
    accounts,
    items,
    outDir,
    project: values.project,
    tabsPerAccount: Number(values.tabs),
    batchSize: 10,
    perMinute: 10,
    retries: Number(values.retries),
    hidden: values.hidden,
    aspect: values.aspect,
    context: values['context-file'] ? readFileSync(values['context-file'], 'utf8').trim() : '',
    ...extra,
  });
  const failed = results.filter((r) => !ok(r));
  console.log(`done: ${results.length - failed.length}/${results.length} ok → ${outDir}`);
  for (const f of failed) console.log(`  ✗ #${f.index}: ${f.error ?? 'not done'}`);
  process.exitCode = failed.length ? 1 : 0;
}

async function gen(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...shared,
      batch: { type: 'string', default: '10' },
      rpm: { type: 'string', default: '10' },
      'character-ref': { type: 'string' },
    },
  });
  // One prompt per line; a JSON line {"prompt","ref"} edits the local image at ref.
  const items: Item[] = [
    ...positionals.map((prompt): Item => ({ kind: 'image', prompt })),
    ...lines(values.file).map((l): Item => (l.startsWith('{') ? { kind: 'image', ...(JSON.parse(l) as { prompt: string; ref: string }) } : { kind: 'image', prompt: l })),
  ];
  await execute(values, items, { batchSize: Number(values.batch), perMinute: Number(values.rpm), characterRef: values['character-ref'] ?? '' }, (r) => !!r.file);
}

async function video(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...shared,
      first: { type: 'string' },
      last: { type: 'string' },
      seconds: { type: 'string' },
      model: { type: 'string' },
      resolution: { type: 'string' },
      negative: { type: 'string' },
      'max-credits': { type: 'string', default: '12' },
      'dry-run': { type: 'boolean', default: false },
    },
  });
  // Flags are the defaults; a JSON line sets its own fields. A plain line is a prompt.
  const defaults: Partial<VideoSpec> = Object.fromEntries(
    Object.entries({ first: values.first, last: values.last, seconds: values.seconds && Number(values.seconds), model: values.model, resolution: values.resolution, negative: values.negative }).filter(([, v]) => v !== undefined),
  );
  const specs: VideoSpec[] = [
    ...positionals.map((prompt) => ({ ...defaults, prompt })),
    ...lines(values.file).map((l) => ({ ...defaults, ...(l.startsWith('{') ? (JSON.parse(l) as VideoSpec) : { prompt: l }) })),
  ];
  const items = specs.map((v, i): Item => {
    const where = `video #${i}`;
    if (!v.prompt?.trim()) throw new Error(`${where}: no prompt`);
    if (v.last && !v.first) throw new Error(`${where}: an end frame needs a start frame`);
    if (v.seconds !== undefined && !(Number(v.seconds) > 0)) throw new Error(`${where}: seconds must be a positive number`);
    for (const f of [v.first, v.last]) if (f && !existsSync(f)) throw new Error(`${where}: no such frame ${f}`);
    return { kind: 'video', ...v, first: v.first && resolve(v.first), last: v.last && resolve(v.last), seconds: v.seconds === undefined ? undefined : Number(v.seconds) };
  });
  const maxCredits = Number(values['max-credits']);
  if (!(maxCredits >= 0)) throw new Error('--max-credits must be a number');
  const dryRun = values['dry-run'];
  await execute(values, items, { batchSize: 1, maxCredits, dryRun }, (r) => !r.error && (dryRun ? r.credits !== undefined : !!r.file));
}

switch (cmd) {
  case 'login':
    await login(rest[0]);
    break;
  case 'gen':
    await gen(rest);
    break;
  case 'video':
    await video(rest);
    break;
  default:
    console.log(`usage:
  node src/cli.ts login <account>                 open a browser to sign in; profile persists in profiles/<account>
  node src/cli.ts gen [prompts...] [-f file.txt]  generate images
      --batch 10     prompts per agent request (the agent renames images to match them)
      --rpm 10       max images per minute per account
      --character-ref model sheet of the recurring hero, attached to every batch message
  node src/cli.ts video [prompts...] [-f file.jsonl]  generate videos, one per agent request
      --first a.jpg --last b.jpg   start / end frame (animates from first to last)
      --seconds 4 --model "Omni 1.2 Flash" --resolution 720p --negative "..."
                     defaults for every video; a JSON line in -f sets its own:
                     {"prompt","first","last","seconds","model","resolution","negative"}
      --max-credits 12  highest price to approve per video; anything else is declined (free)
      --dry-run      ask Flow for the price, then decline: spends nothing

  shared:
      -a acc1,acc2   accounts (default: all in profiles/)
      -o dir         output dir (default: out/<timestamp>)
      --project name Flow project (default: automation)
      --tabs 1       parallel agent sessions per account
      --retries 1    re-requests of a failed item (never of a video Flow was told to make)
      --aspect 16:9  --hidden (off-screen window)
      --context-file what the video is (topic, era, style); sent at the top of every agent message`);
}
