import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-study-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const paths = resolvePaths({ home: path.join(root, "library"), userHome: root, repoRoot: root });
  const app = createApp(createContext(paths, 0));
  const post = (args: unknown, signal?: AbortSignal) => app.request("/api/reference/study", {
    method: "POST", body: JSON.stringify(args), headers: { "Content-Type": "application/json" }, signal,
  });
  const referencePath = path.join(root, "private clip.mp4");
  writeFileSync(referencePath, "placeholder");
  return { post, referencePath, paths, root };
}

test("study refuses unsafe sources, bad ranges and write options before running an engine", async t => {
  const { post, referencePath, root } = fixture(t);
  const folder = path.join(root, "directory.mov");
  mkdirSync(folder);
  for (const file of ["https://example.invalid/movie.mp4", "file:" + referencePath, "movie.mp4",
    "//host/share/file.mp4", "\\\\host\\share\\file.mp4", referencePath + ":file.mp4", referencePath + ".m3u8",
    referencePath + "\0.mp4", root + "/missing/../private clip.mp4", folder]) {
    const res = await post({ referencePath: file });
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /engine\.|private clip/);
  }
  for (const extra of [{ startSec: -1 }, { startSec: 2, endSec: 1 }, { includeImage: "true" }, { out: "x" }]) {
    const res = await post({ referencePath, ...extra });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /invalid request/);
  }
  assert.equal((await post({ referencePath: "x".repeat(33000) })).status, 413);
});

test("disconnect cancels a running study and releases the one-study limit", async t => {
  const { post, referencePath, paths, root } = fixture(t);
  mkdirSync(paths.engineDir);
  writeFileSync(path.join(paths.engineDir, "__init__.py"), "");
  writeFileSync(path.join(paths.engineDir, "reference_study.py"), `
from pathlib import Path
import json, sys, time
if "--include-image" in sys.argv:
    Path("started").touch()
    time.sleep(30)
print(json.dumps({"args":sys.argv[2:]}))
`);
  const cancel = new AbortController();
  const running = post({ referencePath, includeImage: true }, cancel.signal);
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(path.join(root, "started")) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(path.join(root, "started")));
    assert.equal((await post({ referencePath })).status, 429);
  } finally {
    cancel.abort();
  }
  assert.match(await (await running).text(), /cancelled/);
  const next = await post({ referencePath, startSec: 1.25, endSec: 4 });
  assert.equal(next.status, 200);
  assert.deepEqual(await next.json(), { args: ["--start", "1.25", "--end", "4"] });
  assert.equal(existsSync(paths.projectsDir), false);
});
