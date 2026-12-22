import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { runAgent } from "../runners.js";
import { startServer } from "../server.js";
import { killAll, waitForExit } from "./procs.js";

// The dummy agent is a shell script, so these checks run where sh and process groups exist.
const posix = { skip: process.platform === "win32" };
const root = mkdtempSync(path.join(os.tmpdir(), "vibe-host-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const bin = path.join(root, "bin");
mkdirSync(bin);
writeFileSync(path.join(root, ".claude.json"), "{}");
// Start a worker that outlives the shell unless its whole group is stopped, then report both pids.
writeFileSync(path.join(bin, "claude"), `#!/bin/sh
/bin/sleep 60 </dev/null >/dev/null 2>&1 &
echo "\${VIBE_EDIT_EXIT_ON_STDIN_CLOSE:-unset} \${VIBE_EDIT_WORKERS_FILE:-unset}" > "$VIBE_TEST_PIDS.env"
echo "$$ $!" > "$VIBE_TEST_PIDS.tmp" && mv "$VIBE_TEST_PIDS.tmp" "$VIBE_TEST_PIDS"
if [ "$VIBE_TEST_MODE" = quick ]; then echo '{"type":"result","result":"done"}'; exit 0; fi
wait
`, { mode: 0o755 });
// A stand-in engine interpreter: the even-levels engine starts a helper, reports both pids and waits.
const python = path.join(bin, "fake-python");
writeFileSync(python, `#!/bin/sh
if [ "$2" != engine.levels ]; then exit 1; fi
/bin/sleep 60 </dev/null >/dev/null 2>&1 &
echo "$$ $!" > "$VIBE_TEST_PIDS.tmp" && mv "$VIBE_TEST_PIDS.tmp" "$VIBE_TEST_PIDS"
wait
`, { mode: 0o755 });
const envPath = `${bin}${path.delimiter}/bin${path.delimiter}/usr/bin`;

async function readPids(file: string, ms = 10_000): Promise<number[]> {
  const deadline = Date.now() + ms;
  while (!existsSync(file) && Date.now() < deadline) await delay(20);
  assert.ok(existsSync(file), "the dummy agent never started");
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

test("a pass that finishes leaves no worker running", posix, async () => {
  const home = mkdtempSync(path.join(root, "quick-"));
  const pidFile = path.join(home, "pids");
  process.env.VIBE_TEST_PIDS = pidFile;
  process.env.VIBE_TEST_MODE = "quick";
  let pids: number[] = [];
  try {
    const text = await runAgent("claude", "trim", resolvePaths({ home, userHome: root }), { cwd: home, envPath });
    assert.equal(text, "done");
    pids = await readPids(pidFile);
    assert.deepEqual(await waitForExit(pids, 3000), [], "the background worker outlived its pass");
  } finally {
    delete process.env.VIBE_TEST_PIDS;
    delete process.env.VIBE_TEST_MODE;
    stopGroups(pids);
  }
});

test("closing the server ends passes that outlived their job and clears the worker list", posix, async () => {
  const home = mkdtempSync(path.join(root, "close-"));
  const pidFile = path.join(home, "pids");
  const workersFile = path.join(home, "workers.json");
  process.env.VIBE_TEST_PIDS = pidFile;
  process.env.VIBE_EDIT_WORKERS_FILE = workersFile;
  const paths = resolvePaths({ home, userHome: root });
  const server = await startServer({ port: 0, paths, announce: false });
  let pids: number[] = [];
  try {
    // No job and no cancel signal: only the server knows this pass is running.
    const pass = runAgent("claude", "trim", paths, { cwd: home, envPath }).then(() => "finished", (e: Error) => e.message);
    pids = await readPids(pidFile);
    const listed = JSON.parse(readFileSync(workersFile, "utf8")) as { pid: number; groups: number[] };
    assert.equal(listed.pid, process.pid);
    assert.deepEqual(listed.groups, [pids[0]]);
    await server.close();
    assert.match(await pass, /closed/);
    assert.deepEqual(await waitForExit(pids, 3000), [], "a worker survived server shutdown");
    assert.deepEqual((JSON.parse(readFileSync(workersFile, "utf8")) as { groups: number[] }).groups, []);
  } finally {
    delete process.env.VIBE_TEST_PIDS;
    delete process.env.VIBE_EDIT_WORKERS_FILE;
    await server.close();
    stopGroups(pids);
  }
});

/** A project with one cut version and a note, in a fresh library under `root`. */
async function projectIn(prefix: string) {
  const home = mkdtempSync(path.join(root, prefix));
  const paths = resolvePaths({ home, userHome: root });
  const store = createContext(paths, 0).store;
  const filePath = path.join(paths.repoRoot, "assets/field-notes.mp4");
  const { id } = await store.create({ name: "Speech", sourceVideoPath: filePath });
  await store.addVersion(id, { filePath, stage: "first_cut", title: "Cut", cut: {
    words: [], cutRanges: [{ id: "a", srcStart: 0, srcEnd: 1, duration: 1, recStart: 0, kept: true }],
  } });
  const note = await store.addNote(id, { versionId: "v1", tab: "review", timestampSec: 0.4, category: "cut", text: "Tighten", marks: [] });
  return { home, paths, id, noteId: note.id, pidFile: path.join(home, "pids"), workersFile: path.join(home, "workers.json") };
}

/** Stand in for the desktop shell: start the server with a pipe on its stdin, as the app does. */
async function hostedServer(lib: Awaited<ReturnType<typeof projectIn>>, env: NodeJS.ProcessEnv = {}) {
  const cli = path.join(lib.paths.repoRoot, "packages/server/dist/cli.js");
  const host = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const server = spawn(process.execPath, [${JSON.stringify(cli)}, "serve", "--port", "0", "--no-open"], { stdio: ["pipe", "ignore", "inherit"] });
    process.stdout.write(server.pid + "\\n");
    setInterval(() => {}, 60_000);
  `], {
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env, PATH: envPath, VIBE_EDIT_HOME: lib.home, VIBE_EDIT_USER_HOME: root,
      VIBE_EDIT_EXIT_ON_STDIN_CLOSE: "1", VIBE_EDIT_WORKERS_FILE: lib.workersFile, VIBE_TEST_PIDS: lib.pidFile, ...env,
    },
  });
  const started = new Promise<number>((resolve, reject) => {
    host.stdout!.once("data", (d: Buffer) => resolve(Number(d.toString().trim())));
    host.once("exit", () => reject(new Error("host exited early")));
  });
  return { host, started };
}

async function serverPort(home: string): Promise<number> {
  const infoFile = path.join(home, "server.json");
  for (let i = 0; i < 500 && !existsSync(infoFile); i++) await delay(20);
  return (JSON.parse(readFileSync(infoFile, "utf8")) as { port: number }).port;
}

function listedGroups(workersFile: string): number[] {
  return (JSON.parse(readFileSync(workersFile, "utf8")) as { groups: number[] }).groups;
}

// A spawned worker can write its PID before the parent publishes the group list.
async function expectRegistered(file: string, pid: number) {
  const deadline = Date.now() + 2000;
  while (!listedGroups(file).length && Date.now() < deadline) await delay(10);
  assert.deepEqual(listedGroups(file), [pid]);
}

test("when the host exits during a pass, the server shuts down and every descendant exits", posix, async () => {
  const lib = await projectIn("host-");
  const { id, pidFile, workersFile } = lib;
  const { host, started } = await hostedServer(lib);
  let serverPid = 0;
  let pids: number[] = [];
  try {
    serverPid = await started;
    const port = await serverPort(lib.home);
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/${id}/apply-cut-feedback`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ noteIds: [lib.noteId], agent: "claude" }),
    });
    assert.equal(res.status, 202);
    pids = await readPids(pidFile);
    // The server lists the worker for the app, and its children do not inherit the app's settings.
    await expectRegistered(workersFile, pids[0]);
    assert.equal(readFileSync(`${pidFile}.env`, "utf8").trim(), "unset unset");

    host.kill("SIGKILL");
    const alive = await waitForExit([serverPid, ...pids], 15_000);
    assert.deepEqual(alive, [], `still running after the host exited: ${alive.join(", ")}`);
    assert.deepEqual(listedGroups(workersFile), []);
  } finally {
    host.kill("SIGKILL");
    stopGroups(pids);
    killAll(serverPid ? [serverPid] : []);
  }
});

