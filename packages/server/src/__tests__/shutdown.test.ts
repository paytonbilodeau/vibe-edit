import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContext } from "../app.js";
import { runEngine } from "../engine.js";
import { resolvePaths } from "../paths.js";
import { listWorkersIn } from "../runners.js";
import { startServer } from "../server.js";
import { exited, killAll, waitForExit } from "./procs.js";

const posix = { skip: process.platform === "win32" };
const root = mkdtempSync(path.join(os.tmpdir(), "vibe-shutdown-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const bin = path.join(root, "bin");
mkdirSync(bin);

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

// A stand-in engine that exits as soon as it is asked to stop. Before that it starts a helper in its own
// process group that ignores the polite stop and does not share its output pipes, waits until the helper
// ignores that stop (on a busy machine the stop could otherwise reach it first), then reports both pids.
const quitter = path.join(bin, "quitting-engine");
writeFileSync(quitter, `#!/bin/sh
/bin/sh -c 'trap "" TERM; : > "$VIBE_TEST_PIDS.ready"; exec /bin/sleep 60' </dev/null >/dev/null 2>&1 &
while [ ! -e "$VIBE_TEST_PIDS.ready" ]; do sleep 0.01; done
echo "$$ $!" > "$VIBE_TEST_PIDS.tmp" && mv "$VIBE_TEST_PIDS.tmp" "$VIBE_TEST_PIDS"
trap 'exit 0' TERM
wait
`, { mode: 0o755 });

test("a cancelled engine that exits first keeps its group listed until the helper it left is stopped", posix, async () => {
  const home = mkdtempSync(path.join(root, "engine-"));
  const pidFile = path.join(home, "pids");
  const workersFile = path.join(home, "workers.json");
  const listed = () => (JSON.parse(readFileSync(workersFile, "utf8")) as { groups: number[] }).groups;
  process.env.VIBE_TEST_PIDS = pidFile;
  listWorkersIn(workersFile, "launch-1");
  const paths = { ...resolvePaths({ home, userHome: root }), python: quitter };
  const ctrl = new AbortController();
  let pids: number[] = [];
  try {
    const run = runEngine(paths, "levels", ["even"], undefined, {}, ctrl.signal).then(() => "finished", (e: Error) => e.message);
    pids = await readPids(pidFile);
    const [leader, helper] = pids;
    ctrl.abort();
    // The engine itself exits right away.
    assert.deepEqual(await waitForExit([leader], 3000), [], "the stand-in engine did not exit on the polite stop");
    await delay(150);
    assert.equal(exited(helper), false, "the helper should still be running before the forced stop");
    assert.deepEqual(listed(), [leader], "the engine's group left the worker list while a member was still running");
    const result = await run;
    assert.match(result, /cancelled/);
    // The cancel reports only once everything the engine started has stopped.
    assert.equal(exited(helper), true, "the cancel was reported while the helper was still running");
    assert.deepEqual(listed(), []);
  } finally {
    delete process.env.VIBE_TEST_PIDS;
    listWorkersIn(undefined);
    stopGroups(pids);
  }
});

test("the worker list names the server and the launch it belongs to", posix, async () => {
  const home = mkdtempSync(path.join(root, "token-"));
  const workersFile = path.join(home, "workers.json");
  process.env.VIBE_EDIT_WORKERS_FILE = workersFile;
  process.env.VIBE_EDIT_WORKERS_TOKEN = "launch-2";
  const server = await startServer({ port: 0, paths: resolvePaths({ home, userHome: root }), announce: false });
  try {
    assert.deepEqual(JSON.parse(readFileSync(workersFile, "utf8")), { pid: process.pid, token: "launch-2", groups: [] });
    // The setting is for this server only; anything it starts does not inherit it.
    assert.equal(process.env.VIBE_EDIT_WORKERS_TOKEN, undefined);
  } finally {
    delete process.env.VIBE_EDIT_WORKERS_FILE;
    delete process.env.VIBE_EDIT_WORKERS_TOKEN;
    await server.close();
  }
});

/** Send one HTTP request in two parts on a raw connection and return the status line and body. */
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
    socket,
  };
}

test("shutdown refuses jobs that start after it took its list, and stops listening first", posix, async () => {
  const home = mkdtempSync(path.join(root, "admit-"));
  const failing = path.join(bin, "failing-engine");
  writeFileSync(failing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const paths = { ...resolvePaths({ home, userHome: root }), python: failing };
  const store = createContext(paths, 0).store;
  const filePath = path.join(paths.repoRoot, "assets/field-notes.mp4");
  const { id } = await store.create({ name: "Speech", sourceVideoPath: filePath });
  const server = await startServer({ port: 0, paths, announce: false });
  try {
    // One job takes its time to stop, like an engine finishing its own cleanup.
    let released = false;
    const held = server.ctx.jobs.start(id, "audio_op", (j) => new Promise<void>((resolve) => {
      j.signal.addEventListener("abort", () => setTimeout(() => {
        released = true;
        resolve();
      }, 800), { once: true });
    }));
    await delay(50);
    // A second client is partway through sending a job request when shutdown begins.
    const payload = "{}";
    const late = await splitRequest(server.port, `POST /api/projects/${id}/audio/even-levels HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n`
      + `Content-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n${payload}`);
    await delay(100);
    const closing = server.close();
    await delay(150);
    assert.equal(released, false, "the held job should still be stopping");
    const answer = await late.finish();
    assert.match(answer.status, / 503 /, `a job started during shutdown was accepted: ${answer.status} ${answer.body}`);
    assert.match(answer.body, /closing/i);
    // A new connection is not accepted at all.
    await assert.rejects(fetch(`http://127.0.0.1:${server.port}/api/health`));
    await closing;
    assert.equal(released, true);
    const jobs = server.ctx.jobs.list();
    assert.deepEqual(jobs.map((j) => j.id), [held.id], "a job started after shutdown took its list");
    assert.equal(jobs[0].status, "cancelled");
    assert.throws(() => server.ctx.jobs.start(id, "audio_op", async () => undefined), /closing/i);
  } finally {
    await server.close();
  }
});
