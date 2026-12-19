import assert from "node:assert/strict";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { cleanStaleWork } from "../workflows.js";

test("startup cleanup requires an abandoned version job and preserves live, recent and legacy work", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-clean-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const ctx = createContext(resolvePaths({ home }));
  const make = async (kind: string, pid?: number, age = true) => {
    const dir = path.join(ctx.store.dir("test"), "work", kind + "-2000-01-01T00-00-00-000Z-abc123");
    await fs.mkdir(dir, { recursive: true });
    const marker = path.join(dir, ".version-work.json");
    if (pid) {
      await fs.writeFile(marker, JSON.stringify({ pid, host: os.hostname() }));
      if (age) await fs.utimes(marker, 1, 1);
    }
    if (age) await fs.utimes(dir, 1, 1);
    return dir;
  };
  const dead = 2_147_483_647;
  const stale = await make("lock", dead);
  const keep = [await make("first-cut", process.pid), await make("recut", dead, false),
                await make("sample"), await make("frame", dead)];
  await cleanStaleWork(ctx);
  assert.equal(existsSync(stale), false);
  for (const dir of keep) assert.ok(existsSync(dir));
});
