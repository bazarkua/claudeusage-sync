import { stat } from "node:fs/promises";
import { resolve } from "node:path";

import { streamFile, transcriptFiles, type LogFile, type RawRecord } from "./jsonl.js";

const MINUTE = 60_000;
// The longest time we hold usage back for an open request. A file that was silent for longer belongs to
// a session that was closed during a response. The longest silence before a response was 19 minutes, in
// 120,554 messages. A response that appears after newer usage went up is never sent, so there is room.
export const MAX_HELD_MINUTES = 30;
// When we can't tell whether a request is open, new usage would always wait that long. We saw a response
// appear up to 88 seconds after the time in it, and up to 8.5 minutes between the lines of one response.
const UNSURE_HELD_MINUTES = 10;
// A request can take a moment to reach its file. While we watched 284 responses
// being written, a margin of 0 seconds was already enough.
export const REQUEST_WRITE_DELAY_MS = 5_000;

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
    const mayGrow = mtimeMs > startedAt - MAX_HELD_MINUTES * MINUTE;
    const onOpenRequest = (time: number, isSure: boolean) => {
      const heldMinutes = isSure ? MAX_HELD_MINUTES : UNSURE_HELD_MINUTES;
      // A closed session can end with a request too, so there is a limit.
      completeUntil = Math.min(completeUntil, Math.max(time - 1, startedAt - heldMinutes * MINUTE));
    };
    for await (const record of streamFile(path, mayGrow ? onOpenRequest : undefined)) {
      record.file = file;
      records.push(record);
    }
  }
  return { completeUntil, partial: changedSince !== undefined, records };
}
