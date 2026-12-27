import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadedElsewhere } from "../dist/aggregate/copied-logs.js";
import { splitRecords } from "../dist/commands/sync.js";
import { FAILED_REQUEST_MODEL } from "../dist/parse/jsonl.js";

// "05T10" is 10:00 UTC on 5 December.
const at = time => `2026-12-${time}:00:00.000Z`;

// One message for each time, all in the session "name", whose log was last changed at `changed`. That is
// also when it came to this computer, unless writtenHere says that it was made here.
function session(name, changed, ...times) {
  const file = { arrivedAt: Date.parse(at(changed)), changedAt: Date.parse(at(changed)), isSubagent: false };
  return times.map(time => ({ cacheCreate1hTokens: 0, cacheCreateTokens: 0, cacheReadTokens: 0, fast: false, file,
    inputTokens: 1, longPrompt: false, messageId: `${name}-${time}`, model: "claude-opus-4-8", outputTokens: 1,
    requestId: "request", sessionId: name, timestamp: at(time) }));
}
const writtenHere = rows => rows.map(row => ({ ...row, file: { ...row.file, arrivedAt: Date.parse(rows[0].timestamp) } }));
const failed = rows => rows.map(row => ({ ...row, model: FAILED_REQUEST_MODEL }));
const day = (start, end, messages, failedRequestsCounted = false) => ({ end: at(end), failedRequestsCounted, messages, start: at(start) });

// What the other computer uploaded on three days. The logs were copied on the 7th at 12:00.
const uploaded = [day("05T08", "05T11", 3), day("06T08", "06T11", 3)];
const copy = changed => [
  ...session("first", changed, "05T08", "05T09", "05T11"),
  ...session("second", changed, "06T08", "06T09", "06T11"),
];

// Here are two of three uploaded messages with a failed request in between, and a message in an older file.
const withFailed = [...session("copied", "07T12", "06T08", "06T11"), ...failed(session("copied", "07T12", "06T10")),
  ...writtenHere(session("own", "06T09", "05T15", "06T09"))];

const cases = [
  ["a copied log is left out, and what was added to it here is not",
    [...copy("07T12"), ...session("second", "08T09", "08T08", "08T09")], uploaded, ["second-08T08", "second-08T09"]],
  ["a second computer that shares no message keeps all of its usage",
    session("own", "06T10", "05T07", "05T10", "06T10"), uploaded, ["own-05T07", "own-05T10", "own-06T10"]],
  ["the oldest day is a copy too when Claude Code deleted its first log",
    copy("07T12").slice(1), uploaded, []],
  ["a copy made during a day has only what was there by then",
    [...copy("07T12"), ...session("third", "07T12", "07T08", "07T11"), ...session("own", "07T15", "07T14")],
    [...uploaded, day("07T08", "07T20", 9)], ["own-07T14"]],
  ["a second log folder that is no copy keeps its usage from the same time",
    [...copy("07T12"), ...session("own", "08T09", "06T10").map(row => ({ ...row, file: { ...row.file, folder: "work" } }))], uploaded, ["own-06T10"]],
  ["usage from before the copy on the same day stays when the other files hold the whole upload",
    [...copy("07T12"), ...session("own", "06T10", "06T10")], uploaded, ["own-06T10"]],
  ["a failed request here does not stand in for a message that the computer with the copy uploaded",
    [...writtenHere(session("early", "06T09", "06T09")),
      ...writtenHere([...session("late", "06T11", "06T08", "06T11"), ...failed(session("late", "06T11", "06T10"))])],
    [day("06T08", "06T11", 3)], []],
  ["nearly as many messages as the upload had are not enough when a failed request is one of them",
    [...writtenHere(session("early", "06T09", "06T09")),
      ...writtenHere([...session("late", "06T12", "06T01", "06T02", "06T03", "06T04", "06T05", "06T06", "06T07", "06T08", "06T11", "06T12"),
        ...failed(session("late", "06T12", "06T10"))])], [day("06T01", "06T12", 11)], []],
  ["usage from before the copy is left out when the count agrees only with a failed request that the upload did not count",
    withFailed, [day("06T08", "06T11", 3)], ["own-05T15"]],
  ["usage from before the copy stays when the upload counted the failed request",
    withFailed, [day("06T08", "06T11", 3, true)], ["own-05T15", "own-06T09"]],
  ["usage from before the copy is left out when more failed requests than missing messages are here",
    [...withFailed, ...failed(session("more", "07T12", "06T10"))], [day("06T08", "06T11", 3)], ["own-05T15"]],
  ["a failed request changes nothing when the other files hold the whole upload",
    [...withFailed, ...session("third", "07T12", "06T10")], [day("06T08", "06T11", 3)], ["own-05T15", "own-06T09"]],
  ["a failed request does not make an earlier day of a copied session look like usage of this computer",
    [...session("copied", "06T14", "05T09", "06T09"), ...session("late", "06T14", "06T08", "06T12"),
      ...failed(session("late", "06T14", "06T11")), ...writtenHere(session("own", "06T10", "06T10"))],
    [day("05T08", "05T11", 3), day("06T08", "06T12", 4)], []],
  ["a message from here that the other computer uploaded is left out when a log here was made again",
    [...session("copied", "07T12", "06T08", "06T11"), ...writtenHere(session("sent", "06T09", "06T09")),
      ...session("again", "06T12", "06T10")], [day("06T08", "06T11", 3)], []],
  ["usage from before the copy is left out when copying took a moment and nobody can tell whose it is",
    [...session("early", "07T11", "06T09"), ...session("late", "07T12", "06T08", "06T11"),
      ...writtenHere(session("own", "06T10", "06T10"))], [day("06T08", "06T11", 3)], []],
  ["when nobody can tell whose message it is, only the copied day is left out and not the whole session",
    [...copy("07T12"), ...session("own", "08T09", "05T15", "06T10")], uploaded, ["own-05T15"]],
  ["a single copied session is left out, and the rest of the day is not",
    [...session("second", "07T12", "06T09", "06T11"), ...session("own", "06T10", "06T07", "06T10")],
    [day("05T08", "05T11", 30), day("06T08", "06T11", 30)], ["own-06T07", "own-06T10"]],
  ["two copied sessions with the first and the last message of a day do not make the whole day a copy",
    [...session("first", "07T12", "06T08"), ...session("last", "07T12", "06T11"), ...session("own", "07T12", "06T10")],
    [day("06T08", "06T11", 30)], ["own-06T10"]],
];

// The messages that a sync would upload.
function toUpload(records, days) {
  const { unsure, uploaded } = uploadedElsewhere(records, [days]);
  const usage = records.filter(row => row.model !== FAILED_REQUEST_MODEL);
  return splitRecords(usage, undefined, new Set([...uploaded, ...unsure])).selected.map(row => row.messageId);
}

for (const [name, records, days, expected] of cases) {
  test(name, () => assert.deepEqual(toUpload(records, days), expected));
}

test("a day whose count agrees only with a failed request still tells when the copy came", () => {
  const records = [...withFailed, ...session("copied", "07T12", "07T08"), ...session("own", "07T15", "07T11", "07T14")];
  const days = [day("06T08", "06T11", 3), day("07T08", "07T20", 9)];
  assert.equal(uploadedElsewhere(records, [days]).copiedAt, Date.parse(at("07T12")));
  assert.deepEqual(toUpload(records, days), ["own-05T15", "own-07T14"]);
});
