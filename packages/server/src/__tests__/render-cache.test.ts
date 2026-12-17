import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderCache } from "../wf-plan.js";

test("render caches keep only the most recently used input sets", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-cache-"));
  try {
    const keys = ["0000000000000001", "0000000000000002", "0000000000000003", "0000000000000004", "0000000000000005"];
    keys.forEach((key, i) => {
      mkdirSync(path.join(root, key));
      writeFileSync(path.join(root, key, "frame.png"), "x");
      const at = new Date(Date.UTC(2026, 0, 1, 0, i));
      utimesSync(path.join(root, key), at, at);
    });
    mkdirSync(path.join(root, "notes"));
    writeFileSync(path.join(root, "loudness.json"), "{}");

    const dir = await renderCache(root, "00000000000000ff");
    assert.equal(dir, path.join(root, "00000000000000ff"));
    assert.deepEqual(readdirSync(root).sort(),
      ["0000000000000003", "0000000000000004", "0000000000000005", "00000000000000ff", "loudness.json", "notes"]);

    await renderCache(root, "0000000000000003");
    assert.deepEqual(readdirSync(root).sort(),
      ["0000000000000003", "0000000000000004", "0000000000000005", "00000000000000ff", "loudness.json", "notes"],
      "reusing a kept cache removes nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
