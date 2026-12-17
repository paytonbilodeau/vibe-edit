import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderCache } from "../wf-plan.js";

test("cache pruning skips live and recent renders and keeps four older input sets", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-cache-"));
  try {
    const keys = Array.from({ length: 7 }, (_, i) => String(i).padStart(16, "0"));
    keys.forEach((key, i) => {
      mkdirSync(path.join(root, key));
      writeFileSync(path.join(root, key, "frame.png"), "x");
      if (i < 2) writeFileSync(path.join(root, key, "in-use-a"), JSON.stringify({ pid: 2147483647, startedAt: 1 }));
      if (i === 0) writeFileSync(path.join(root, key, "in-use-b"), JSON.stringify({ pid: process.pid, startedAt: 2 }));
      const at = new Date(Date.now() - (i === 6 ? 30 : 120 - i) * 60_000);
      utimesSync(path.join(root, key), at, at);
    });
    mkdirSync(path.join(root, "notes"));
    writeFileSync(path.join(root, "loudness.json"), "{}");

    const dir = await renderCache(root, "00000000000000ff");
    assert.equal(dir, path.join(root, "00000000000000ff"));
    const kept = [keys[0], ...keys.slice(2), "00000000000000ff", "loudness.json", "notes"];
    assert.deepEqual(readdirSync(root).sort(), kept);

    await renderCache(root, keys[3]);
    assert.deepEqual(readdirSync(root).sort(), kept, "reusing a kept cache removes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
