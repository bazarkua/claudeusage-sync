# claudeusage-sync

Turn your local Claude Code usage into a public profile and leaderboard at [claudeusage.com](https://claudeusage.com) — without uploading a single prompt.

[![version](https://img.shields.io/github/package-json/v/bazarkua/claudeusage-sync?label=version)](https://www.npmjs.com/package/claudeusage-sync)
[![license: MIT](https://img.shields.io/github/license/bazarkua/claudeusage-sync)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)

```sh
npx claudeusage-sync
```

Start with `npx claudeusage-sync --dry-run` to preview your local totals.
On the first sync, approve your device in the browser. The CLI then uploads usage
summaries, model identifiers and device metadata. Later runs reuse the saved token.

---

## What it does

Claude Code records each session locally as JSONL files under `~/.claude/projects/`.
Those files contain your full prompts and responses, but they also contain per-message
token counts. `claudeusage-sync`:

1. Reads project transcripts and nested `<session>/subagents/agent-*.jsonl` files line by line.
2. Extracts **only** the usage numbers from each message (token counts, model id,
   timestamp, and the ids needed to de-duplicate). The parser discards conversation text locally.
3. De-duplicates records by `messageId:requestId`, keeping the highest `output_tokens`
   (Claude Code writes cumulative streaming values, so the max is the final count).
4. Groups records by your **local day** and computes WakaTime-style active hours
   (the sum of gaps shorter than 10 minutes between consecutive messages).
5. Builds an aggregate payload and `POST`s it to `https://www.claudeusage.com/api/ingest`.

The result powers your profile (`/u/<username>`), the global leaderboard, your activity
grid, and an API-equivalent cost estimate. You can sign in with a display name or stay
anonymous.

---

## Privacy

This is the whole point of the project, so it is worth being precise. The CLI is
MIT-licensed and source-available — you can read every line in [`src/`](./src) and
confirm the claims below for yourself.

### What is uploaded

The upload includes usage totals, model identifiers and sync metadata. The exact shape posted to `/api/ingest` is defined
in [`src/aggregate/payload.ts`](./src/aggregate/payload.ts):

```ts
type IngestPayload = {
  cliVersion: string;
  schema: 1;
  os: "darwin" | "linux" | "win32";
  machineId: string;       // one-way SHA-256 hash, see below
  previousBatchId?: string | null; // receipt from the last accepted upload
  windowEndKey?: string;   // one-way hash for messages at the same instant
  windowStart: string;     // ISO timestamp of the earliest record in this sync
  windowEnd: string;       // ISO timestamp of the latest record in this sync
  sessionCount: number;    // distinct sessions in the window
  dailyBuckets: Array<{
    date: string;          // YYYY-MM-DD, your local day
    hoursActive: number;
    sessionCount: number;
    perModel: Record<string, {
      inputTokens: number;
      outputTokens: number;
      cacheCreateTokens: number;
      cacheReadTokens: number;
      messageCount: number;
      sessionCount: number;
      hoursActive: number;
      firstMessageAt: string;  // ISO timestamp
      lastMessageAt: string;   // ISO timestamp
    }>;
  }>;
};
```

That is it: token totals, message and session counts, active hours, the per-model mix,
and day-level activity. No content of any kind is in this object.

### What is never uploaded

Verifiable from [`src/parse/jsonl.ts`](./src/parse/jsonl.ts) (the only code that reads
your Claude files) and [`src/aggregate/payload.ts`](./src/aggregate/payload.ts):

- **Prompts, responses, or message content.** The parser extracts usage and metadata
  from each line and discards the conversation text.
- **Your code, file contents, or raw JSONL lines** — nothing from the files is forwarded.
- **File paths, project directory names, or repo names.** Project folders locate
  files. Check custom model identifiers in the dry run, since those are uploaded.
- **Raw message, request and session IDs.** The CLI uses these locally to count
  messages and sessions once. Only the last message and request pair contributes
  a one-way hash to the upload.
- **Email and sign-in provider.** Browser approval handles your account identity.
- **Your raw hostname or OS username** — see `machineId` below.

### Two fields that deserve a plain explanation

- **`machineId`** is a one-way hash based on your system identifier and OS username.
  Existing linked installations keep the earlier hostname-based ID. Regular syncs keep
  the ID in `~/.claudeusage/machine-id` to preserve the upload history on a rename.
  Your system identifier, hostname and OS username stay local.
  The CLI stores a separate hash of the operating system’s machine ID and username in
  `machine-owner` when available. It stays local. A folder from another computer
  stops the sync with a warning. Use a separate `CLAUDEUSAGE_CONFIG_DIR` and
  approve each computer separately. Older folders get this check on the first
  regular sync. During the initial
  device-auth request the CLI also sends `SHA-256(hostname)` for the same purpose.
- **Timestamps.** The payload contains coarse time bounds only: the `windowStart` /
  `windowEnd` of the sync, and the first/last message time per model per day. There is no
  per-message timestamp and no minute-by-minute activity log. A one-way hash of
  the last message and request IDs lets retries distinguish messages that share a timestamp. Public profile pages round
  these to the day (and at most the hour for day-detail views).

Your sync token (`cu_live_...`) is your credential. It is stored locally at
`~/.claudeusage/config.json` with `0600` permissions and sent only as an
`Authorization: Bearer` header to authenticate uploads.

See the full policy at [claudeusage.com/privacy](https://claudeusage.com/privacy).

---

## Quickstart

```sh
# first run opens your browser for device approval
npx claudeusage-sync

# later runs: reuses the cached token, uploads only records newer than the last sync
npx claudeusage-sync
```

Browser approval starts the sync. The terminal does not ask for a second confirmation.
Run the same command on a second machine and approve it with the same account.
The CLI checks each machine separately. Previously accepted time windows stay closed,
so updates do not backfill older subagent records into those windows.
Records dated in the future, which a wrong computer clock can write, are skipped with
a warning. They upload once their date has passed.

Uploading needs an active trial or plan on [claudeusage.com](https://claudeusage.com/billing).
Without one the server refuses the upload and this computer stays linked. The first sync
with a plan sends everything since the last accepted upload that is still on this
computer. Claude Code deletes its logs after 30 days by default.

Want to see what would be sent without uploading? Use `--dry-run`:

```sh
npx claudeusage-sync --dry-run
```

---

## Commands

```sh
claudeusage-sync              # (default) authenticate if needed, then sync new usage
claudeusage-sync doctor       # show local Claude Code source coverage
claudeusage-sync status       # show last sync time and masked token
claudeusage-sync unlink       # remove local config so the next sync starts fresh
claudeusage-sync logout       # alias of unlink
```

| Command  | Description |
| -------- | ----------- |
| *(none)* | Read new usage since the last sync, then upload aggregates. Authenticates first if needed. |
| `doctor` | Run the same parser as `sync` and print source coverage: JSONL files scanned, usable record count, first/last detailed-usage dates, the local sync watermark, and whether Claude's legacy `stats-cache.json` exists. |
| `status` | Print the last sync time, masked token, API base, and config path. |
| `unlink` | Delete `~/.claudeusage/config.json` so the next run re-authenticates from scratch. |
| `logout` | Alias of `unlink`. |

### Flags

These apply to the default sync command:

| Flag                  | Description |
| --------------------- | ----------- |
| `--dry-run`           | Preview local days, active hours and model totals without checking the server or uploading. |
| `--full` | Compare all available local records with the last upload from this machine. |
| `--since <YYYY-MM-DD>` | Upload from this date. If older records are unsent, run a normal sync first. |
| `--token <token>`     | Use this sync token instead of the browser device flow (headless / CI). |
| `--version`           | Print the installed CLI version. |
| `--help`              | Show usage. |

### Environment variables

Mostly for CI and local testing:

| Variable                 | Effect |
| ------------------------ | ------ |
| `CLAUDEUSAGE_API`        | Override the API base URL (default `https://www.claudeusage.com`). Use a separate config directory per server. |
| `CLAUDE_CONFIG_DIR`      | Override the Claude config directory; the CLI reads `<dir>/projects`. Default `~/.claude`. |
| `CLAUDEUSAGE_CONFIG_DIR` | Override where the CLI stores its own config (default `~`, i.e. `~/.claudeusage`). |

---

## Requirements

- **Node.js 22 or newer** (Node 20 reaches end-of-life in April 2026).
- Claude Code installed and used at least once, so that `~/.claude/projects/` exists.

---

## How device authentication works

The first sign-in uses an [RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628)-style
OAuth device authorization flow, so the CLI never handles your password:

1. The CLI calls `POST /api/cli/auth/start` and receives a short user code plus a
   verification URL.
2. It opens that URL in your browser (and prints the code in case the browser does not
   open). You sign in with Google or GitHub and approve the device.
3. The CLI polls `POST /api/cli/auth/poll` until the request is approved, denied, or
   expires, honoring `slow_down` back-off.
4. On approval it receives a long-lived sync token (`cu_live_...`) and writes it to
   `~/.claudeusage/config.json`.

If a stored token is ever rejected (for example, you revoked it from the dashboard), the
CLI automatically re-runs the device flow and retries the upload.

---

## Headless and CI usage

Browsers are not available in CI. Create a sync token from your dashboard settings and
pass it with `--token`:

```sh
npx claudeusage-sync --token="$SYNC_TOKEN"
```

An explicit token applies only to this run. It leaves your local account and sync
checkpoint untouched. If the server rejects it, the command exits with an error
without opening a browser.

The server tells machines apart by `machineId`. Containers without a stable system
identifier need a fixed hostname, and two of them with the same hostname and OS
username share one machine ID. A copied or changed system identity can trigger
a warning. A token run never creates an identity file. When the account has usage
but the machine has no known window or checkpoint, `--token`, `--full` and `--since`
stop to avoid uploading the same history twice.

---

## Links

- Website and leaderboard: [claudeusage.com](https://claudeusage.com)
- Privacy policy: [claudeusage.com/privacy](https://claudeusage.com/privacy)
- Source and issues: [github.com/bazarkua/claudeusage-sync](https://github.com/bazarkua/claudeusage-sync)

---

## Contributing

Issues and pull requests are welcome. The project is small and dependency-light:

```sh
git clone https://github.com/bazarkua/claudeusage-sync.git
cd claudeusage-sync
npm install
npm run build        # compile TypeScript to dist/
node bin/cli.js --dry-run
```

To test against a local backend or fixture data:

```sh
CLAUDEUSAGE_API=http://localhost:3000 \
CLAUDE_CONFIG_DIR=/tmp/fake-claude \
node bin/cli.js --dry-run
```

If you find a privacy or security issue, please open an issue (or contact the maintainer
privately for sensitive reports) rather than sending a PR with details.

---

## License

[MIT](./LICENSE) © Adilbek Bazarkulov

*Not affiliated with Anthropic. "Claude" and "Claude Code" are used descriptively to
refer to the tools whose local usage this CLI reads.*

Model identifiers that contain local filesystem paths are replaced with `local-model` before upload. Unknown model prices are shown as unpriced on the website. Weighted tokens and API-equivalent cost are comparison metrics, not your subscription bill.

[Token-count guide](https://www.claudeusage.com/guides/claude-code-token-counts) · [Cost guide](https://www.claudeusage.com/guides/claude-code-cost-vs-subscription)
