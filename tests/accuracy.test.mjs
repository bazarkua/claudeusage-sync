import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildPayload, hashWatermark } from "../dist/aggregate/payload.js";
import { detailPieces } from "../dist/aggregate/price-detail.js";
import { writeConfig } from "../dist/auth/config.js";
import { runSync } from "../dist/commands/sync.js";
import { dedupe } from "../dist/parse/dedupe.js";
import { readLogs } from "../dist/parse/read-logs.js";

test("a made-up log folder gives exactly these tokens", async () => {
  const { records } = await readLogs(fileURLToPath(new URL("fixtures/claude/projects", import.meta.url)));
  const { dailyBuckets } = buildPayload(dedupe(records), "test", "a".repeat(64));
  const counts = ({ inputTokens, outputTokens, cacheCreateTokens, cacheCreate1hTokens, cacheReadTokens }) =>
    [inputTokens, outputTokens, cacheCreateTokens, cacheCreate1hTokens, cacheReadTokens];
  const rows = Object.entries(dailyBuckets[0].perModel).map(([model, row]) =>
    [model, row.messageCount, counts(row), row.fast && counts(row.fast), row.longPrompt && counts(row.longPrompt)]);
  assert.equal(dailyBuckets.length, 1);
  // Input, output, cache writes, one-hour cache writes, cache reads.
  assert.deepEqual(rows.sort(), [
    ["claude-haiku-5-5", 2, [150, 340, 20_000, 0, 189_900], undefined, [50, 300, 20_000, 0, 90_000]],
    ["claude-opus-5-5", 2, [110, 2500, 3400, 2400, 15_000], [100, 2000, 400, 400, 5000], undefined],
    ["claude-sonnet-5", 1, [5, 70, 600, 0, 0], undefined, undefined],
  ]);
});

const MODEL = "claude-sonnet-5";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = ms => new Date(Date.now() - ms).toISOString();
const line = (id, timestamp, model = MODEL, stop_reason = "tool_use") => JSON.stringify({ timestamp, requestId: "r", sessionId: "s", message: {
  id, model, stop_reason, usage: { input_tokens: 5, output_tokens: 10, cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_1h_input_tokens: 100 } },
} }) + "\n";
const prompt = (timestamp, text) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, timestamp }) + "\n";
const request = timestamp => JSON.stringify({ type: "user", timestamp }) + "\n";

