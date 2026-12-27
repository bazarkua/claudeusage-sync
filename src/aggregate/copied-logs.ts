import type { UploadedDay } from "../api/ingest-client.js";
import { dedupe, recordWatermarkKey } from "../parse/dedupe.js";
import { FAILED_REQUEST_MODEL, type RawRecord } from "../parse/jsonl.js";
import { byFolder } from "./log-folders.js";

type CopiedMessages = { copiedAt: number; unsure: Set<string>; uploaded: Set<string> };

// A copy can lack some messages of a day, for example when a log was deleted by hand.
const NEARLY_ALL = 0.9;

// Whether these logs have the first or the last message of a day that another computer uploaded.
export function hasCopiedLogs(records: RawRecord[], computers: UploadedDay[][]): boolean {
  const times = new Set(records.map(row => row.timestamp));
  return computers.some(days => days.some(({ start, end }) => times.has(start) || times.has(end)));
}

// The keys of the messages here that another computer of this account has uploaded already. That
// happens when the logs were copied, for example to a new computer, or when two computers share a
// folder. The server tells when each uploaded day started and ended and how many messages it
// had, so nothing about these logs has to leave this computer to find out.
//
// A day is a copy when its first and last message and nearly all in between are here. When both
// computers were used on such a day and we can't tell their messages apart, all of them count as
// uploaded: usage that is missing is better than usage that counts twice.
//
// copiedAt is when the logs came to this computer, when a whole day of them did.
//
// unsure holds the messages of a day whose count agrees only with the failed requests here. They stay
// out too, but maybe no computer uploaded them.
//
// Time: O(D * M) for D uploaded days that are here and M messages. A copy of 30 days of heavy use has
// about 200 and 100,000 of them, which takes 0.3 seconds. Reading such logs takes several.
export function uploadedElsewhere(records: RawRecord[], computers: UploadedDay[][]): CopiedMessages {
  // Each upload holds the usage of one log folder, so each folder here is compared on its own.
  const found = byFolder(records).map(rows => copiedMessages(rows, computers));
  return {
    copiedAt: Math.min(Infinity, ...found.map(({ copiedAt }) => copiedAt)),
    unsure: new Set(found.flatMap(({ unsure }) => [...unsure])),
    uploaded: new Set(found.flatMap(({ uploaded }) => [...uploaded])),
  };
}

function copiedMessages(records: RawRecord[], computers: UploadedDay[][]): CopiedMessages {
  const uploaded = new Set<string>();
  const unsure = new Set<string>();
  let copiedAt = Infinity;
  if (!hasCopiedLogs(records, computers)) return { copiedAt, unsure, uploaded };
  const messages = dedupe(records);
  const byTime = new Map(records.map(row => [row.timestamp, row]));
  const oldest = messages[0].timestamp;

  for (const days of computers) {
    // The newest message of each session that is surely from the other computer.
    const theirNewest = new Map<string, string>();
    const add = (rows: RawRecord[], isSure: boolean) => {
      for (const row of rows) {
        uploaded.add(recordWatermarkKey(row));
        if (isSure && row.timestamp > (theirNewest.get(row.sessionId) ?? "")) theirNewest.set(row.sessionId, row.timestamp);
      }
    };
    const arrivals: number[] = [];
    let copiedDayBefore = false;
    for (const { start, end, failedRequestsCounted, messages: count } of days) {
      const first = byTime.get(start);
      const last = byTime.get(end);
      const edges = [first, last].filter(row => row !== undefined);
      const inside = edges.length ? messages.filter(row => row.timestamp >= start && row.timestamp <= end) : [];
      // Copying a file sets the time of its last change on this computer. So the copy was made then,
      // unless the session went on here.
      const arrived = Math.min(...edges.map(row => row.file?.changedAt ?? Infinity));
      arrivals.push(arrived);
      // Claude Code deletes old logs, so the oldest day can have lost its beginning.
      const isCopy = Boolean(last && (first ? inside.length >= count * NEARLY_ALL : start < oldest));
      add(edges, true);
      if (isCopy) {
        // A file that did not change since the copy came was here before, so it is from this computer.
        // The count has to agree: the other files must hold all messages of the upload.
        const arrivedLater = inside.filter(row => (row.file?.changedAt ?? Infinity) >= arrived);
        const theirs = arrivedLater.length >= count ? arrivedLater : inside;
        add(theirs, theirs.length <= count / NEARLY_ALL);
        // When it agrees only with failed requests that the upload did not count, a message in an older file
        // can be from the upload too.
        if (!failedRequestsCounted && theirs.filter(row => row.model !== FAILED_REQUEST_MODEL).length < count) {
          for (const row of inside) unsure.add(recordWatermarkKey(row));
        }
        copiedAt = Math.min(copiedAt, arrived);
      } else if (first && copiedDayBefore) {
        // The copy was made during this day, and the other computer was used after it.
        const arrival = Math.min(...arrivals.filter(time => time >= Date.parse(start)));
        add(inside.filter(row => Date.parse(row.timestamp) <= arrival), false);
      }
      copiedDayBefore = isCopy;
    }
    // A log is written from top to bottom, so what a session has before one of their messages is
    // from the other computer too.
    for (const row of messages) {
      if (row.sessionId && row.timestamp <= (theirNewest.get(row.sessionId) ?? "")) uploaded.add(recordWatermarkKey(row));
    }
  }
  return { copiedAt, unsure, uploaded };
}
