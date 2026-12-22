import { createHash, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { Paths } from "./paths.js";
import { serialize, withLock } from "./setup-files.js";

/** Upgrade recognized copies only. Unknown contents, links and extra files stay in place. */
/** Setup stopped by the user. `completed` names the changes that finished before the stop. */
export class SetupCancelled extends Error {
  constructor(readonly completed: string[] = []) {
    super(`Cancelled. ${completed.length ? `Finished before the stop: ${completed.join("; ")}.` : "Nothing was changed."}`);
    this.name = "SetupCancelled";
  }
}

/** Throw SetupCancelled when the signal has fired. */
export function checkCancelled(signal: AbortSignal | undefined, completed: string[] = []): void {
  if (signal?.aborted) throw new SetupCancelled(completed);
}

export const CORE_SKILLS = [
  "vibe-edit",
  "vibe-edit-dialogue-pass",
  "vibe-edit-audio-cleanup",
  "vibe-edit-captions",
  "vibe-edit-feedback",
  "vibe-edit-final-review",
] as const;

export type SkillSet = "core" | "all";

export function isSkillSet(v: unknown): v is SkillSet {
  return v === "core" || v === "all";
}

/** Folder names of the bundled skills (each holds a SKILL.md). */
export async function bundledSkillNames(paths: Pick<Paths, "skillsDir">): Promise<string[]> {
  try {
    const entries = await fs.readdir(paths.skillsDir, { withFileTypes: true });
    return entries
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && existsSync(path.join(paths.skillsDir, d.name, "SKILL.md")))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** The skills in a set, in a stable order. Core keeps its listed order and skips any that are not bundled. */
export async function skillNames(paths: Pick<Paths, "skillsDir">, set: SkillSet): Promise<string[]> {
  const bundled = await bundledSkillNames(paths);
  if (set === "all") return bundled;
  return CORE_SKILLS.filter((s) => bundled.includes(s));
}

type TreeEntry = { rel: string; kind: "file" | "dir" | "link" | "other" };

async function listTree(dir: string, base = dir): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    const rel = path.relative(base, p);
    if (e.isSymbolicLink()) out.push({ rel, kind: "link" });
    else if (e.isDirectory()) out.push({ rel, kind: "dir" }, ...(await listTree(p, base)));
    else if (e.isFile()) out.push({ rel, kind: "file" });
    else out.push({ rel, kind: "other" });
  }
  return out.sort((x, y) => (x.rel < y.rel ? -1 : x.rel > y.rel ? 1 : 0));
}

/**
 * True when both folders hold the same entries: the same folders, files with the same bytes and links to the same
 * target as written. A pipe, socket or device cannot be checked, so a folder holding one is never called the same.
 */
