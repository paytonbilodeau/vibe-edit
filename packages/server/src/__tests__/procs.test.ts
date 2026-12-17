import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { exited, waitForExit } from "./procs.js";

const posix = { skip: process.platform === "win32" };

/** Run `fn` with PATH pointing only at `dir`, so the helper finds the ps placed there (or none). */
function withPath<T>(dir: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = dir;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("a running process is not reported as exited when ps cannot run", posix, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-ps-"));
  try {
    // No ps on PATH at all.
    assert.equal(withPath(dir, () => exited(process.pid)), false, "a missing ps made this process look exited");
    // A ps that a sandbox denies: it prints an error and exits nonzero.
    writeFileSync(path.join(dir, "ps"), "#!/bin/sh\necho 'ps: Operation not permitted' >&2\nexit 1\n", { mode: 0o755 });
    assert.equal(withPath(dir, () => exited(process.pid)), false, "a denied ps made this process look exited");
    // A ps that runs but prints nothing: signal 0 still reaches the process, so it is running.
    writeFileSync(path.join(dir, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.equal(withPath(dir, () => exited(process.pid)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a process that is gone is reported as exited, with or without ps", posix, async () => {
  const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  const pid = child.pid!;
  assert.equal(exited(pid), false);
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.kill("SIGKILL");
  await closed;
  assert.deepEqual(await waitForExit([pid], 2000), []);
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-ps-"));
  try {
    assert.equal(withPath(dir, () => exited(pid)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
