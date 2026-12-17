import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolvePaths } from "../paths.js";

test("frame CLI rejects aliases before starting the decoder", (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-frame-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = path.join(home, "source.mp4");
  const alias = path.join(home, "alias.jpg");
  writeFileSync(input, "");
  linkSync(input, alias);
  const result = spawnSync(process.execPath, [resolvePaths().cliPath, "frame", input, "--at", "0", "--out", alias], {
    env: { ...process.env, HOME: home, VIBE_EDIT_HOME: home, VIBE_EDIT_PYTHON: path.join(home, "unused") }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /different/);
});
