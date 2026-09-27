# flow-bot

Generates images through the Google Flow agent (flow.google.com) in a real browser that Playwright drives over CDP.

```bash
pnpm install --ignore-workspace

node src/cli.ts login acc1          # sign in in the window, then close it; saved in profiles/acc1
node src/cli.ts login acc2          # as many accounts as needed

node src/cli.ts gen "a lighthouse at sunset" "a viking ship"
node src/cli.ts gen -f prompts.example.txt -o out/batch1 --hidden
```

- Opens the project named `automation` (`--project`) and creates it if it doesn't exist.
- Prompts are sent in batches (`--batch 10`) as one agent message, each paired with a filename `fb<token>_<n>`.
  The agent is asked to rename the generated images to these names. The bot then searches the project by the batch token
  and matches every image to its prompt by exact name, so the order the agent returns them in doesn't matter.
- Images the agent didn't produce or rename are re-queued (`--retries 1`).
- Each account is limited to `--rpm 10` images in any rolling 60 s window. `--tabs` adds parallel agent sessions per account.
- Output: `out/<run>/<index>.jpg` (index = line in the prompt list) plus `manifest.json` (prompt → account, file, error). Aspect ratio: `--aspect 16:9`.
- Browser: Brave by default. Override it with `FLOW_BROWSER=/path/to/chrome`. Don't keep a `login` window open while running `gen` on the same account.
