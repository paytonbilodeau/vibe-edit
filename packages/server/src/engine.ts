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
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(paths.python, ["-m", `engine.${module}`, ...args], {
      cwd: paths.repoRoot,
      env: { ...process.env, PYTHONPATH: paths.repoRoot, PYTHONUNBUFFERED: "1", ...env },
    });
    let stdout = "";
    let errTail: string[] = [];
    let buf = "";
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
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`engine.${module} exited ${code}: ${errTail.slice(-8).join("\n")}`));
        return;
      }
      const last = stdout.trim().split(/\r?\n/).pop() ?? "";
      try {
        resolve(JSON.parse(last) as T);
      } catch {
        reject(new Error(`engine.${module} returned no JSON result`));
      }
    });
  });
}
