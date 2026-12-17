import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runEngine } from "../engine.js";
import { resolvePaths } from "../paths.js";
import { admitEngines, listWorkersIn, stopEngineGroups } from "../runners.js";
import { startServer } from "../server.js";
import { exited, killAll, waitForExit } from "./procs.js";

const posix = { skip: process.platform === "win32" };
const root = mkdtempSync(path.join(os.tmpdir(), "vibe-engine-life-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const bin = path.join(root, "bin");
mkdirSync(bin);

function script(name: string, body: string): string {
  const file = path.join(bin, name);
  writeFileSync(file, body, { mode: 0o755 });
  return file;
}

async function readPids(file: string, ms = 10_000): Promise<number[]> {
  const deadline = Date.now() + ms;
  while (!existsSync(file) && Date.now() < deadline) await delay(20);
  assert.ok(existsSync(file), "the stand-in engine never started");
  return readFileSync(file, "utf8").trim().split(" ").map(Number);
}

function stopGroups(pids: number[]) {
  for (const pid of pids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  killAll(pids);
}

function workerList(home: string) {
  const file = path.join(home, "workers.json");
  return { file, listed: () => (JSON.parse(readFileSync(file, "utf8")) as { groups: number[] }).groups };
}

// A stand-in engine that fails with exit 2 right after starting a helper in its own process group. The helper
// ignores a polite stop and does not share the engine's output pipes, so the engine's exit is seen at once.
const failing = script("failing-engine", `#!/bin/sh
/bin/sh -c 'trap "" TERM; : > "$VIBE_TEST_PIDS.ready"; exec /bin/sleep 60' </dev/null >/dev/null 2>&1 &
while [ ! -e "$VIBE_TEST_PIDS.ready" ]; do /bin/sleep 0.02; done
echo "$$ $!" > "$VIBE_TEST_PIDS.tmp" && mv "$VIBE_TEST_PIDS.tmp" "$VIBE_TEST_PIDS"
exit 2
`);

test("an engine that fails keeps its group listed until the helper it left has stopped", posix, async () => {
  const home = mkdtempSync(path.join(root, "failed-"));
  const pidFile = path.join(home, "pids");
  const { file, listed } = workerList(home);
  listWorkersIn(file, "launch-failed");
  const paths = { ...resolvePaths({ home, userHome: root }), python: failing };
  let pids: number[] = [];
  try {
    const run = runEngine(paths, "levels", ["even"], undefined, { VIBE_TEST_PIDS: pidFile }).then(() => "finished", (e: Error) => e.message);
    pids = await readPids(pidFile);
    const [leader, helper] = pids;
    assert.deepEqual(await waitForExit([leader], 3000), [], "the stand-in engine did not exit");
    await delay(150);
    assert.equal(exited(helper), false, "the helper should still be running");
    assert.deepEqual(listed(), [leader], "the failed engine's group left the worker list while its helper was still running");
    // A shutdown sweep at this moment still reaches the helper.
    await stopEngineGroups(300);
    assert.deepEqual(await waitForExit([helper], 3000), [], "the shutdown sweep left the helper running");
    assert.match(await run, /exited 2/);
    assert.deepEqual(listed(), []);
  } finally {
    listWorkersIn(undefined);
    stopGroups(pids);
  }
});

// The same failing engine, but its helper inherits the engine's stdout, so the output stays open after the engine
// exits.
const holding = script("holding-engine", `#!/bin/sh
/bin/sh -c 'trap "" TERM; : > "$VIBE_TEST_PIDS.ready"; exec /bin/sleep 60' </dev/null 2>/dev/null &
while [ ! -e "$VIBE_TEST_PIDS.ready" ]; do /bin/sleep 0.02; done
echo "$$ $!" > "$VIBE_TEST_PIDS.tmp" && mv "$VIBE_TEST_PIDS.tmp" "$VIBE_TEST_PIDS"
exit 2
`);

test("a helper that keeps the engine's output open is stopped from the engine's exit, and the result follows", posix, async () => {
  const home = mkdtempSync(path.join(root, "holding-"));
  const pidFile = path.join(home, "pids");
  const { file, listed } = workerList(home);
  listWorkersIn(file, "launch-holding");
  const paths = { ...resolvePaths({ home, userHome: root }), python: holding };
  const grace = 2000; // the default for an engine without its own grace period
  let pids: number[] = [];
  try {
    const run = runEngine(paths, "levels", ["even"], undefined, { VIBE_TEST_PIDS: pidFile }).then(() => "finished", (e: Error) => e.message);
    pids = await readPids(pidFile);
    const [leader, helper] = pids;
    assert.deepEqual(await waitForExit([leader], 3000), [], "the stand-in engine did not exit");
    // The helper ignores a polite stop, so it ends at the forced stop once the grace period is over.
    assert.deepEqual(await waitForExit([helper], grace + 1500), [], "the helper outlived the grace period");
    assert.match(await Promise.race([run, delay(2000).then(() => "still pending")]), /exited 2/);
    assert.deepEqual(listed(), []);
  } finally {
    listWorkersIn(undefined);
    stopGroups(pids);
  }
});

// A stand-in setup engine that starts an installer in its own session, reports its group the way the setup
// engine does, then keeps running until it is stopped.
const hungEngine = path.join(bin, "hung_engine.py");
writeFileSync(hungEngine, `import json, os, subprocess, sys, time
step = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True,
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print("WORKER " + os.environ["VIBE_EDIT_CONTROL_TOKEN"] + " " + json.dumps({"worker": step.pid, "state": "start"}),
      file=sys.stderr, flush=True)
pids = os.environ["VIBE_TEST_PIDS"]
with open(pids + ".tmp", "w") as f:
    f.write(f"{os.getpid()} {step.pid}")
os.replace(pids + ".tmp", pids)
time.sleep(60)
`);
const hung = script("hung-engine", `#!/bin/sh\nexec /usr/bin/env python3 "${hungEngine}"\n`);

test("an installer in its own session is listed while it runs and stopped when the engine hangs", posix, async () => {
  const home = mkdtempSync(path.join(root, "hung-"));
  const pidFile = path.join(home, "pids");
  const { file, listed } = workerList(home);
  listWorkersIn(file, "launch-hung");
  const paths = { ...resolvePaths({ home, userHome: root }), python: hung };
  const ctrl = new AbortController();
  let pids: number[] = [];
  try {
    const run = runEngine(paths, "levels", [], undefined, { VIBE_TEST_PIDS: pidFile }, ctrl.signal).then(() => "finished", (e: Error) => e.message);
    pids = await readPids(pidFile);
    const [engine, installer] = pids;
    const deadline = Date.now() + 3000;
    while (!listed().includes(installer) && Date.now() < deadline) await delay(20);
    assert.deepEqual(listed().sort(), [engine, installer].sort(), "the installer's group is not in the worker list");
    // The engine hangs, so its own handler that stops installers never runs.
    process.kill(engine, "SIGSTOP");
    ctrl.abort();
    assert.match(await run, /cancelled/);
    assert.equal(exited(engine), true);
    assert.equal(exited(installer), true, "the installer kept running after its engine was stopped");
    assert.deepEqual(listed(), []);
  } finally {
    listWorkersIn(undefined);
    stopGroups(pids);
  }
});

// A stand-in setup engine that runs one installer step through the real step runner, logging its output the way the
// setup engine does. The step prints lines shaped like a worker report for a process group it does not own: with no
// key, with a guessed key, and with whatever key it finds in its environment.
const echoEngine = path.join(bin, "echo_engine.py");
writeFileSync(echoEngine, `import json, os, subprocess, sys
from engine import setup_tools as st
from engine.common import log
other = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
step = """
import json, os, sys, time
fake = json.dumps({"worker": int(sys.argv[2]), "state": "start"})
key = os.environ.get("VIBE_EDIT_CONTROL_TOKEN", "missing")
for line in ("WORKER " + fake, "WORKER 0123456789abcdef0123456789abcdef " + fake, "WORKER " + key + " " + fake):
    print(line, flush=True)
with open(sys.argv[1] + ".tmp", "w") as f:
    f.write(f"{os.getppid()} {os.getpid()} {sys.argv[2]}")
os.replace(sys.argv[1] + ".tmp", sys.argv[1])
time.sleep(1)
"""
st.StepRunner(st.System(), log).run([sys.executable, "-c", step, os.environ["VIBE_TEST_PIDS"], str(other.pid)])
print(json.dumps({"ok": True}))
`);
const echoing = script("echo-engine", `#!/bin/sh\nexec /usr/bin/env python3 "${echoEngine}"\n`);

test("installer output shaped like a worker report is never listed or stopped, and the real report still is", posix, async () => {
  const home = mkdtempSync(path.join(root, "echo-"));
  const pidFile = path.join(home, "pids");
  const { file, listed } = workerList(home);
  listWorkersIn(file, "launch-echo");
  const paths = { ...resolvePaths({ home, userHome: root }), python: echoing };
  const lines: string[] = [];
  const seen = new Set<number>();
  let pids: number[] = [];
  try {
    let settled = false;
    const run = runEngine(paths, "setup_tools", [], (line) => lines.push(line), { VIBE_TEST_PIDS: pidFile })
      .finally(() => (settled = true));
    pids = await readPids(pidFile);
    const [, step, other] = pids;
    while (!settled) {
      for (const g of listed()) seen.add(g);
      await delay(20);
    }
    assert.deepEqual(await run, { ok: true });
    assert.ok(seen.has(step), "the step's own report was not listed");
    assert.equal(seen.has(other), false, "a line printed by the step listed a group the engine does not own");
    assert.equal(lines.filter((l) => l.startsWith("WORKER ")).length, 3, "the look-alike lines are not in the log");
    assert.ok(lines.some((l) => l.startsWith("WORKER missing ")), "the step could read the run's key");
    assert.equal(exited(other), false, "a group named only in step output was stopped");
    assert.deepEqual(listed(), []);
  } finally {
    listWorkersIn(undefined);
    stopGroups(pids);
  }
});

/** Send one HTTP request in two parts on a raw connection: headers now, the body when `finish` is called. */
async function splitRequest(port: number, request: string) {
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  let raw = "";
  socket.on("data", (d: Buffer) => (raw += d.toString()));
  const ended = once(socket, "close");
  const [head, payload] = request.split("\r\n\r\n");
  socket.write(`${head}\r\n\r\n`);
  return {
    async finish() {
      socket.write(payload);
      await ended;
      const [status] = raw.split("\r\n");
      return { status, body: raw.slice(raw.indexOf("\r\n\r\n") + 4) };
    },
  };
}

test("a request still arriving when shutdown begins cannot start an engine after the last sweep", posix, async () => {
  const home = mkdtempSync(path.join(root, "late-"));
  const marker = path.join(home, "started");
  const engine = script("late-engine", `#!/bin/sh\necho $$ > "${marker}"\nexec /bin/sleep 60\n`);
  const paths = { ...resolvePaths({ home, userHome: root }), python: engine };
  const server = await startServer({ port: 0, paths, announce: true });
  const info = path.join(home, "server.json");
  try {
    assert.ok(existsSync(info));
    // The headers of a dry-run install arrive before shutdown; its body arrives after the last sweep.
    const late = await splitRequest(server.port, `POST /api/setup/tools/ffmpeg/install HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n`
      + "Content-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
    await delay(100);
    const closing = server.close();
    const deadline = Date.now() + 5000;
    while (existsSync(info) && Date.now() < deadline) await delay(5);
    assert.equal(existsSync(info), false, "shutdown never finished its sweep");
    const answer = await late.finish();
    await closing;
    await delay(300);
    assert.equal(existsSync(marker), false, "an engine started after shutdown's last sweep");
    assert.match(answer.status, / 503 /, `${answer.status} ${answer.body}`);
    assert.match(answer.body, /closing/i);
  } finally {
    if (existsSync(marker)) stopGroups([Number(readFileSync(marker, "utf8").trim())]);
    await server.close();
    admitEngines(true);
  }
});
