import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { streamAllRecords } from "../dist/parse/jsonl.js";

test("path-shaped model names are redacted without losing usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "claudeusage-parser-"));
  try {
    await mkdir(join(root, "project"));
    await writeFile(join(root, "project", "session.jsonl"), JSON.stringify({
      timestamp: "2026-09-27T00:00:00Z", sessionId: "session",
      message: { id: "message", model: "C:\\Users\\private\\models\\local.gguf",
        usage: { input_tokens: 120, output_tokens: 32, cache_read_input_tokens: 900, cache_creation_input_tokens: 80 } },
    }) + "\n");
    const records = [];
    for await (const record of streamAllRecords(root)) records.push(record);
    assert.equal(records.length, 1);
    assert.equal(records[0].model, "local-model");
    assert.equal(records[0].inputTokens, 120);
    assert.equal(records[0].outputTokens, 32);
    assert.equal(records[0].cacheReadTokens, 900);
    assert.equal(records[0].cacheCreateTokens, 80);
    assert.equal(JSON.stringify(records).includes("private"), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
