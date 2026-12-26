import assert from "node:assert/strict";
import { test } from "node:test";
import { inUploads, sentBy } from "../dist/aggregate/log-folders.js";
import { dedupe } from "../dist/parse/dedupe.js";

// "05T10" is 10:00 UTC on 5 December.
const at = time => `2026-12-${time}:00:00.000Z`;

// One message for each time in one log of this folder, which came there at `arrived`.
function log(folder, arrived, ...times) {
  const file = { arrivedAt: Date.parse(at(arrived)), folder, isSubagent: false };
  return times.map(time => ({ file, messageId: time, model: "claude-opus-4-8", outputTokens: 1, requestId: folder, timestamp: at(time) }));
}
const home = log("home", "05T12", "05T08", "05T12");
const work = log("work", "05T07", "05T07", "05T10");
const copy = log("copy", "05T12", "05T08");

const fork = log("work", "05T11", "05T10", "05T11");
// The work folder with a copy of the first message of the other one.
const shared = [{ ...home[0], file: work[0].file }, ...work];

// What was surely in an upload from 8:00 to 12:00, and what maybe was. The upload had 2 messages unless
// the last value says otherwise.
for (const [name, records, isOwn, expected, messages = 2] of [
  ["an upload of one folder has nothing of another folder", [...home, ...work], true, [["05T08:home", "05T12:home"], []]],
  ["when a message of the folder is gone, messages of other folders from that time can be sent", [...home, ...work], true,
    [["05T08:home", "05T12:home"], ["05T10:work"]], 3],
  ["an upload that fits one folder exactly has nothing of a folder with a copied message", [...shared, ...home, ...copy], true,
    [["05T08:home", "05T12:home"], []]],
  ["when two folders can have the upload, only the messages in both were surely sent", [...shared, ...home], true,
    [["05T08:home"], ["05T10:work", "05T12:home"]], 3],
  ["when no folder has the upload, all from that time can be sent", work, true, [[], ["05T10:work"]]],
  ["an upload of another computer does not matter without its logs", work, false, [[], []]],
  ["when a part of another computer's upload is here, all from that time can be sent", [...copy, ...work], false,
    [[], ["05T08:copy", "05T10:work"]]],
  ["a message that is older than its file can be from the other computer", log("work", "05T09", "05T07", "05T10"), false, [[], ["05T07:work"]]],
  ["a message that is older than its file is from here when there is no other computer", log("work", "05T09", "05T07"), true, [[], []]],
  ["a session that goes on in a new file is no copy", [...work, ...fork], false, [[], []]],
]) {
  test(name, () => {
    const uploads = [{ end: at("05T12"), messages, start: at("05T08") }];
    const { sent, unsure } = sentBy(isOwn ? uploads : [], isOwn ? [] : uploads, records);
    assert.deepEqual([[...sent].sort(), [...unsure].sort()], expected);
  });
}

test("each folder gets its own upload, the newest first, and what is older than a copy goes before them", () => {
  const records = [...work, ...home, ...log("work", "06T10", "06T10"), ...log("home", "06T09", "06T09")]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  assert.deepEqual(inUploads(records, Date.parse(at("05T20"))).map(({ earlier, rows }) => [earlier, ...rows.map(row => `${row.messageId}:${row.requestId}`)]), [
    [false, "05T08:home", "05T12:home"], [true, "05T07:work", "05T10:work"], [false, "06T10:work"], [true, "06T09:home"],
  ]);
});

test("no upload goes over a message of its folder that was left out", () => {
  const records = log("work", "05T07", "05T07", "05T08", "05T11");
  const [leftOut, other] = [log("work", "05T07", "05T10"), log("home", "05T07", "05T10")];
  const times = uploads => uploads.map(({ rows }) => rows.map(row => row.messageId));
  assert.deepEqual(times(inUploads(records, -Infinity, leftOut)), [["05T07", "05T08"], ["05T11"]]);
  assert.deepEqual(times(inUploads(records, -Infinity, other)), [["05T07", "05T08", "05T11"]]);
  // The server takes only 60 requests in an hour, so many small parts go up as one.
  const hours = Array.from({ length: 46 }, (_, index) => `${String(1 + Math.floor(index / 24)).padStart(2, "0")}T${String(index % 24).padStart(2, "0")}`);
  const odd = log("work", "01T00", ...hours.filter((_, index) => index % 2));
  assert.equal(inUploads(log("work", "01T00", ...hours.filter((_, index) => index % 2 === 0)), -Infinity, odd).length, 1);
});

test("messages of the same millisecond have the order of the checkpoint, where Z comes before a", () => {
  const rows = ["a", "Z"].map(id => ({ ...log(id, "05T10", "05T10")[0], messageId: id }));
  assert.deepEqual(inUploads(rows, -Infinity).map(upload => upload.rows[0].messageId), ["a", "Z"]);
  assert.deepEqual(dedupe(rows).map(row => row.messageId), ["Z", "a"]);
});
