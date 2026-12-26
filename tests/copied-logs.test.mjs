import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadedElsewhere } from "../dist/aggregate/copied-logs.js";
import { splitRecords } from "../dist/commands/sync.js";

// "05T10" is 10:00 UTC on 5 December.
const at = time => `2026-12-${time}:00:00.000Z`;

// One message for each time, all in the session "name", whose log was last changed at `changed`.
function session(name, changed, ...times) {
  const file = { changedAt: Date.parse(at(changed)), isSubagent: false };
  return times.map(time => ({ cacheCreate1hTokens: 0, cacheCreateTokens: 0, cacheReadTokens: 0, fast: false, file,
    inputTokens: 1, longPrompt: false, messageId: `${name}-${time}`, model: "claude-opus-4-8", outputTokens: 1,
    requestId: "request", sessionId: name, timestamp: at(time) }));
}
const day = (start, end, messages) => ({ end: at(end), messages, start: at(start) });

// What the other computer uploaded on three days. The logs were copied on the 7th at 12:00.
const uploaded = [day("05T08", "05T11", 3), day("06T08", "06T11", 3)];
const copy = changed => [
  ...session("first", changed, "05T08", "05T09", "05T11"),
  ...session("second", changed, "06T08", "06T09", "06T11"),
];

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
  ["when nobody can tell whose message it is, only the copied day is left out and not the whole session",
    [...copy("07T12"), ...session("own", "08T09", "05T15", "06T10")], uploaded, ["own-05T15"]],
  ["a single copied session is left out, and the rest of the day is not",
    [...session("second", "07T12", "06T09", "06T11"), ...session("own", "06T10", "06T07", "06T10")],
    [day("05T08", "05T11", 30), day("06T08", "06T11", 30)], ["own-06T07", "own-06T10"]],
  ["two copied sessions with the first and the last message of a day do not make the whole day a copy",
    [...session("first", "07T12", "06T08"), ...session("last", "07T12", "06T11"), ...session("own", "07T12", "06T10")],
    [day("06T08", "06T11", 30)], ["own-06T10"]],
];

for (const [name, records, days, expected] of cases) {
  test(name, () => {
    const { selected } = splitRecords(records, undefined, uploadedElsewhere(records, [days]).uploaded);
    assert.deepEqual(selected.map(row => row.messageId), expected);
  });
}
