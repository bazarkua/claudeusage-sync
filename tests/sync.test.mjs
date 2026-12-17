import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPayload, latestWatermark } from "../dist/aggregate/payload.js";
import { getMachineId, pinMachineId } from "../dist/auth/machine.js";
import { parseSince, pendingRecords, recordsAfterProbe } from "../dist/commands/sync.js";
import { computeHoursActive } from "../dist/parse/hours.js";

function record(messageId, minute, outputTokens) {
  return {
    messageId,
    timestamp: `2026-12-01T12:${minute}:00.000Z`,
    model: "claude-sonnet-4-6",
    inputTokens: 10,
    outputTokens,
    cacheCreateTokens: 4,
    cacheReadTokens: 50,
    sessionId: "session",
    requestId: "request",
  };
}

test("a streaming continuation adds only the growth since the last upload", () => {
  const initial = record("first", "00", 1);
  const final = record("first", "05", 100);
  const next = record("second", "07", 12);
  const pending = pendingRecords([initial, final, next], latestWatermark([initial]));
  const bucket = buildPayload(pending, "test", "a".repeat(64)).dailyBuckets[0];
  const model = bucket.perModel["claude-sonnet-4-6"];
  assert.equal(model.outputTokens, 111);
  assert.equal(model.inputTokens, 10);
  assert.equal(model.cacheCreateTokens, 4);
  assert.equal(model.cacheReadTokens, 50);
  assert.equal(model.messageCount, 1);
  assert.equal(bucket.sessionCount, 0);
  assert.deepEqual(pendingRecords([initial, final, next], latestWatermark(pending)), []);
});

test("same-time messages past the stored key still sync", () => {
  const first = record("a", "00", 40);
  const second = record("b", "00", 2);
  const selected = pendingRecords([second, first], latestWatermark([first]));
  assert.deepEqual(selected.map((row) => row.messageId), ["b"]);
});

test("invalid --since calendar dates cannot roll into another month", () => {
  assert.throws(() => parseSince("2026-02-29"), /bad --since/);
  assert.equal(new Date(parseSince("2024-02-29")).getDate(), 29);
});

test("a 25-hour fall-back day stays within the upload limit", () => {
  const records = Array.from({ length: 300 }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 10, 1, 7, i * 5)).toISOString(),
  }));
  assert.equal(computeHoursActive(records), 24);
});

test("an empty sync never uploads counted history again on an account with data", () => {
  const counted = record("first", "00", 10);
  const checkpoint = latestWatermark([counted]);
  const afterProbe = (local, coverage) =>
    recordsAfterProbe([counted], local, coverage).map((row) => row.messageId);
  // A new machine id (the hostname changed): the server has no window for it.
  assert.deepEqual(afterProbe(checkpoint, { hasData: true, machineWindowEnd: null }), []);
  // An older window, left by an earlier upload under another hostname.
  assert.deepEqual(
    afterProbe(checkpoint, { hasData: true, machineWindowEnd: "2026-11-30T09:00:00.000Z" }), []);
  // An emptied account still gets its history back.
  assert.deepEqual(afterProbe(checkpoint, { hasData: false, machineWindowEnd: null }), ["first"]);
  // A second computer's first sync still uploads its own history.
  assert.deepEqual(afterProbe(undefined, { hasData: true, machineWindowEnd: null }), ["first"]);
});

test("the machine id is stored once and survives a hostname change", async () => {
  const saved = process.env.CLAUDEUSAGE_CONFIG_DIR;
  const root = await mkdtemp(join(tmpdir(), "claudeusage-machine-"));
  process.env.CLAUDEUSAGE_CONFIG_DIR = root;
  try {
    const file = join(root, ".claudeusage", "machine-id");
    const first = getMachineId();
    assert.match(first, /^[a-f0-9]{64}$/);
    assert.equal((await readFile(file, "utf8")).trim(), first);
    // The id an earlier hostname produced stays in use.
    const pinned = pinMachineId("ab".repeat(32));
    assert.equal(getMachineId(), pinned);
    assert.equal((await readFile(file, "utf8")).trim(), pinned);
  } finally {
    if (saved === undefined) delete process.env.CLAUDEUSAGE_CONFIG_DIR;
    else process.env.CLAUDEUSAGE_CONFIG_DIR = saved;
    await rm(root, { recursive: true, force: true });
  }
});
