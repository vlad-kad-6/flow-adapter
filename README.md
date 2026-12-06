# flow-bot

Generates images and videos through the Google Flow agent (flow.google.com) in a real browser that Playwright drives over CDP.

Node 24+ (runs the TypeScript sources directly), pnpm.

```bash
pnpm install

node src/cli.ts login acc1          # sign in in the window, then close it; saved in profiles/acc1
node src/cli.ts login acc2          # as many accounts as needed

node src/cli.ts gen "a lighthouse at sunset" "a viking ship"
node src/cli.ts gen -f prompts.example.txt -o out/batch1 --hidden

node src/cli.ts video "the lamp flickers, the figure leans over the cradle" --first a.jpg --last b.jpg --seconds 4 --dry-run
node src/cli.ts video -f videos.jsonl -o out/clips --hidden
```

`node src/cli.ts` with no command prints every option. Every run works in the Flow project named `automation` (`--project`)
and creates it if it doesn't exist; output and `manifest.json` (item → account, file, error) go to `out/<run>/`.

## Images

- Prompts are sent in batches (`--batch 10`) as one agent message, each paired with a filename `fb<token>_<n>`.
  The agent is asked to rename the generated images to these names. The bot then searches the project by the batch token
  and matches every image to its prompt by exact name, so the order the agent returns them in doesn't matter.
- Images the agent didn't produce or rename are re-queued (`--retries 1`).
- A prompt-file line can be JSON, `{"prompt": "...", "ref": "/abs/path.jpg"}`: an edit of that local image. Edits go one per message, with the image attached.
- `--context-file` (what the video is: topic, era, style) goes at the top of every agent message; `--character-ref` (a model sheet of the recurring hero) is attached to every batch message, not to edits.
- Each account is limited to `--rpm 10` images in any rolling 60 s window. `--tabs` adds parallel agent sessions per account.
- Output: `out/<run>/<index>.jpg` (index = line in the prompt list) plus `manifest.json` (prompt → account, file, error). Aspect ratio: `--aspect 16:9`.

## Videos

- One clip per agent message. `--first` / `--last` are the start and end frames (local images, attached to the message);
  without them it is text to video. `--seconds`, `--model`, `--resolution`, `--negative` go into the request.
  With `-f`, every line is a prompt or a JSON object with its own fields:
  `{"prompt": "...", "first": "/abs/a.jpg", "last": "/abs/b.jpg", "seconds": 4}`; the flags are the defaults.
- Before it charges, Flow asks "Generate 1 video for credits (12)?". The bot approves only when it is 1 clip, the price is
  within `--max-credits` (default 12, a 4 s Omni 1.2 Flash clip) and the agent's plan names the requested seconds,
  aspect ratio and model. Anything else is declined, which costs nothing. `--dry-run` reads the price and declines.
  This relies on the Flow agent setting "confirm before creating video: always"; if Flow starts a clip without
  asking, the bot downloads it and reports the price as not confirmed.
- The clip is renamed `fv<token>_0` in the project; the bot waits for it (asking the agent for the status every 2 min)
  and saves `out/<run>/<index>.mp4`. A clip that was approved is never re-requested: if it does not show up in
  time (`FLOW_VIDEO_TIMEOUT_MS`, 45 min), the manifest names it so it can be found in the project.

## Environment

- `FLOW_BROWSER`: browser binary (Brave by default). Don't keep a `login` window open while a run uses the same account.
- `FLOW_PROFILES_DIR`: where the account profiles live (default `profiles/`).
- `FLOW_GEN_TIMEOUT_MS`: agent reply timeout for an image batch (10 min). `FLOW_VIDEO_ASK_TIMEOUT_MS`: wait for the price question (6 min).
- `FLOW_DEBUG_DIR`: screenshot every message before it is sent.