export async function sameTree(a: string, b: string): Promise<boolean> {
  try {
    const [fa, fb] = await Promise.all([listTree(a), listTree(b)]);
    if (fa.length !== fb.length || fa.some((f, i) => f.rel !== fb[i].rel || f.kind !== fb[i].kind)) return false;
    for (const { rel, kind } of fa) {
      if (kind === "other") return false;
      if (kind === "link") {
        const [x, y] = await Promise.all([fs.readlink(path.join(a, rel)), fs.readlink(path.join(b, rel))]);
        if (x !== y) return false;
      } else if (kind === "file") {
        const [x, y] = await Promise.all([fs.readFile(path.join(a, rel)), fs.readFile(path.join(b, rel))]);
        if (!x.equals(y)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export interface SkillDirResult {
  dir: string;
  set: SkillSet;
  skills: string[];
  installed: string[];
  updated: string[];
  unchanged: string[];
  kept: string[];
  retired: string[];
  /** Where replaced copies went, one entry per skill. */
  backups: string[];
  /** Problems after finished changes, such as a lock file that could not be removed. */
  warnings?: string[];
  changed: boolean;
  dryRun: boolean;
  /** Kept for callers that read the older shape. */
  count: number;
}

const errText = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;

/** A hidden folder beside `dir/<skill>` for a copy in progress or the copy being replaced. */
const sibling = (dir: string, skill: string, kind: "new" | "old") =>
  path.join(dir, `.${skill}.vibe-edit-${kind}-${process.pid}-${randomUUID().slice(0, 8)}`);

/** Copy the bundled skill beside its destination and check every byte. Removes the copy on failure. */
async function stageCopy(src: string, dir: string, skill: string): Promise<string> {
  const tmp = sibling(dir, skill, "new");
  try {
    await fs.cp(src, tmp, { recursive: true, verbatimSymlinks: true });
    if (!(await sameTree(src, tmp))) throw new Error("the copy did not match the bundled skill");
    return tmp;
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Reserve an empty backup folder for one skill: <home>/backups/skills/<time>/<folder>/<skill>, or <skill>-<random>
 * when that name is taken. The folder is created exclusively, so two upgrades never share or remove each other's.
 */
async function reserveBackup(home: string, when: string, label: string, skill: string): Promise<string> {
  const parent = path.join(home, "backups", "skills", when, label);
  await fs.mkdir(parent, { recursive: true });
  for (let n = 0; ; n++) {
    const dir = path.join(parent, n ? `${skill}-${randomUUID().slice(0, 8)}` : skill);
    try {
      await fs.mkdir(dir);
      return dir;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 100) throw err;
    }
  }
}

/** Copy `from` into a freshly reserved backup folder and check every byte. Removes only that folder on failure. */
async function saveBackup(from: string, home: string, when: string, label: string, skill: string): Promise<string> {
  const backup = await reserveBackup(home, when, label, skill);
  try {
    // The reserved folder is empty and only this upgrade writes to it; the check below proves the copy. Links are
    // copied as written, so a relative link still points inside the backup.
    await fs.cp(from, backup, { recursive: true, force: false, verbatimSymlinks: true });
    if (!(await sameTree(from, backup))) throw new Error("the backup did not match the installed copy");
    return backup;
  } catch (err) {
    await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

type SkillOutcome = {
  kind: "installed" | "unchanged" | "kept" | "updated" | "retired" | "absent";
  backup?: string;
  note?: string;
};

type History = { previous: Record<string, string[]>; retired: Record<string, string[]> };

async function readHistory(dir: string): Promise<History> {
  const file = path.join(dir, "retired.json");
  if (!existsSync(file)) return { previous: {}, retired: {} };
  const history: History = JSON.parse(await fs.readFile(file, "utf8"));
  for (const entries of [history.previous, history.retired]) {
    for (const [name, hashes] of Object.entries(entries)) {
      if (!/^vibe-edit(?:-[a-z0-9-]+)?$/.test(name) || !Array.isArray(hashes) ||
          !hashes.every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h))) {
        throw new Error("Invalid skill history. Check skills/retired.json before installing.");
      }
    }
  }
  return history;
}

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

// Only a plain, single-file skill can match a published or previously installed copy.
async function digest(dir: string): Promise<string | undefined> {
  if (!(await fs.lstat(dir)).isDirectory()) return;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  if (entries.length !== 1 || entries[0].name !== "SKILL.md" || !entries[0].isFile()) return;
  return sha(await fs.readFile(path.join(dir, "SKILL.md")));
}

type Policy = { retire: boolean; rollback?: boolean; hashes: string[]; receipt: string };

async function inspectSkill(src: string, dest: string, policy: Policy): Promise<SkillOutcome> {
  const stat = await fs.lstat(dest).catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!stat) return { kind: policy.retire ? "absent" : "installed" };
  if (!stat.isDirectory()) return { kind: "kept" };
  if (!policy.retire && await sameTree(src, dest)) return { kind: "unchanged" };
  const hash = await digest(dest);
  if (!hash) return { kind: "kept" };
  const last = await fs.readFile(policy.receipt, "utf8").catch(err => err.code === "ENOENT" ? undefined : "");
  if ((last !== undefined || policy.rollback) && last !== hash) return { kind: "kept" };
  if (policy.retire) return { kind: policy.hashes.includes(hash) ? "retired" : "kept" };
  return { kind: last === hash || policy.hashes.includes(hash) ? "updated" : "kept" };
}

/**
 * Install or upgrade one skill. Runs one at a time per destination: in this process by its real path, and across
 * processes with a lock file beside it that only its owner removes.
 */
async function installOne(
  paths: Pick<Paths, "skillsDir" | "home">, dir: string, s: string, when: string, stop: () => void, policy: Policy,
): Promise<{ outcome: SkillOutcome; leftover?: string }> {
  const real = await fs.realpath(dir).catch(() => path.resolve(dir));
  const busy = `Another Vibe Edit process is updating the ${s} skill in ${dir}. Try again in a moment.`;
  return serialize(`skill:${path.join(real, s)}`, async () => {
    const locked = await withLock(path.join(dir, `.${s}.vibe-edit-lock`), { busy }, async () => {
      const outcome = await upgradeOne(paths, dir, s, when, stop, policy);
      if (outcome.kind === "installed" || outcome.kind === "updated") {
        try {
          // Record the bundle, never bytes from a destination someone may already be editing.
          const hash = await digest(path.join(paths.skillsDir, s));
          if (hash) {
            await fs.mkdir(path.dirname(policy.receipt), { recursive: true });
            await fs.writeFile(policy.receipt, hash);
          }
        } catch {
          outcome.note = `Could not record the installed version of ${s}. Future upgrades may keep this copy.`;
        }
      }
      return outcome;
    });
    return { outcome: locked.value, ...(locked.leftover ? { leftover: locked.leftover } : {}) };
  });
}

async function upgradeOne(paths: Pick<Paths, "skillsDir" | "home">, dir: string, s: string, when: string, stop: () => void, policy: Policy): Promise<SkillOutcome> {
  const src = path.join(paths.skillsDir, s);
  const dest = path.join(dir, s);
  const plan = await inspectSkill(src, dest, policy);
  if (plan.kind === "installed") {
    let tmp: string;
    try {
      tmp = await stageCopy(src, dir, s);
    } catch (err) {
      throw new Error(`Could not install the ${s} skill in ${dir} (${errText(err)}).`);
    }
    try {
      stop();
      await fs.rename(tmp, dest);
    } catch (err) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      if (err instanceof SetupCancelled) throw err;
      throw new Error(`Could not install the ${s} skill in ${dir} (${errText(err)}).`);
    }
    return { kind: "installed" };
  }
  if (plan.kind !== "updated" && plan.kind !== "retired") return plan;
  const label = dir.replace(/[\\/:]+/g, "_").replace(/^_+/, "").slice(0, 80);
  let backup: string;
  try {
    backup = await saveBackup(dest, paths.home, when, label, s);
  } catch (err) {
    throw new Error(`Could not save a copy of the ${s} skill in ${dir} before updating it (${errText(err)}). Nothing was changed.`);
  }
  const kept = `The previous copy is also saved at ${backup}.`;
  // Check the actual backup as well as the moved folder. A save can race either operation.
  if ((await inspectSkill(src, backup, policy)).kind !== plan.kind) return { kind: "kept", backup };
  let tmp: string | undefined;
  const old = sibling(dir, s, "old");
  let moved = false;
  try {
    if (!policy.retire) tmp = await stageCopy(src, dir, s);
    stop();
    await fs.rename(dest, old);
    moved = true;
    if (!(await sameTree(old, backup)) || !(await fs.lstat(old)).isDirectory()) {
      await fs.rename(old, dest);
      moved = false;
      const latest = await saveBackup(dest, paths.home, when, label, s).catch(() => backup);
      return { kind: "kept", backup: latest, note: `The ${s} skill changed while it was being saved. Kept it in place.` };
    }
    if (tmp) await fs.rename(tmp, dest);
  } catch (err) {
    let back = "The installed copy was left in place.";
    if (moved) {
      try {
        await fs.rename(old, dest);
        back = "The installed copy was put back.";
      } catch {
        back = `The installed copy could not be put back. It is at ${old}.`;
      }
    }
    if (err instanceof SetupCancelled) {
      await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    throw new Error(`Could not update the ${s} skill in ${dir} (${errText(err)}). ${back} ${kept}`);
  } finally {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
  if (await sameTree(old, backup)) {
    await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
    return { ...plan, backup };
  }
  return { ...plan, backup, note: `The previous ${s} copy changed after the swap. Check the additional copy at ${old}.` };
}

/**
 * Install one set of skills into one folder. Idempotent; back up recognized copies before replacement or retirement.
 * With a signal, it stops before the next skill and right before a swap, and SetupCancelled names what finished.
 */
export async function installSkillSet(
  paths: Pick<Paths, "skillsDir" | "home">,
  dir: string,
  opts: { set?: SkillSet; dryRun?: boolean; rollbackAdditions?: Record<string, string>; backupStamp?: string; signal?: AbortSignal } = {},
): Promise<SkillDirResult> {
  const set = opts.set ?? "core";
  const dryRun = Boolean(opts.dryRun);
  const skills = await skillNames(paths, set);
  const history = await readHistory(paths.skillsDir);
  // Only undo additions confirmed by the updater. The normal, backed-up retirement
  // path also checks the installed bytes and refuses linked or customized folders.
  for (const [name, hash] of Object.entries(opts.rollbackAdditions ?? {})) {
    if (!/^vibe-edit(?:-[a-z0-9-]+)?$/.test(name) || !/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid skill rollback entry.");
    history.retired[name] = [hash];
  }
  const retired = set === "all" ? Object.keys(history.retired).filter(name => !skills.includes(name)) : [];
  const res: SkillDirResult = {
    dir, set, skills, installed: [], updated: [], unchanged: [], kept: [], retired: [], backups: [], changed: false, dryRun, count: skills.length,
  };
  const when = opts.backupStamp ?? stamp();
  const finished = () => {
    const done = [...res.installed, ...res.updated, ...res.retired];
    return done.length ? [`skills in ${dir}: ${done.join(", ")}`] : [];
  };
  const stop = () => {
    if (!dryRun) checkCancelled(opts.signal, finished());
  };
  stop();
  if (!dryRun && skills.length) await fs.mkdir(dir, { recursive: true });
  const warnings: string[] = [];
  for (const s of [...skills, ...retired]) {
    stop();
    const dest = path.join(dir, s);
    const retire = retired.includes(s);
    if (retire && !existsSync(dir)) continue;
    const policy = {
      retire, rollback: Boolean(opts.rollbackAdditions?.[s]), hashes: (retire ? history.retired : history.previous)[s] ?? [],
      receipt: path.join(paths.home, "skill-versions", sha(path.resolve(dest))),
    };
    const { outcome, leftover } = dryRun
      ? { outcome: await inspectSkill(path.join(paths.skillsDir, s), dest, policy), leftover: undefined }
      : await installOne(paths, dir, s, when, stop, policy);
    if (leftover) warnings.push(leftover);
    if (outcome.kind !== "absent") res[outcome.kind].push(s);
    if (outcome.backup) res.backups.push(outcome.backup);
    if (outcome.note) warnings.push(outcome.note);
  }
  if (res.kept.length) warnings.push(`${dryRun ? "Would keep" : "Kept"} local skills in ${dir}: ${res.kept.join(", ")}.`);
  if (res.retired.length) warnings.push(`${dryRun ? "Would retire" : "Retired"} in ${dir}: ${res.retired.join(", ")}.`);
  if (warnings.length) res.warnings = warnings;
  res.changed = res.installed.length + res.updated.length + res.retired.length > 0;
  return res;
}

/** One line for a folder result. */
export function describeSkillDir(r: SkillDirResult): string {
  const verb = r.kept.length ? (r.dryRun ? "Would check" : "Checked") : r.dryRun ? "Would install" : "Installed";
  const parts: string[] = [];
  if (r.installed.length) parts.push(`${r.installed.length} new`);
  if (r.updated.length) parts.push(`${r.updated.length} updated`);
  if (r.unchanged.length) parts.push(`${r.unchanged.length} already current`);
  if (r.kept.length) parts.push(`${r.kept.length} kept locally`);
  if (r.retired.length) parts.push(`${r.retired.length} retired`);
  const what = r.set === "core" ? "core skills" : "skills";
  return `${verb} ${r.skills.length} ${what} in ${r.dir}${parts.length ? ` (${parts.join(", ")})` : ""}.`;
}
