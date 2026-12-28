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
  trigger?: "auto" | "manual"; // whether auto upload or a person started this sync
  machineId: string;       // one-way SHA-256 hash, see below
  previousBatchId?: string | null; // receipt from the last accepted upload
  earlier?: true;          // this usage is older than the end of the last upload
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
      // Tokens that are part of the counts above but have their own price.
      cacheCreate1hTokens: number;  // cache writes kept for one hour
      fast?: TokenCounts;           // fast mode
      longPrompt?: TokenCounts;     // prompts over 100,000 tokens
      messageCount: number;
      sessionCount: number;
      hoursActive: number;
      firstMessageAt: string;  // ISO timestamp
      lastMessageAt: string;   // ISO timestamp
    }>;
  }>;
};
```

`TokenCounts` holds the same five token counts. That is it: token totals, message and session counts, active hours, the per-model mix,
and day-level activity. No content of any kind is in this object.

### What is never uploaded

Verifiable from [`src/parse/jsonl.ts`](./src/parse/jsonl.ts) (the only code that reads
your Claude Code logs) and [`src/aggregate/payload.ts`](./src/aggregate/payload.ts):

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

### Other requests and files

- A sync that you start by hand asks `registry.npmjs.org` for the newest version of this
  package, to tell you about an update. The request holds no usage and no account data.
  Auto upload, `status` and `--dry-run` do not send it.
- [Auto upload](#auto-upload) keeps a copy of this program and a small status file on
  your computer. It uploads the same totals as a manual sync.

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
The CLI checks each machine separately. When the logs of one computer were copied to another,
for example to a new one, the server tells the CLI when the other computers' uploaded days started
and ended and how many messages they had. The CLI finds these days in the logs and leaves them out,
so they count once. Nothing more is sent for this. When the logs were copied in the middle of a day,
the part of that day before the copy can still count twice. Previously accepted time windows stay closed,
so updates do not backfill older subagent records into those windows.
Records dated in the future, which a wrong computer clock can write, are skipped with
a warning. They upload once their date has passed.
While Claude Code is writing a response, usage after the start of that response waits for the
next sync, for 30 minutes at most. Otherwise it could be missed.

Versions before 0.5.0 did not report which tokens have their own price. The first sync with
a newer version sends these counts once for the days whose logs are still on this computer,
so the server can correct the estimated cost of most of these days. For each model and each
quarter of an hour with such tokens it sends their counts, the date and the time of the first and
the last message. The server uses them to find the right day and does not save them. Your token
totals stay the same. Some days can keep their old cost, for example days that you uploaded before
you renamed this computer.

Uploading needs an active trial or plan on [claudeusage.com](https://claudeusage.com/billing).
Without one the server refuses the upload and this computer stays linked. The first sync
with a plan sends everything since the last accepted upload that is still on this
computer. Claude Code deletes its logs after 30 days by default.

Want to see what would be sent without uploading? Use `--dry-run`:

```sh
npx claudeusage-sync --dry-run
```

---

## Auto upload

After a successful sync in a terminal, the CLI asks one time whether to upload by itself from
now on. Enter means yes. You can change this at any time:

```sh
npx claudeusage-sync auto on
npx claudeusage-sync auto off
```

New usage then uploads in the background when a Claude Code session ends: the first time on a
new day, then at most every 6 hours. While you have a live battle in the
[arena](https://www.claudeusage.com/arena), it is at most every hour, so both players see a fresh score. When the last good sync is about a day old, it also runs at the start of a session.
When something stopped a run before it was done, a session start tries again: 15 minutes later at the
earliest, or an hour later when the stopped run also began at a session start.
It prints nothing, never opens a browser and does not make Claude Code wait.

`auto on` writes these things:

| Where | What |
| ----- | ---- |
| `~/.claude/settings.json` | Two [hooks](https://code.claude.com/docs/en/hooks), `SessionEnd` and `SessionStart`. Your other settings and hooks stay. |
| `~/.claudeusage/app/` | A fixed copy of this program, about 8 MB. It never updates by itself. A manual sync with a newer version updates it. |
| `~/.claudeusage/auto.json` | Your answer, the account it is for, the last automatic run and its result, and the time of the next one. |

`auto off` removes the hooks and the copy, and remembers the answer "no". `unlink` and `logout`
turn auto upload off too.

When an upload is not possible:

- **No active trial or plan:** auto upload pauses and checks again once a day. It continues by
  itself when the plan is back.
- **Sign-in rejected:** it stops until you run `npx claudeusage-sync` again.
- **Another account signed in:** it stops until you sync the folder with the two hooks by hand, or run
  `npx claudeusage-sync auto on` for it. Until then, its usage does not go to the new account.
- **No internet:** it tries again after an hour, the next time a session ends.

`npx claudeusage-sync status` shows the last result. Auto upload needs Claude Code 2.1.139 or
newer. It does nothing when hooks are switched off in your settings (`disableAllHooks`) or by
your organization, or when it finds no Node.js.

---

## Commands

```sh
claudeusage-sync              # (default) authenticate if needed, then sync new usage
claudeusage-sync doctor       # show local Claude Code source coverage
claudeusage-sync status       # show whether your usage is on the site, and what to do next
claudeusage-sync auto on      # upload in the background after Claude Code sessions
claudeusage-sync auto off     # stop that and remove its hooks
claudeusage-sync unlink       # remove local config so the next sync starts fresh
claudeusage-sync logout       # alias of unlink
```

| Command  | Description |
| -------- | ----------- |
| *(none)* | Read new usage since the last sync, then upload aggregates. Authenticates first if needed. |
| `doctor` | Run the same parser as `sync` and print source coverage: JSONL files scanned, usable record count, first/last detailed-usage dates, the local sync watermark, and whether Claude's legacy `stats-cache.json` exists. |
| `status` | Show the account, the last upload, whether newer usage waits on this computer, auto upload and its last result, your plan, and what to do next. Works without internet and then says what it could not check. `--verbose` adds the masked token, the server and the file paths. |
| `auto on`, `auto off` | Turn [auto upload](#auto-upload) on or off. |
| `unlink` | Delete `~/.claudeusage/config.json` and turn auto upload off. The next run signs in again. |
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
| `CLAUDE_CONFIG_DIR`      | Override the Claude config directory; the CLI reads `<dir>/projects`. Default `~/.claude`. See [Several Claude Code folders](#several-claude-code-folders). |
| `CLAUDEUSAGE_CONFIG_DIR` | Override where the CLI stores its own config (default `~`, i.e. `~/.claudeusage`). |
| `NODE_USE_ENV_PROXY`     | Set it to `1` next to `HTTPS_PROXY` when your network needs a proxy. Node.js reads it, from 22.21 and 24.0 on. |

### Several Claude Code folders

If you use Claude Code with more than one folder on a computer, sync one time for each of them:

```sh
npx claudeusage-sync
CLAUDE_CONFIG_DIR=~/.claude-work npx claudeusage-sync
```

After that, every sync reads all of these folders. An automatic one does too, but it only starts after
sessions of the folder where you turned it on. The paths of the folders stay in
`~/.claudeusage/log-folders.json` on your computer. A folder that is away for some time, for example on
another disk, stays in the list. `unlink` removes the list, so after it, sync one time for each folder
again.

A message that is in two folders counts once. When the CLI can't tell whether older usage of a second
folder was uploaded before, or when that usage was copied from another computer, it leaves it out and
says how many messages that is.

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
