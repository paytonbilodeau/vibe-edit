import { spawn } from "node:child_process";
import type { Paths } from "./paths.js";

export interface EngineProgress {
  pct: number;
  label: string;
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
    let stdout = "";
    let errTail: string[] = [];
    let buf = "";
    let cancelled = false;
    const signalTree = (sig: NodeJS.Signals) => {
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
      setTimeout(() => signalTree("SIGKILL"), 2000).unref();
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
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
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
