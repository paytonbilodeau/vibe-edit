import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

let psWarned = false;

/**
 * True once a process has exited. Only signal 0 failing with ESRCH proves a pid is gone. A killed
 * grandchild stays in the process table as a zombie until init reaps it, and signal 0 still reaches
 * a zombie, so a zombie counts as exited when ps can say so. If ps cannot run (missing, or denied by
 * a sandbox), the process counts as running: a test then fails on its limit instead of passing early.
 */
export function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
  if (process.platform === "win32") return false;
  const res = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  const state = res.error ? "" : res.stdout.trim();
  if (state) return state.startsWith("Z");
  // ps found nothing. That only means "gone" if signal 0 now agrees.
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  if (!psWarned && (res.error || res.stderr.trim())) {
    psWarned = true;
    console.warn(`ps could not inspect processes (${res.error?.message ?? res.stderr.trim()}). Waiting on signal 0 only.`);
  }
  return false;
}

/** Wait until every pid has exited. Returns the ones still running after the limit. */
export async function waitForExit(pids: number[], ms = 5000): Promise<number[]> {
  const deadline = Date.now() + ms;
  let alive = pids.filter((p) => !exited(p));
  while (alive.length && Date.now() < deadline) {
    await delay(25);
    alive = alive.filter((p) => !exited(p));
  }
  return alive;
}

/** Test cleanup: end any listed process that is still running. */
export function killAll(pids: number[]) {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
