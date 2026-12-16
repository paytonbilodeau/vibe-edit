import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

/**
 * True once a process has exited. A killed grandchild stays in the process table as a zombie
 * until init reaps it, and signal 0 still reaches a zombie, so check its state as well.
 */
export function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
  if (process.platform === "win32") return false;
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch {
    return true; // ps exits nonzero once the process is gone
  }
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
