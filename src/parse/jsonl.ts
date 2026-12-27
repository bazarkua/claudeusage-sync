import { publicModelId } from "./model-id.js";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

const READ_BYTES = 1024 * 1024;
// Claude Code gives this model name to the message it writes when a request
// failed. No model answered and it has no tokens, so it is not usage.
export const FAILED_REQUEST_MODEL = "<synthetic>";
// Claude Haiku 5.5 costs more when a request's whole prompt is longer than this:
// https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing
const LONG_PROMPT_TOKENS = 100_000;

export type LogFile = {
  // When the file came to this folder, in milliseconds: when it was made or copied here. A message from
  // before that was written somewhere else.
  arrivedAt: number;
  // When the file was last changed on this computer, in milliseconds. Copying a file sets it too.
  changedAt: number;
  // The log folder that holds it. A computer can have several.
  folder: string;
  // Whether a subagent wrote it. Its file is next to the one of the session.
  isSubagent: boolean;
};

export type RawRecord = {
  continuation?: boolean;
  // The part of cacheCreateTokens that was written for one hour, not for five minutes.
  cacheCreate1hTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  fast: boolean;
  // The log file of this line. readLogs sets it.
  file?: LogFile;
  inputTokens: number;
  longPrompt: boolean;
  messageId: string;
  model: string;
  outputTokens: number;
  requestId: string;
  sessionId: string;
  stopReason: string | null;
  timestamp: string;
};

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringField(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }

  return null;
}

function nonNegativeInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function validIso(value: string | null): string | null {
  if (!value) {
    return null;
  }

  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function extract(parsed: unknown): RawRecord | null {
  if (!isObject(parsed)) {
    return null;
  }

  const message = isObject(parsed.message) ? parsed.message : {};
  const usage = isObject(message.usage)
    ? message.usage
    : isObject(parsed.usage)
      ? parsed.usage
      : null;

  if (!usage) {
    return null;
  }

  const timestamp = validIso(
    stringField(parsed.timestamp, message.timestamp, parsed.created_at),
  );
  const model = stringField(message.model, parsed.model);
  const messageId = stringField(message.id, parsed.messageId, parsed.message_id);
  const requestId =
    stringField(
      parsed.requestId,
      parsed.request_id,
      message.requestId,
      message.request_id,
    ) ?? "";
  const sessionId =
    stringField(parsed.sessionId, parsed.session_id, message.sessionId) ?? "";

  if (!timestamp || !model || !messageId) {
    return null;
  }

  const inputTokens = nonNegativeInt(usage.input_tokens);
  const cacheCreateTokens = nonNegativeInt(usage.cache_creation_input_tokens);
  const cacheReadTokens = nonNegativeInt(usage.cache_read_input_tokens);
  const cacheCreation = isObject(usage.cache_creation) ? usage.cache_creation : {};

  return {
    cacheCreate1hTokens: Math.min(nonNegativeInt(cacheCreation.ephemeral_1h_input_tokens), cacheCreateTokens),
    cacheCreateTokens,
    cacheReadTokens,
    fast: usage.speed === "fast",
    inputTokens,
    longPrompt: inputTokens + cacheCreateTokens + cacheReadTokens > LONG_PROMPT_TOKENS,
    messageId,
    model: model === FAILED_REQUEST_MODEL ? model : publicModelId(model),
    outputTokens: nonNegativeInt(usage.output_tokens),
    requestId,
    sessionId,
    stopReason: stringField(message.stop_reason, parsed.stop_reason),
    timestamp,
  };
}

// The lines of one transcript that contain one of these texts. Most of a transcript
// is chat text and tool output, so the others are dropped before they are parsed. A
// quote inside chat text is written as \", so text about "usage" does not match the
// key "usage". latin1 turns every byte into one character, so a letter that takes
// several bytes can end in the next block; the caller decodes the lines it needs.
// Time: O(B) for B bytes, about 7 GB on a busy computer. Every byte is read once.
// Memory: one block plus the longest line.
async function* linesWith(texts: string[], filePath: string): AsyncGenerator<string> {
  const isNeeded = (line: string) => texts.some(text => line.includes(text));
  const file = await open(filePath).catch(stopReading);
  let unfinished = "";
  const blocks: AsyncIterable<string> = file.createReadStream({ encoding: "latin1", highWaterMark: READ_BYTES });
  for await (const block of blocks) {
    const lines = block.split("\n");
    lines[0] = unfinished + lines[0];
    unfinished = lines.pop() ?? "";
    yield* lines.filter(isNeeded);
  }
  // The last line has no line break when Claude Code is still writing it.
  if (isNeeded(unfinished)) yield unfinished;
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(Buffer.from(line, "latin1").toString("utf8"));
  } catch {
    // A line that is still being written, or that a crash cut off.
    return null;
  }
}

