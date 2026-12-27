import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

import { stopReading, streamFile, transcriptFiles, type LogFile, type RawRecord } from "./jsonl.js";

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
const MAX_READS = 5;

export type LogRead = {
  // Every message up to this time (in milliseconds) is in records.
  completeUntil: number;
  // The log folders that were read.
  folders: string[];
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
//
// A log that goes away during the read was deleted, or moved to a project that we listed before. A moved log
// still has usage to send, so we list and read everything again.
export async function readLogs(folders: string[], changedSince?: number): Promise<LogRead> {
  for (let reads = 1; ; reads++) {
    try {
      return await readOnce(folders, changedSince);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (reads === MAX_READS) {
        throw new Error("Claude Code logs were moved or deleted while we read them. Run the same command again.", { cause: error });
      }
      await setTimeout(1_000);
    }
  }
}

async function readOnce(folders: string[], changedSince?: number): Promise<LogRead> {
  const startedAt = Date.now();
  let completeUntil = startedAt - REQUEST_WRITE_DELAY_MS;
  const records: RawRecord[] = [];
  // The whole list first, so that a log which moves during the long part below is seen as gone.
  const logs: Array<{ folder: string; path: string }> = [];
  for (const folder of folders) {
    for await (const path of transcriptFiles(folder)) logs.push({ folder, path });
  }
  for (const { folder, path } of logs) {
    const { birthtimeMs, ctimeMs, mtimeMs } = await stat(path).catch(stopReading);
    if (changedSince !== undefined && mtimeMs < changedSince) continue;
    // <folder>/<project>/<session>.jsonl is a main file. Subagent files are deeper.
    const isSubagent = resolve(path, "../..") !== resolve(folder);
    // A copied file is a new file, or it keeps the dates of the first one (cp -c, Finder), and then only
    // ctime is new. Writing to a file sets mtime and ctime to the same time. Some disks do not save when
    // a file was made: then birthtime is 0, and the last change is the only time that we know.
    const arrivedAt = ctimeMs - mtimeMs > MINUTE ? ctimeMs : birthtimeMs || ctimeMs;
    const file: LogFile = { arrivedAt, changedAt: ctimeMs, folder, isSubagent };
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
  return { completeUntil, folders, partial: changedSince !== undefined, records };
}
