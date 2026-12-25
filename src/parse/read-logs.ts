import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { streamFile, transcriptFiles, type LogFile, type RawRecord } from "./jsonl.js";

const MINUTE = 60_000;
// The longest time we hold usage back. We saw a response appear up to 88 seconds
// after the time in it, and up to 8.5 minutes between the lines of one response.
export const MAX_HELD_MINUTES = 10;
// A request can take a moment to reach its file. While we watched 284 responses
// being written, a margin of 0 seconds was already enough.
const REQUEST_WRITE_DELAY_MS = 5_000;
// A file that was silent for this long is not waiting for a response any more. The
// longest silence before a response was 19 minutes, in 120,554 messages.
const LONGEST_RESPONSE_MS = 60 * MINUTE;

export type LogRead = {
  // Every message up to this time (in milliseconds) is in records.
  completeUntil: number;
  // True when only recently changed files were read.
  partial: boolean;
  records: RawRecord[];
};

// Reads the usage of all transcripts, or only of those changed since a time (in
// milliseconds), and finds the time up to which nothing can be missing. An upload
// must end there: a message that appears later with an earlier time is never sent.
//
// A response can appear late only in a file that ends with a request, and it is
// always later than that request (true for all 116,245 messages we checked). So the
// records are complete until just before the oldest open request. Without one, they
// are complete up to the start of the read, minus the moment it takes to write a
// request. The clock is read first, because files keep growing while we read them.
export async function readLogs(rootDir: string, changedSince?: number): Promise<LogRead> {
  const startedAt = Date.now();
  let completeUntil = startedAt - REQUEST_WRITE_DELAY_MS;
  const records: RawRecord[] = [];
  for await (const path of transcriptFiles(rootDir)) {
    const { ctimeMs, mtimeMs } = await stat(path);
    if (changedSince !== undefined && mtimeMs < changedSince) continue;
    // <rootDir>/<project>/<session>.jsonl is a main file. Subagent files are deeper.
    const file: LogFile = { changedAt: ctimeMs, isSubagent: resolve(path, "../..") !== resolve(rootDir) };
    const mayGrow = mtimeMs > startedAt - LONGEST_RESPONSE_MS;
    const onOpenRequest = (time: number) => { completeUntil = Math.min(completeUntil, time - 1); };
    for await (const record of streamFile(path, mayGrow ? onOpenRequest : undefined)) {
      record.file = file;
      records.push(record);
    }
  }
  // A closed session can end with a request too, so there is a limit.
  completeUntil = Math.max(completeUntil, startedAt - MAX_HELD_MINUTES * MINUTE);
  return { completeUntil, partial: changedSince !== undefined, records };
}
