import { spawn } from "node:child_process";
import type { Paths } from "./paths.js";
import { trackWorkerGroup } from "./runners.js";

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
 * Run `python3 -m engine.<module> ...args` from the repo root.
 * stderr lines stream to onLine (PROGRESS lines are parsed); stdout's last line is the JSON result.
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
    const detached = process.platform !== "win32";
    const child = spawn(paths.python, ["-m", `engine.${module}`, ...args], {
      cwd: paths.repoRoot,
      env: { ...process.env, PYTHONPATH: paths.repoRoot, PYTHONUNBUFFERED: "1", ...env },
      detached,
    });
    // On POSIX the engine leads its own process group; on Windows taskkill /T ends its tree from its pid.
    const untrack = child.pid ? trackWorkerGroup(child.pid) : () => undefined;
    let stdout = "";
    let errTail: string[] = [];
    let buf = "";
    let cancelled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const signalTree = (sig: NodeJS.Signals) => {
      const tree = child.pid ? treeKillCommand(child.pid, sig === "SIGKILL") : null;
      if (tree) {
        spawn(tree[0], tree[1], { stdio: "ignore", windowsHide: true }).on("error", () => {
          try {
            child.kill(sig);
          } catch {
            // Already exited.
          }
        });
        return;
      }
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, sig);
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
    const onAbort = () => {
      cancelled = true;
      signalTree("SIGTERM");
      killTimer = setTimeout(() => signalTree("SIGKILL"), KILL_GRACE_MS[module] ?? DEFAULT_KILL_GRACE_MS);
      killTimer.unref();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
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
    child.on("close", (code) => {
      untrack();
      signal?.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      if (cancelled) {
        reject(new Error(`engine.${module} cancelled`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`engine.${module} exited ${code}: ${errTail.slice(-8).join("\n")}`));
        return;
      }
      const last = stdout.trim().split(/\r?\n/).pop() ?? "";
      try {
        resolve(JSON.parse(last) as T);
      } catch {
        reject(new Error(`engine.${module} returned ${last ? "invalid JSON" : "no JSON result"}. Check the engine output and retry.`));
      }
    });
  });
}