const USAGE = '"usage"';
const USER_LINE = '"type":"user"';
// Claude Code writes this as a line of the user when they stop a response.
const STOPPED_LINE = '"text":"[Request interrupted by user';
// A command such as /exit is a line of the user too, with its output in another one. No response follows
// the output. After a command without output, such as one of the member's own, Claude responds.
const COMMAND_LINE = /<command-name>|<local-command-caveat>/;
const COMMAND_OUTPUT = "<local-command-stdout>";

// The usage records of one transcript. Claude Code writes a prompt or a tool result
// at once, but the response only when it is complete, with an earlier time in it.
// So when the file ends with a request, onOpenRequest gets the time of that request:
// a response with any later time can still be added. isSure is false when we can't tell,
// because the file has no requests that we recognize or no stop reasons.
export async function* streamFile(filePath: string, onOpenRequest?: (time: number, isSure: boolean) => void): AsyncGenerator<RawRecord> {
  let openRequest: string | undefined;
  let foundRecord = false;
  let foundRequest = false;
  let foundStop = false;
  for await (const line of linesWith(onOpenRequest ? [USAGE, USER_LINE] : [USAGE], filePath)) {
    const record = line.includes(USAGE) ? extract(parseLine(line)) : null;
    if (record) yield record;
    const isRequest = !record && line.includes(USER_LINE);
    foundRecord ||= record !== null;
    foundRequest ||= isRequest;
    foundStop ||= Boolean(record?.stopReason);
    const isClosed = isRequest && (line.includes(STOPPED_LINE) ||
      (line.includes(COMMAND_OUTPUT) && COMMAND_LINE.test(openRequest ?? "")));
    // A response without a stop reason is not complete either.
    if (record?.stopReason || isClosed) openRequest = undefined;
    else if (record || isRequest) openRequest ??= line;
  }
  if (openRequest || (foundRecord && !foundRequest)) {
    const request = openRequest && parseLine(openRequest);
    const time = isObject(request) ? validIso(stringField(request.timestamp)) : null;
    onOpenRequest?.(time ? Date.parse(time) : -Infinity, Boolean(time) && foundRequest && (foundStop || !foundRecord));
  }
}

// Most sessions have no folder for subagents, and Claude Code can delete a folder while we read. Every
// other problem stops the sync.
export function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  return error.code === "ENOENT" ? undefined : stopReading(error);
}

// When newer usage from other logs goes up, the usage in a log that we could not read is never sent. A log
// that is gone keeps its error, because readLogs then looks for it again.
export function stopReading(error: NodeJS.ErrnoException): never {
  if (error.code === "ENOENT") throw error;
  throw new Error("Cannot read all Claude Code logs. Give your user access to this path and " +
    `run the same command again. ${error.message}`, { cause: error });
}

async function* subagentFiles(directory: string): AsyncGenerator<string> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(ignoreMissing) ?? [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* subagentFiles(path);
    } else if (entry.isFile() && entry.name.startsWith("agent-") && entry.name.endsWith(".jsonl")) {
      yield path;
    }
  }
}

export async function* transcriptFiles(rootDir: string): AsyncGenerator<string> {
  if (!(await lstat(rootDir).catch(ignoreMissing))?.isDirectory()) return;
  const projects = await readdir(rootDir, { withFileTypes: true }).catch(ignoreMissing) ?? [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const dir = join(rootDir, project.name);
    const entries = await readdir(dir, { withFileTypes: true }).catch(ignoreMissing) ?? [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        yield join(dir, entry.name);
      } else if (entry.isDirectory()) {
        // Claude Code keeps agent transcripts under <session>/subagents.
        // Other session artifacts can contain tool output and are skipped.
        const agents = join(dir, entry.name, "subagents");
        if ((await lstat(agents).catch(ignoreMissing))?.isDirectory()) {
          yield* subagentFiles(agents);
        }
      }
    }
  }
}

export async function* streamAllRecords(rootDir: string, onFile?: () => void): AsyncGenerator<RawRecord> {
  for await (const path of transcriptFiles(rootDir)) {
    onFile?.();
    yield* streamFile(path);
  }
}