test("when a hung server is ended during an engine job, the groups it listed leave no descendant alive", posix, async () => {
  const lib = await projectIn("hung-");
  const { host, started } = await hostedServer(lib, { VIBE_EDIT_PYTHON: python });
  let serverPid = 0;
  let pids: number[] = [];
  try {
    serverPid = await started;
    const port = await serverPort(lib.home);
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/${lib.id}/audio/even-levels`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(res.status, 202);
    pids = await readPids(lib.pidFile);
    // The engine leads its own process group, so the server lists it for the app.
    await expectRegistered(lib.workersFile, pids[0]);

    // The server stops responding, then the host quits and closes its stdin. The server cannot react.
    process.kill(serverPid, "SIGSTOP");
    host.kill("SIGKILL");
    await delay(300);
    assert.deepEqual(await waitForExit(pids, 200), pids, "the engine stopped before the host ended it");
    // What the desktop app does after its grace period: end the server, then every group it listed.
    process.kill(serverPid, "SIGKILL");
    for (const group of listedGroups(lib.workersFile).filter((g) => g > 1)) {
      try {
        process.kill(-group, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    const alive = await waitForExit([serverPid, ...pids], 5000);
    assert.deepEqual(alive, [], `still running after the app ended the hung server: ${alive.join(", ")}`);
  } finally {
    host.kill("SIGKILL");
    stopGroups(pids);
    killAll(serverPid ? [serverPid] : []);
  }
});
