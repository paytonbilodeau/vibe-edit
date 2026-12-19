import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { CLOSING_MESSAGE } from "./jobs.js";
import type { Paths } from "./paths.js";
import { enginesAdmitted, taskkillTree, trackWorkerGroup } from "./runners.js";

export interface EngineProgress {
  pct: number;
  label: string;
}

/**
 * How long a cancelled engine gets to clean up before it is killed. The setup engine stops every installer it
 * started (each in its own process group) before it exits, so it gets longer than its own escalation.
 */
export const KILL_GRACE_MS: Record<string, number> = { setup_tools: 6000 };
const DEFAULT_KILL_GRACE_MS = 2000;

/** Windows has no process groups: taskkill /T ends the engine and every process it started. */
export function treeKillCommand(pid: number, force: boolean, platform: NodeJS.Platform = process.platform): [string, string[]] | null {
  return platform === "win32" ? ["taskkill", ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])]] : null;
}

/**
 * True while any process in POSIX process group `pgid` is still running. After its leader has exited,
 * the group id stays reserved only while a member is left, so check this right before signalling it.
 */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A line an engine prints on stderr when it starts or ends a process in a separate process group (an installer
 * in its own session): `WORKER <token> {"worker": <group id>, "state": "start" | "end"}`. The token is a new random
 * one for each run, given to the engine in VIBE_EDIT_CONTROL_TOKEN, which the engine keeps from the installers it
 * runs. Any other line, such as installer output that looks like a report, is ordinary log output.
 */
const WORKER_LINE = /^WORKER (\S+) (\{.*\})$/;
const CONTROL_TOKEN_ENV = "VIBE_EDIT_CONTROL_TOKEN";

/**
 * Node writes UTF-8 files and reads UTF-8 output. Without these, Python before 3.15 uses the locale
 * codec for files and pipes: on Windows an accented caption turns to mojibake and a curly quote
 * can fail to decode.
 */
export const UTF8_ENV = { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } as const;

/** How often an exited engine's groups are checked for survivors, and how long they may take to empty after the forced stop. */
const SURVIVOR_POLL_MS = 50;
const SURVIVOR_LIMIT_MS = 2000;

/**
 * Run `python3 -m engine.<module> ...args` from the repo root.
 * stderr lines stream to onLine (PROGRESS lines are parsed, WORKER lines list the groups the engine started);
 * stdout's last line is the JSON result.
 */
