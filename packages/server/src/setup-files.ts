import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * File safety for setup: one writer at a time per path, locks that only their owner releases, and new files that
 * appear under their final name only once they are complete. Used for AI app configs, the launcher and skills.
 */

const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;

// ------------------------------------------------------------------------------- in process

const queues = new Map<string, Promise<void>>();

/** Run `fn` after every earlier call with the same key has finished. */
export async function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  queues.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

// ------------------------------------------------------------------------------- new files

/** Codes that mean hard links are not available on this volume. */
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL", "EMLINK"]);

/**
 * Write a new file exclusively. A failed write removes the partial file it created; a name that already exists is
 * never touched.
 */
export async function writeNew(file: string, data: string | Buffer, mode = 0o600): Promise<void> {
  try {
    await fs.writeFile(file, data, { flag: "wx", mode });
  } catch (err) {
    if (errCode(err) !== "EEXIST") await fs.rm(file, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** A hidden name beside `file` for work in progress. */
export const tempName = (file: string, kind: string) =>
  path.join(path.dirname(file), `.${path.basename(file)}.vibe-edit-${kind}-${process.pid}-${randomUUID().slice(0, 8)}`);

/**
 * Give a finished file its final name without replacing anything there. Throws EEXIST when the name is taken. Uses a
 * hard link where the volume has them, otherwise a rename right after checking the name is free.
 */
export async function publishNew(tmp: string, final: string): Promise<void> {
  try {
    await fs.link(tmp, final);
  } catch (err) {
    if (!NO_LINK.has(errCode(err))) throw err;
    let taken = true;
    try {
      await fs.lstat(final);
    } catch (e) {
      if (errCode(e) !== "ENOENT") throw e;
      taken = false;
    }
    if (taken) throw Object.assign(new Error(`EEXIST: file already exists, ${final}`), { code: "EEXIST" });
    await fs.rename(tmp, final);
    return;
  }
  await fs.rm(tmp, { force: true }).catch(() => undefined);
}

/** True when hard links are not available here (the caller should copy instead). */
export const linkUnsupported = (err: unknown) => NO_LINK.has(errCode(err));

// ------------------------------------------------------------------------------- lock files

interface LockOwner {
  pid: number;
  token?: string;
  host?: string;
}

/** Tokens of the locks this process holds right now. */
const held = new Set<string>();

export interface HeldLock {
  path: string;
  token: string;
}

function parseOwner(raw: string): LockOwner | null {
  const text = raw.trim();
  if (/^\d+$/.test(text)) return { pid: Number(text) };
  try {
    const o = JSON.parse(text) as Partial<LockOwner>;
    if (typeof o.pid === "number" && Number.isInteger(o.pid) && o.pid > 0) return { pid: o.pid, token: o.token, host: o.host };
  } catch {
    /* not ours */
  }
  return null;
}

/**
 * Whether a lock's owner is gone. A live process keeps its lock however old it is (a Mac can sleep in the middle of
 * a write). A lock this process wrote but no longer holds is a leftover from an earlier cleanup that failed.
 */
async function ownerGone(raw: string, lock: string): Promise<boolean> {
  const owner = parseOwner(raw);
  // Unknown content, or an owner under another computer name (a shared home, or this Mac after its name changed):
  // its process cannot be checked here, so only a lock nobody has touched for a long time is taken over.
  if (!owner || (owner.host && owner.host !== os.hostname())) {
    try {
      return Date.now() - (await fs.stat(lock)).mtimeMs > 10 * 60_000;
    } catch (err) {
      return errCode(err) === "ENOENT";
    }
  }
  if (owner.pid === process.pid) return !owner.token || !held.has(owner.token);
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    return errCode(err) === "ESRCH";
  }
}

/** Remove a lock whose owner is gone, but only if it is still the same lock. */
async function takeOver(lock: string, seen: string): Promise<void> {
  const aside = `${lock}.stale-${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(lock, aside);
  } catch (err) {
    if (errCode(err) === "ENOENT") return;
    throw err;
  }
  let now = "";
  try {
    now = await fs.readFile(aside, "utf8");
  } catch {
    /* gone */
  }
  if (now !== seen) {
    // A new owner took the lock in between: give it back.
    await fs.link(aside, lock).catch(() => undefined);
  }
  await fs.rm(aside, { force: true }).catch(() => undefined);
}

export interface LockOptions {
  /** Message when another live process holds the lock past the deadline. */
  busy: string;
  timeoutMs?: number;
}

/** Take a lock file with a token of its own. Waits while a live owner holds it. */
export async function acquireLock(lock: string, opts: LockOptions): Promise<HeldLock> {
  const token = randomUUID();
  const body = `${JSON.stringify({ pid: process.pid, token, host: os.hostname() })}\n`;
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  await fs.mkdir(path.dirname(lock), { recursive: true });
  for (;;) {
    const tmp = tempName(lock, "lock");
    try {
      await writeNew(tmp, body, 0o600);
      try {
        await publishNew(tmp, lock);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
      }
      held.add(token);
      return { path: lock, token };
    } catch (err) {
      if (errCode(err) !== "EEXIST") throw err;
    }
    let raw: string;
    try {
      raw = await fs.readFile(lock, "utf8");
    } catch (err) {
      if (errCode(err) === "ENOENT") continue;
      throw err;
    }
    if (await ownerGone(raw, lock)) {
      await takeOver(lock, raw);
      continue;
    }
    if (Date.now() > deadline) throw new Error(opts.busy);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Release a lock this process took. Another owner's lock is never removed. Returns a plain warning naming the lock
 * when it could not be removed; a later Vibe Edit run in this process takes it over.
 */
export async function releaseLock(lock: HeldLock): Promise<string | undefined> {
  let last: unknown;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let raw: string;
      try {
        raw = await fs.readFile(lock.path, "utf8");
      } catch (err) {
        if (errCode(err) === "ENOENT") return undefined;
        last = err;
        continue;
      }
      if (parseOwner(raw)?.token !== lock.token) return undefined;
      try {
        await fs.unlink(lock.path);
        return undefined;
      } catch (err) {
        if (errCode(err) === "ENOENT") return undefined;
        last = err;
      }
    }
    return `Vibe Edit could not remove its lock file ${lock.path} (${errCode(last)}). Delete it if a later change says another Vibe Edit process is updating the file.`;
  } finally {
    held.delete(lock.token);
  }
}

/** Run `fn` holding the lock. `leftover` names a lock that could not be removed afterwards. */
export async function withLock<T>(lock: string, opts: LockOptions, fn: () => Promise<T>): Promise<{ value: T; leftover?: string }> {
  const h = await acquireLock(lock, opts);
  let value: T;
  try {
    value = await fn();
  } catch (err) {
    await releaseLock(h);
    throw err;
  }
  const leftover = await releaseLock(h);
  return { value, ...(leftover ? { leftover } : {}) };
}
