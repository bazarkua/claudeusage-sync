// A member can use Claude Code with several log folders on one computer (CLAUDE_CONFIG_DIR), for example
// one for work. The server knows one end for the uploads of a computer, and everything before it counts
// as sent. That is true only when each sync reads all folders. So the CLI remembers the folders it has
// synced. When a new one comes, or when the last upload did not come from all of them, it finds here
// what was never sent.
import type { UploadedDay } from "../api/ingest-client.js";
import { compareRecords, dedupe, recordWatermarkKey } from "../parse/dedupe.js";
import { FAILED_REQUEST_MODEL, type RawRecord } from "../parse/jsonl.js";

// The server takes 60 requests of one computer in an hour.
const MAX_PARTS = 20;

function groupBy<Key>(records: RawRecord[], keyOf: (record: RawRecord) => Key): RawRecord[][] {
  const groups = new Map<Key, RawRecord[]>();
  for (const record of records) {
    const rows = groups.get(keyOf(record));
    if (rows) rows.push(record);
    else groups.set(keyOf(record), [record]);
  }
  return [...groups.values()];
}

// The records of each log folder.
export const byFolder = (records: RawRecord[]) => groupBy(records, row => row.file?.folder);

// Splits new usage into uploads, in the order in which they must go up. Each upload holds the usage of
// one log folder, so that sentBy can find out later where it came from. The one with the newest message
// goes first and moves the end on the server. The others are then earlier than this end.
//
// What was here when the logs of another computer were copied (copiedAt) goes up before the rest and on
// its own: it is still in the logs of that computer too, which then finds exactly these messages and
// leaves them out.
//
// leftOut holds messages that may have gone up before. No upload goes over one of them: when the folder
// of that earlier upload is synced later, sentBy can still see that they never went up.
export function inUploads(records: RawRecord[], copiedAt: number, leftOut: RawRecord[] = []): Array<{ earlier: boolean; rows: RawRecord[] }> {
  const isBeforeCopy = (row: RawRecord) => Date.parse(row.timestamp) <= copiedAt;
  return [records.filter(isBeforeCopy), records.filter(row => !isBeforeCopy(row))].flatMap(part =>
    byFolder(part).sort((a, b) => compareRecords(b.at(-1)!, a.at(-1)!)).flatMap((rows) => {
      const gaps = leftOut.filter(row => row.file?.folder === rows[0].file?.folder);
      const parts = groupBy(rows, row => firstIndex(gaps, gap => gap.timestamp > row.timestamp));
      return parts.length > MAX_PARTS ? [rows] : parts;
    }).map((rows, index) => ({ earlier: index > 0, rows })));
}

// Which messages went up with uploads of this computer (own) and of the others: "sent" surely, "unsure"
// maybe. An upload holds the usage of one folder and starts and ends with one of its messages. So it came
// from the folder that has these two and as many messages from that time as it had. Messages of other
// folders from the same time were not in it.
//
// Often no folder fits exactly: Claude Code deleted some logs, or they moved to another folder. Then the
// upload came from a folder that has one of the two, and only messages in all such folders were surely
// sent. No other message from that time may go up: usage that is missing is better than usage that counts
// twice.
//
// An upload of another computer matters only when one of its two messages is here. A message that is
// older than its file came with a copy. When the account has another computer, it can be from there, and
// that computer uploads it itself.
//
// Time: O(L log L + U * log L + H) for L lines in the logs, U uploads and H lines within them. With the
// usual 30 days of logs and a few hundred uploads, H is about as large as L.
export function sentBy(own: UploadedDay[], others: UploadedDay[], records: RawRecord[]): { sent: Set<string>; unsure: Set<string> } {
  const sent = new Set<string>();
  // A session that goes on in a new file has its old messages there too, so one line that was written
  // here is enough.
  const isWrittenHere = ({ file, timestamp }: RawRecord) => !file || Date.parse(timestamp) >= file.arrivedAt;
  const writtenHere = new Set(records.filter(isWrittenHere).map(recordWatermarkKey));
  const maybeSent = new Set(others.length ? records.map(recordWatermarkKey).filter(key => !writtenHere.has(key)) : []);
  const sorted = records.toSorted(compareRecords);
  const folders = byFolder(records).map(rows => ({
    keys: new Set(rows.map(recordWatermarkKey)),
    messages: dedupe(rows.filter(row => row.model !== FAILED_REQUEST_MODEL)),
    name: rows[0].file?.folder,
    times: new Set(rows.map(row => row.timestamp)),
  }));
  for (const { end, isOwn, messages: count, start } of [
    ...own.map(upload => ({ ...upload, isOwn: true })), ...others.map(upload => ({ ...upload, isOwn: false })),
  ]) {
    const holders = folders.filter(({ times }) => times.has(start) || times.has(end));
    if (!isOwn && !holders.length) continue;
    const exact = holders.filter(({ messages, times }) =>
      times.has(start) && times.has(end) && within(messages, start, end).length === count);
    const sources = exact.length ? exact : holders;
    for (const row of within(sorted, start, end)) {
      if (exact.length && !exact.some(({ name }) => name === row.file?.folder)) continue;
      const key = recordWatermarkKey(row);
      // Logs of another computer that do not fit can have messages of this one in between.
      const isSure = (isOwn || exact.length) && sources.length && sources.every(({ keys }) => keys.has(key));
      (isSure ? sent : maybeSent).add(key);
    }
  }
  return { sent, unsure: new Set([...maybeSent].filter(key => !sent.has(key))) };
}

// The records from start to end, both included. They must be in time order.
function within(sorted: RawRecord[], start: string, end: string): RawRecord[] {
  return sorted.slice(firstIndex(sorted, row => row.timestamp >= start), firstIndex(sorted, row => row.timestamp > end));
}

// The index of the first record that fits, when all records after it fit too:
// https://en.wikipedia.org/wiki/Binary_search
function firstIndex(sorted: RawRecord[], fits: (row: RawRecord) => boolean): number {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (fits(sorted[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
}