// A folder with these transcripts, and a server that keeps what it accepted.
async function computer(t, files, { checkpoint, coverage = {}, detailStatus = 200, earlierName } = {}) {
  const root = await mkdtemp(join(tmpdir(), "sync-accuracy-"));
  process.env.CLAUDEUSAGE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR = root;
  const project = join(root, "projects", "demo");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(project, name)), { recursive: true });
    await writeFile(join(project, name), text);
  }
  const uploads = [];
  const corrections = [];
  const requests = [];
  let machineId;
  const state = { hasData: false, machineWindowEnd: null, accountWindowEnd: null, ...coverage };
  const server = createServer(async (request, response) => {
    response.setHeader("Date", new Date().toUTCString());
    let body = "";
    for await (const chunk of request) body += chunk;
    if (request.url.startsWith("/api/coverage")) {
      requests.push(request.url);
      const { searchParams } = new URL(request.url, "http://localhost");
      const id = searchParams.get("machineId");
      machineId ??= id;
      const reply = id === machineId ? { ...state } : { hasData: state.hasData, accountWindowEnd: null, machineWindowEnd: null, ...earlierName };
      if (!searchParams.has("detail")) delete reply.uploadsWithoutDetail;
      return response.end(JSON.stringify(reply));
    }
    if (request.url === "/api/ingest/detail") {
      corrections.push(JSON.parse(body));
      response.writeHead(detailStatus);
      const { uploads: ids } = corrections.at(-1);
      if (detailStatus === 200) state.uploadsWithoutDetail = state.uploadsWithoutDetail?.filter(({ id }) => ids && !ids.includes(id));
      return response.end(JSON.stringify({ correctedDays: 1 }));
    }
    const upload = JSON.parse(body);
    uploads.push(upload);
    Object.assign(state, { hasData: true, machineWindowEnd: upload.windowEnd, machineWindowKey: upload.windowEndKey });
    response.end(JSON.stringify({ accepted: true, messageCount: 1, newRecords: 1, updatedAt: "", userId: "test" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); return rm(root, { recursive: true, force: true }); });
  t.mock.method(console, "log", () => {});
  const apiBase = process.env.CLAUDEUSAGE_API = "http://127.0.0.1:" + server.address().port;
  await writeConfig({ apiBase, token: "cu_live_" + randomBytes(24).toString("hex"), ...checkpoint });
  const sum = field => uploads.flatMap(({ dailyBuckets }) => dailyBuckets)
    .reduce((total, { perModel }) => total + perModel[MODEL][field], 0);
  return { corrections, project, requests, sum, uploads };
}

test("a response that is added to a file after it was read is not lost", async t => {
  const { project, sum } = await computer(t, {
    "a.jsonl": line("a1", ago(HOUR)) + request(ago(5 * MINUTE)), "b.jsonl": request(ago(2 * MINUTE)) + line("b1", ago(MINUTE)) });
  await runSync({});
  assert.equal(sum("messageCount"), 1);
  // Claude Code writes the response to the first file only now. It is older than b1.
  await appendFile(join(project, "a.jsonl"), line("a2", ago(4 * MINUTE)));
  await runSync({});
  assert.deepEqual([sum("messageCount"), sum("inputTokens"), sum("outputTokens")], [3, 15, 30]);
});

for (const [name, files, messages, text] of [
  ["nothing waits when every response is complete", [request(ago(5 * MINUTE)) + line("a", ago(4 * MINUTE)),
    request(ago(2 * MINUTE)) + line("b", ago(MINUTE))], 2, /^synced/],
  ["what is newer than an open request waits", [line("a", ago(8 * MINUTE)) + request(ago(5 * MINUTE)),
    request(ago(7 * MINUTE)) + line("b", ago(6 * MINUTE)) + line("c", ago(MINUTE))], 2, /goes up with your next sync/],
  ["a session that was closed during a response holds back half an hour at most", [request(ago(50 * MINUTE)),
    request(ago(41 * MINUTE)) + line("b", ago(40 * MINUTE)) + line("c", ago(20 * MINUTE))], 1, /goes up with your next sync/],
  ["a response that the member stopped holds nothing back", [request(ago(5 * MINUTE)) + prompt(ago(4 * MINUTE), "[Request interrupted by user]"),
    request(ago(3 * MINUTE)) + line("b", ago(2 * MINUTE))], 1, /^synced/],
  ["a session that ended with /exit holds nothing back", [line("a", ago(6 * MINUTE)) +
    prompt(ago(5 * MINUTE), "<command-name>/exit</command-name>") + prompt(ago(5 * MINUTE), "<local-command-stdout>Bye!</local-command-stdout>"),
    request(ago(3 * MINUTE)) + line("b", ago(2 * MINUTE))], 2, /^synced/],
  ["a command that Claude answers is an open request", [prompt(ago(5 * MINUTE), "<command-name>/review</command-name>"),
    request(ago(3 * MINUTE)) + line("b", ago(2 * MINUTE))], 0, /can't be uploaded yet/],
  ["a log without stop reasons holds back ten minutes at most", [request(ago(40 * MINUTE)) + line("a", ago(30 * MINUTE), MODEL, null),
    request(ago(21 * MINUTE)) + line("b", ago(20 * MINUTE)) + line("c", ago(5 * MINUTE))], 2, /goes up with your next sync/],
  ["a file with responses but no known requests holds back ten minutes too", [line("a", ago(20 * MINUTE)),
    line("b", ago(5 * MINUTE))], 1, /goes up with your next sync/],
  ["a new member whose only usage has to wait is told so", [request(ago(4 * MINUTE)) + line("a", ago(3 * MINUTE), MODEL, null),
    request(ago(2 * MINUTE)) + line("b", ago(MINUTE))],
    0, /can't be uploaded yet.*in 30 minutes/],
  ["a failed request is not usage", [line("a", ago(HOUR), "<synthetic>")], 0, /no new Claude Code usage/],
]) {
  test(name, async t => {
    const { sum } = await computer(t, { "a.jsonl": files[0], "b.jsonl": files[1] ?? "" });
    await runSync({});
    assert.equal(sum("messageCount"), messages);
    // The last line before the profile address, which has an empty line above it.
    const printed = console.log.mock.calls.map(call => String(call.arguments[0])).filter(line => !line.includes("profile:"));
    assert.match(printed.at(-1), text);
  });
}

test("a folder that can't be read stops the sync, so that its usage is not skipped", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async t => {
  const { project, sum } = await computer(t, { "a.jsonl": line("a", ago(HOUR)), "../locked/b.jsonl": line("b", ago(2 * HOUR)) });
  const locked = join(project, "../locked");
  await chmod(locked, 0o000);
  await assert.rejects(runSync({}), /Cannot read all Claude Code logs.*permission denied.*locked/);
  await chmod(locked, 0o700);
  await runSync({});
  assert.equal(sum("messageCount"), 2);
});

// The old file holds a message that is newer than the file's last change. That
// can't happen for real; here it shows whether the file was read.
const firstSync = ago(21 * HOUR);
for (const [name, change, messages, checkpoint] of [
  ["leaves old files out when the server has everything before them", {}, 1],
  ["reads all files when the server has no data", { hasData: false }, 2],
  ["reads all files when the server's window is older", { machineWindowEnd: ago(30 * HOUR), machineWindowKey: null }, 2],
  ["reads all files when the last receipt is not in the recent ones", { machineWindowKey: hashWatermark("gone:r") }, 2],
  ["reads all files when the checkpoint's message is not in the recent ones", {}, 2,
    { lastSyncAt: firstSync, lastSyncMessageId: "first:r" }],
]) {
  test("a background sync " + name, async t => {
    const sent = ago(20 * HOUR);
    const { project, sum } = await computer(t,
      { "old.jsonl": line("first", firstSync) + line("old", ago(2 * HOUR)), "new.jsonl": line("sent", sent) + line("new", ago(HOUR)) },
      { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r", ...checkpoint },
        coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r"), ...change } });
    const longAgo = new Date(Date.now() - 100 * HOUR);
    await utimes(join(project, "old.jsonl"), longAgo, longAgo);
    await runSync({ recentOnly: true });
    assert.equal(sum("messageCount"), messages);
  });
}

for (const [detailStatus, requests] of [[200, 1], [404, 2]]) {
  test(`the detail of earlier uploads goes out from all files, also in the background (${detailStatus})`, async t => {
    const [first, never, other, sent] = [200, 199, 100, 20].map(hours => ago(hours * HOUR));
    const { corrections, project, sum } = await computer(t,
      { "old.jsonl": line("old", first), "new.jsonl": line("sent", sent) + line("new", ago(HOUR)),
        "old/subagents/agent-1.jsonl": line("never", never) + line("sub", other) + line("folder", ago(50 * HOUR)) },
      { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" }, detailStatus,
        coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: null, uploadsWithoutDetail: [
          // A version before 0.4.3 did not read the files of subagents.
          { start: first, end: ago(150 * HOUR), subagents: false },
          { start: ago(140 * HOUR), end: other, subagents: true },
          // From another log folder: its first and last message are not here.
          { start: ago(60 * HOUR), end: ago(40 * HOUR), subagents: true },
          { start: ago(30 * HOUR), end: sent, subagents: true },
        ] } });
    const longAgo = new Date(Date.now() - 100 * HOUR);
    await utimes(join(project, "old.jsonl"), longAgo, longAgo);
    await runSync({ recentOnly: true });
    await runSync({ recentOnly: true });
    // The newest message is not part of it either. Its own upload has the detail.
    assert.deepEqual(corrections[0].pieces, [first, other, sent].map(time =>
      // The date on this computer. The en-CA form of a date is 2026-12-20.
      ({ cacheCreate1hTokens: 100, date: new Date(time).toLocaleDateString("en-CA"), firstMessageAt: time, lastMessageAt: time, modelId: MODEL })));
    assert.equal(corrections[0].windowEnd, sent);
    assert.equal(corrections.length, requests);
    assert.deepEqual([sum("messageCount"), sum("cacheCreate1hTokens")], [1, 100]);
  });
}

test("usage that went up under an earlier name of this computer is corrected too, but only from all files", async t => {
  const [old, sent] = [ago(50 * HOUR), ago(20 * HOUR)];
  const { corrections, uploads } = await computer(t, { "a.jsonl": line("old", old) + line("sent", sent) + line("new", ago(HOUR)) },
    { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
      coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: hashWatermark("sent:r") },
      earlierName: { machineWindowEnd: old, uploadsWithoutDetail: [{ start: old, end: old, subagents: true }] } });
  await runSync({ recentOnly: true });
  assert.deepEqual([uploads.length, corrections.length], [1, 0]);
  await runSync({});
  assert.deepEqual([corrections[0].windowEnd, corrections[0].pieces.length], [old, 1]);
  assert.notEqual(corrections[0].machineId, uploads[0].machineId);
});

test("no price detail is sent when these logs are from another folder", async t => {
  const { corrections, sum } = await computer(t, { "a.jsonl": line("a", ago(50 * HOUR)) + line("b", ago(HOUR)) },
    { coverage: { hasData: true, machineWindowEnd: ago(40 * HOUR), machineWindowKey: null,
      uploadsWithoutDetail: [{ start: ago(60 * HOUR), end: ago(40 * HOUR), subagents: true }] } });
  await runSync({});
  assert.deepEqual([corrections.length, sum("messageCount")], [0, 1]);
});

test("a piece of price detail never crosses midnight in any time zone", () => {
  // Midnight in India is 18:30 UTC, and in Nepal 18:15 UTC.
  const row = (time, more) => ({ messageId: time, requestId: "r", model: MODEL, timestamp: `2026-12-20T${time}.000Z`,
    inputTokens: 1, outputTokens: 1, cacheCreateTokens: 5, cacheCreate1hTokens: 5, cacheReadTokens: 0, ...more });
  const rows = [row("18:14:59"), row("18:15:00"), row("18:29:59"), row("18:30:00"), row("19:00:00", { cacheCreate1hTokens: 0 })];
  assert.deepEqual(detailPieces(rows).map(piece => piece.cacheCreate1hTokens), [5, 10, 5]);
});

test("a folder without usage gives an error that names it, before any sign-in", async t => {
  const { project } = await computer(t, { "a.jsonl": '{"type":"user"}\n' });
  await rm(join(process.env.CLAUDEUSAGE_CONFIG_DIR, ".claudeusage"), { recursive: true });
  await assert.rejects(runSync({}), error =>
    error.message.includes(join(project, "..")) && error.message.includes("CLAUDE_CONFIG_DIR"));
});

test("only the uploads from this log folder are corrected, without messages that they left out", async t => {
  const times = Array.from({ length: 10 }, (_, index) => ago((100 - index) * HOUR));
  const [a, b, late, end, c, d, e, f, lone, sent] = times;
  const upload = (id, start, until, messages) => ({ end: until, id, messages, start, subagents: true });
  const { corrections, project, requests } = await computer(t, {
    "one.jsonl": line("a", a) + line("end", end) + line("c", c) + line("d", d) + line("lone", lone) + line("sent", sent),
    // The response "late" was not complete when the first upload ran.
    "two.jsonl": line("b", b) + line("late", late) + line("e", e),
  }, { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" },
    coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: null, uploadsWithoutDetail: [
      upload("left-one-out", a, end, 3),
      // The logs with its first and last message were deleted, but three of its five messages are here.
      upload("edges-gone", ago(96.5 * HOUR), f, 5),
      // One of nine messages: these are from another log folder.
      upload("other-folder", ago(92.5 * HOUR), ago(91.5 * HOUR), 9),
    ] } });
  await runSync({ recentOnly: true });
  const [{ pieces, uploads }] = corrections;
  assert.deepEqual(uploads, ["left-one-out", "edges-gone"]);
  assert.deepEqual(pieces.map(piece => piece.firstMessageAt), [a, b, end, c, d, e]);

  // The third upload stays open. The next background sync does not ask for it and leaves old files alone.
  const longAgo = new Date(Date.now() - 200 * HOUR);
  await utimes(join(project, "two.jsonl"), longAgo, longAgo);
  await chmod(join(project, "two.jsonl"), 0o000);
  await runSync({ recentOnly: true });
  await chmod(join(project, "two.jsonl"), 0o600);
  await runSync({});
  // Each sync asks once or twice, for the current id of this computer and for an earlier one.
  const asked = requests.map(url => url.includes("detail")).filter((flag, index, all) => flag !== all[index - 1]);
  assert.deepEqual([corrections.length, asked], [1, [true, false, true]]);
});

test("a computer that got a new id with a new name goes on from its checkpoint", async t => {
  const sent = ago(50 * HOUR);
  const { sum } = await computer(t, { "a.jsonl": line("sent", sent) + line("new", ago(HOUR)) }, { checkpoint: { lastSyncAt: sent },
    coverage: { hasData: true, otherComputers: [[{ end: sent, messages: 1, start: sent }]] } });
  await runSync({});
  assert.equal(sum("messageCount"), 1);
});

test("what another computer had not uploaded when its logs were copied goes up on its own", async t => {
  const [first, last, unsent] = [ago(50 * HOUR), ago(49 * HOUR), ago(HOUR)];
  const { project, uploads } = await computer(t, { "copied.jsonl": request(ago(51 * HOUR)) + line("a", first) + line("b", last) + line("c", unsent) },
    { coverage: { hasData: true, otherComputers: [[{ end: last, messages: 2, start: first }]] } });
  // A minute later. The time that the system keeps for the copied file does not move.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + MINUTE });
  const own = ago(MINUTE / 2);
  await writeFile(join(project, "own.jsonl"), request(ago(MINUTE)) + line("d", own));
  await runSync({});
  assert.deepEqual(uploads.map(upload => [upload.windowStart, upload.windowEnd]), [[unsent, unsent], [own, own]]);
});

test("a background sync reads all files when some recent logs are a copy", async t => {
  const [sent, first, middle, last] = [ago(60 * HOUR), ago(50 * HOUR), ago(49 * HOUR), ago(48 * HOUR)];
  const { project, uploads } = await computer(t, { "sent.jsonl": line("sent", sent), "first.jsonl": line("first", first),
    "middle.jsonl": line("middle", middle).replace('"sessionId":"s"', '"sessionId":"other"'), "last.jsonl": line("last", last) },
  { checkpoint: { lastSyncAt: sent, lastSyncMessageId: "sent:r" }, coverage: { hasData: true, machineWindowEnd: sent, machineWindowKey: null,
    otherComputers: [[{ end: last, messages: 3, start: first }]] } });
  const longAgo = new Date(Date.now() - 200 * HOUR);
  await utimes(join(project, "first.jsonl"), longAgo, longAgo);
  await runSync({ recentOnly: true });
  assert.equal(uploads.length, 0);
});
