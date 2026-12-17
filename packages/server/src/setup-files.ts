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
 * Create `final` exclusively and write `data` into it. A failed write removes the name only while it is still the
 * file this call created, so a file another program put there is never touched.
 */
async function createExclusive(final: string, data: string | Buffer, mode: number): Promise<void> {
  const fh = await fs.open(final, "wx", mode);
  let made: { dev: number; ino: number } | undefined;
  try {
    made = await fh.stat();
    await fh.writeFile(data);
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    if (made) {
      const now = await fs.stat(final).catch(() => null);
      if (now?.dev === made.dev && now.ino === made.ino) await fs.rm(final, { force: true }).catch(() => undefined);
    }
    throw err;
  }
  await fh.close();
}

/**
 * Give a finished file its final name without replacing anything there. Throws EEXIST when the name is taken. Uses a
 * hard link to `tmp` where the volume has them, otherwise creates the name exclusively and writes `data` (the bytes
 * of `tmp`) into it.
 */
export async function publishNew(tmp: string, final: string, data: string | Buffer, mode = 0o600): Promise<void> {
  try {
    await fs.link(tmp, final);
  } catch (err) {
    if (!NO_LINK.has(errCode(err))) throw err;
    await createExclusive(final, data, mode);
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

/** Tokens of locks this copy of Vibe Edit took but could not remove afterwards. Only these are its leftovers. */
const leftovers = new Set<string>();

export interface HeldLock {
  path: string;
  token: string;
}

const ownerBody = (token: string) => `${JSON.stringify({ pid: process.pid, token, host: os.hostname() })}\n`;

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

/** True when nobody has touched the file for ten minutes (or it is gone). */
async function untouched(file: string): Promise<boolean> {
  try {
    return Date.now() - (await fs.stat(file)).mtimeMs > 10 * 60_000;
  } catch (err) {
    return errCode(err) === "ENOENT";
  }
}

/**
 * Whether a lock's owner is gone. A live process keeps its lock however old it is (a Mac can sleep in the middle of
 * a write). A lock with this process's PID belongs to another thread or another copy of Vibe Edit in this process
 * unless it is one this copy failed to remove.
 */
async function ownerGone(raw: string, lock: string): Promise<boolean> {
  const owner = parseOwner(raw);
  // Unknown content, or an owner under another computer name (a shared home, or this Mac after its name changed):
  // its process cannot be checked here, so only a lock nobody has touched for a long time is taken over.
  if (!owner || (owner.host && owner.host !== os.hostname())) return untouched(lock);
  if (owner.pid === process.pid) return owner.token ? leftovers.has(owner.token) : untouched(lock);
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    return errCode(err) === "ESRCH";
  }
}

/** Move a file out of the way, but only if it still holds `seen`. Anything else found there is given back or kept. */
async function moveAside(file: string, seen: string): Promise<void> {
  const aside = `${file}.stale-${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(file, aside);
  } catch (err) {
    if (errCode(err) === "ENOENT") return;
    throw err;
  }
  let now: string | null = null;
  try {
    now = await fs.readFile(aside, "utf8");
  } catch {
    /* gone */
  }
  if (now !== null && now !== seen) {
    // Not the file that was checked: give it back without replacing anything, or keep it beside the name.
    await publishNew(aside, file, now).catch(() => undefined);
    return;
  }
  await fs.rm(aside, { force: true }).catch(() => undefined);
}

/**
 * Take over a lock whose owner is gone. One process at a time does this, under a guard file created exclusively
 * beside the lock, and the lock is read and checked again inside the guard, so a lock a live writer took in the
 * meantime is never moved. True when the lock was moved or is already gone.
 */
async function takeOver(lock: string, seen: string): Promise<boolean> {
  const guard = `${lock}.takeover`;
  const token = randomUUID();
  try {
    await writeNew(guard, ownerBody(token), 0o600);
  } catch (err) {
    if (errCode(err) !== "EEXIST") throw err;
    // Another process is taking it over, or one that was doing so stopped: clear only a guard whose owner is gone.
    const raw = await fs.readFile(guard, "utf8").catch(() => null);
    if (raw !== null && (await ownerGone(raw, guard))) await moveAside(guard, raw);
    return false;
  }
  try {
    let now: string;
    try {
      now = await fs.readFile(lock, "utf8");
    } catch (err) {
      if (errCode(err) === "ENOENT") return true;
      throw err;
    }
    if (now !== seen || !(await ownerGone(now, lock))) return false;
    await moveAside(lock, seen);
    const was = parseOwner(seen)?.token;
    if (was) leftovers.delete(was);
    return true;
  } finally {
    const raw = await fs.readFile(guard, "utf8").catch(() => "");
    if (parseOwner(raw)?.token === token) {
      // A guard that cannot be removed is a leftover of this copy, so its next takeover clears it.
      await fs.unlink(guard).catch(() => leftovers.add(token));
    }
  }
}

export interface LockOptions {
  /** Message when another live process holds the lock past the deadline. */
  busy: string;
  timeoutMs?: number;
}

/** Take a lock file with a token of its own. Waits while a live owner holds it. */
export async function acquireLock(lock: string, opts: LockOptions): Promise<HeldLock> {
  const token = randomUUID();
  const body = ownerBody(token);
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  await fs.mkdir(path.dirname(lock), { recursive: true });
  for (;;) {
    const tmp = tempName(lock, "lock");
    try {
      await writeNew(tmp, body, 0o600);
      try {
        await publishNew(tmp, lock, body);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
      }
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
    if ((await ownerGone(raw, lock)) && (await takeOver(lock, raw))) continue;
    if (Date.now() > deadline) throw new Error(opts.busy);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Release a lock this process took. Another owner's lock is never removed. Returns a plain warning naming the lock
 * when it could not be removed; the lock is then recorded as a leftover, which a later Vibe Edit run in this process
 * takes over.
 */
export async function releaseLock(lock: HeldLock): Promise<string | undefined> {
  let last: unknown;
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
  leftovers.add(lock.token);
  return `Vibe Edit could not remove its lock file ${lock.path} (${errCode(last)}). Delete it if a later change says another Vibe Edit process is updating the file.`;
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