export function runEngine<T = unknown>(
  paths: Paths,
  module: string,
  args: string[],
  onLine?: (line: string, progress?: EngineProgress) => void,
  env: NodeJS.ProcessEnv = {},
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`engine.${module} cancelled`));
      return;
    }
    if (!enginesAdmitted()) {
      reject(new Error(CLOSING_MESSAGE));
      return;
    }
    const detached = process.platform !== "win32";
    const token = randomBytes(16).toString("hex");
    // Engines keep reusable analysis and the measured encoder choice in the library folder.
    env = { VIBE_EDIT_HOME: paths.home, ...env };
    const child = spawn(paths.python, ["-m", `engine.${module}`, ...args], {
      cwd: paths.repoRoot,
      env: { ...process.env, PYTHONPATH: paths.repoRoot, PYTHONUNBUFFERED: "1", ...UTF8_ENV, ...env, [CONTROL_TOKEN_ENV]: token },
      detached,
    });
    // On POSIX the engine leads its own process group; on Windows taskkill /T ends its tree from its pid.
    const untrack = child.pid ? trackWorkerGroup(child.pid) : () => undefined;
    // Groups the engine reported starting outside its own (installers in their own session), each listed with
    // the worker groups until the engine reports it ended or, after the engine exits, until it is empty.
    const installers = new Map<number, () => void>();
    let stdout = "";
    let errTail: string[] = [];
    let buf = "";
    let cancelled = false;
    let leaderExited = false;
    let killTimer: NodeJS.Timeout | undefined;
    const grace = KILL_GRACE_MS[module] ?? DEFAULT_KILL_GRACE_MS;
    let killAt = 0;
    const signalTree = (sig: NodeJS.Signals) => {
      const pid = child.pid;
      if (!pid) return;
      if (treeKillCommand(pid, sig === "SIGKILL")) {
        if (leaderExited) return;
        void taskkillTree(pid, sig === "SIGKILL").then((ok) => {
          if (!ok) child.kill(sig);
        });
        return;
      }
      if (detached) {
        // Once the leader is gone, signal the group only while a member is still running in it.
        if (leaderExited && !groupAlive(pid)) return;
        try {
          process.kill(-pid, sig);
          return;
        } catch {
          // Process group already exited; fall through to direct kill.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    };
    const signalInstallers = (sig: NodeJS.Signals) => {
      if (!detached) return;
      for (const pgid of installers.keys()) {
        if (!groupAlive(pgid)) continue;
        try {
          process.kill(-pgid, sig);
        } catch {
          // Already gone.
        }
      }
    };
    // Ask first (the engine stops its own installers when asked), then force everything still running. A cancel and
    // the engine's exit share one timer.
    const escalate = () => {
      if (killTimer) return;
      killAt = Date.now() + grace;
      killTimer = setTimeout(() => {
        signalTree("SIGKILL");
        signalInstallers("SIGKILL");
      }, grace);
      killTimer.unref();
    };
    const onAbort = () => {
      cancelled = true;
      signalTree("SIGTERM");
      escalate();
    };
    const noteWorker = (json: string) => {
      let evt: { worker?: unknown; state?: unknown };
      try {
        evt = JSON.parse(json) as typeof evt;
      } catch {
        return;
      }
      const pgid = evt.worker;
      if (typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 1 || pgid === child.pid) return;
      if (evt.state === "start" && !installers.has(pgid)) installers.set(pgid, trackWorkerGroup(pgid));
      if (evt.state === "end") {
        installers.get(pgid)?.();
        installers.delete(pgid);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // Decode as a stream, so a character split across two chunks is not replaced.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const worker = WORKER_LINE.exec(line);
        if (worker && worker[1] === token) {
          noteWorker(worker[2]);
          continue;
        }
        errTail = [...errTail.slice(-30), line];
        const m = /^PROGRESS (\d+) (.*)$/.exec(line);
        onLine?.(line, m ? { pct: Number(m[1]), label: m[2] } : undefined);
      }
    });
    child.on("error", (err) => {
      untrack();
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    // The result is reported once the engine's output is read (close) and the groups it left are cleaned up.
    let exitCode: number | null = null;
    let outputDone = false;
    let cleanupDone = false;
    const settle = () => {
      if (!outputDone || !cleanupDone) return;
      untrack();
      for (const done of installers.values()) done();
      installers.clear();
      if (killTimer) clearTimeout(killTimer);
      if (cancelled) {
        reject(new Error(`engine.${module} cancelled`));
        return;
      }
      if (exitCode !== 0) {
        reject(new Error(`engine.${module} exited ${exitCode}: ${errTail.slice(-8).join("\n")}`));
        return;
      }
      const last = stdout.trim().split(/\r?\n/).pop() ?? "";
      try {
        resolve(JSON.parse(last) as T);
      } catch {
        reject(new Error(`engine.${module} returned ${last ? "invalid JSON" : "no JSON result"}. Check the engine output and retry.`));
      }
    };
    // An engine can exit (cancelled, failed or finished) before a process it started: a helper in its group or an
    // installer it reported, which may still hold the engine's output open. From the engine's exit, those groups
    // are stopped (forced once the grace period ends) and stay listed until they are empty. Checks go on until the
    // output is read too, so an installer reported in the engine's last lines is stopped as well.
    let giveUp = 0;
    let poll: NodeJS.Timeout | undefined;
    const survivors = () => detached && Boolean(child.pid) && (groupAlive(child.pid!) || [...installers.keys()].some(groupAlive));
    const cleaned = () => {
      if (!survivors()) return outputDone;
      if (!giveUp) {
        if (!cancelled) {
          signalTree("SIGTERM");
          signalInstallers("SIGTERM");
        }
        escalate();
        giveUp = Math.max(killAt, Date.now()) + SURVIVOR_LIMIT_MS;
      }
      return Date.now() >= giveUp;
    };
    const sweep = () => {
      if (cleanupDone) return;
      if (!cleaned()) {
        poll ??= setInterval(sweep, SURVIVOR_POLL_MS);
        return;
      }
      clearInterval(poll);
      cleanupDone = true;
      settle();
    };
    child.once("exit", (code) => {
      leaderExited = true;
      exitCode = code;
      sweep();
    });
    child.on("close", (code) => {
      leaderExited = true;
      exitCode ??= code;
      signal?.removeEventListener("abort", onAbort);
      outputDone = true;
      if (cleanupDone) settle();
      else sweep();
    });
  });
}
