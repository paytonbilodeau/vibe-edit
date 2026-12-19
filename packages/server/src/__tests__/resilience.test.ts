import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";

function fixture(t: TestContext, mockEngine = false) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-resilience-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const paths = resolvePaths({ home, userHome: home, ...(mockEngine ? { repoRoot: home } : {}) });
  const ctx = createContext(paths);
  const app = createApp(ctx);
  const sourceVideoPath = path.join(home, "clip.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1",
    "-f", "lavfi", "-i", "sine=d=1", "-c:v", "libx264", "-c:a", "aac", sourceVideoPath]);
  return { ...ctx, home, app, sourceVideoPath, create: () => ctx.store.create({ name: "Clip", sourceVideoPath }) };
}

test("abandoning QA stops its engine while it is still decoding", async (t) => {
  const { home, paths, app, create } = fixture(t, true);
  const p = await create();
  mkdirSync(paths.engineDir);
  writeFileSync(path.join(paths.engineDir, "__init__.py"), "");
  writeFileSync(path.join(paths.engineDir, "qa_checks.py"), 'import time\nopen("started","w").close()\ntime.sleep(10)\nprint(\'{"notes":[]}\')');
  const ctrl = new AbortController();
  const request = app.request(`/api/projects/${p.id}/qa`, { method: "POST", signal: ctrl.signal });
  for (let i = 0; i < 200 && !existsSync(path.join(home, "started")); i++) await delay(25);
  ctrl.abort();
  assert.ok(existsSync(path.join(home, "started")));
  assert.match(await (await request).text(), /cancelled/);
});
