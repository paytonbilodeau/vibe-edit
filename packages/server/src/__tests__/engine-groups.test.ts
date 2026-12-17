import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { stopEngineGroups, trackWorkerGroup } from "../runners.js";

const posix = { skip: process.platform === "win32" };

function group(script: string): ChildProcess {
  return spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
}

test("shutdown stops engine groups started outside a job, forcing one that ignores the request", posix, async () => {
  const polite = group("exec /bin/sleep 30");
  const stubborn = group("trap '' TERM; exec /bin/sleep 30");
  await new Promise((r) => setTimeout(r, 200));
  const untrack = [trackWorkerGroup(polite.pid!), trackWorkerGroup(stubborn.pid!)];
  const politeExit = once(polite, "exit");
  const stubbornExit = once(stubborn, "exit");
  const started = Date.now();
  try {
    await stopEngineGroups(400);
    const [, politeSignal] = await politeExit;
    const [, stubbornSignal] = await stubbornExit;
    assert.equal(politeSignal, "SIGTERM", "a group that stops when asked is not forced");
    assert.equal(stubbornSignal, "SIGKILL");
    assert.ok(Date.now() - started >= 400, "the group was forced before its grace ran out");
  } finally {
    untrack.forEach((u) => u());
    for (const c of [polite, stubborn]) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  }
});
