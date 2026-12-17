import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runEngine } from "../engine.js";
import { resolvePaths } from "../paths.js";

test("malformed engine output names the tool and JSON error", async (t) => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "vibe-json-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const paths = resolvePaths({ repoRoot, home: repoRoot, userHome: repoRoot });
  mkdirSync(paths.engineDir);
  writeFileSync(path.join(paths.engineDir, "__init__.py"), "");
  writeFileSync(path.join(paths.engineDir, "measure.py"), 'print(\'{"gain":-Infinity}\')');
  await assert.rejects(runEngine(paths, "measure", []), /engine.measure returned invalid JSON/);
});
