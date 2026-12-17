import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { Paths } from "./paths.js";
import { serialize, withLock } from "./setup-files.js";

/**
 * Skills install. The core set covers one full edit: the main skill (pipeline, colour, master, export) plus the
 * five recipes most edits use: the dialogue pass, audio cleanup, captions, applying notes, and the check before
 * export. `all` installs every bundled skill. A copy someone edited by hand is saved to
 * <Vibe Edit home>/backups/skills/<time>/ before it is replaced, so nothing is lost. A new copy is made and checked
 * beside the old one first, then swapped in; if anything fails, the installed copy stays or is put back. Upgrades of
 * one skill folder run one at a time, each into its own backup folder, and the old copy is deleted only after its
 * backup is confirmed to match it.
 */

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

type SkillOutcome = { kind: "installed" } | { kind: "unchanged" } | { kind: "updated"; backup: string; note?: string };

/**
 * Install or upgrade one skill. Runs one at a time per destination: in this process by its real path, and across
 * processes with a lock file beside it that only its owner removes.
 */
async function installOne(
  paths: Pick<Paths, "skillsDir" | "home">, dir: string, s: string, when: string, stop: () => void,
): Promise<{ outcome: SkillOutcome; leftover?: string }> {
  const real = await fs.realpath(dir).catch(() => path.resolve(dir));
  const busy = `Another Vibe Edit process is updating the ${s} skill in ${dir}. Try again in a moment.`;
  return serialize(`skill:${path.join(real, s)}`, async () => {
    const locked = await withLock(path.join(dir, `.${s}.vibe-edit-lock`), { busy }, () => upgradeOne(paths, dir, s, when, stop));
    return { outcome: locked.value, ...(locked.leftover ? { leftover: locked.leftover } : {}) };
  });
}

async function upgradeOne(paths: Pick<Paths, "skillsDir" | "home">, dir: string, s: string, when: string, stop: () => void): Promise<SkillOutcome> {
  const src = path.join(paths.skillsDir, s);
  const dest = path.join(dir, s);
  if (!existsSync(dest)) {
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
  if (await sameTree(src, dest)) return { kind: "unchanged" };
  const label = dir.replace(/[\\/:]+/g, "_").replace(/^_+/, "").slice(0, 80);
  let backup: string;
  try {
    backup = await saveBackup(dest, paths.home, when, label, s);
  } catch (err) {
    throw new Error(`Could not save a copy of the ${s} skill in ${dir} before updating it (${errText(err)}). Nothing was changed.`);
  }
  const kept = `The previous copy is also saved at ${backup}.`;
  let tmp: string;
  try {
    tmp = await stageCopy(src, dir, s);
  } catch (err) {
    throw new Error(`Could not update the ${s} skill in ${dir} (${errText(err)}). The installed copy was left in place. ${kept}`);
  }
  const old = sibling(dir, s, "old");
  try {
    stop();
    await fs.rename(dest, old);
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    if (err instanceof SetupCancelled) {
      await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    throw new Error(`Could not update the ${s} skill in ${dir} (${errText(err)}). The installed copy was left in place. ${kept}`);
  }
  try {
    await fs.rename(tmp, dest);
  } catch (err) {
    let back = "The installed copy was put back.";
    try {
      await fs.rename(old, dest);
    } catch {
      back = `The installed copy could not be put back; it is at ${old}.`;
    }
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`Could not update the ${s} skill in ${dir} (${errText(err)}). ${back} ${kept}`);
  }
  // The old copy is deleted only once a backup holds exactly the files that were replaced.
  if (await sameTree(old, backup)) {
    await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
    return { kind: "updated", backup };
  }
  try {
    const again = await saveBackup(old, paths.home, when, label, s);
    await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
    return { kind: "updated", backup: again, note: `The ${s} skill changed while it was being saved; the copy that was replaced is at ${again}.` };
  } catch {
    return { kind: "updated", backup: old, note: `The ${s} skill changed while it was being saved; the copy that was replaced is kept at ${old}.` };
  }
}

/**
 * Install one set of skills into one folder. Idempotent; a changed copy is backed up before it is replaced.
 * With a signal, it stops before the next skill and right before a swap, and SetupCancelled names what finished.
 */
export async function installSkillSet(
  paths: Pick<Paths, "skillsDir" | "home">,
  dir: string,
  opts: { set?: SkillSet; dryRun?: boolean; backupStamp?: string; signal?: AbortSignal } = {},
): Promise<SkillDirResult> {
  const set = opts.set ?? "core";
  const dryRun = Boolean(opts.dryRun);
  const skills = await skillNames(paths, set);
  const res: SkillDirResult = {
    dir, set, skills, installed: [], updated: [], unchanged: [], backups: [], changed: false, dryRun, count: skills.length,
  };
  const when = opts.backupStamp ?? stamp();
  const finished = () => {
    const done = [...res.installed, ...res.updated];
    return done.length ? [`skills in ${dir}: ${done.join(", ")}`] : [];
  };
  const stop = () => {
    if (!dryRun) checkCancelled(opts.signal, finished());
  };
  stop();
  if (!dryRun && skills.length) await fs.mkdir(dir, { recursive: true });
  const warnings: string[] = [];
  for (const s of skills) {
    stop();
    const src = path.join(paths.skillsDir, s);
    const dest = path.join(dir, s);
    if (dryRun) {
      if (!existsSync(dest)) res.installed.push(s);
      else if (await sameTree(src, dest)) res.unchanged.push(s);
      else res.updated.push(s);
      continue;
    }
    const { outcome, leftover } = await installOne(paths, dir, s, when, stop);
    if (leftover) warnings.push(leftover);
    if (outcome.kind === "installed") res.installed.push(s);
    else if (outcome.kind === "unchanged") res.unchanged.push(s);
    else {
      res.updated.push(s);
      res.backups.push(outcome.backup);
      if (outcome.note) warnings.push(outcome.note);
    }
  }
  if (warnings.length) res.warnings = warnings;
  res.changed = res.installed.length + res.updated.length > 0;
  return res;
}

/** One line for a folder result. */
export function describeSkillDir(r: SkillDirResult): string {
  const verb = r.dryRun ? "Would install" : "Installed";
  const parts: string[] = [];
  if (r.installed.length) parts.push(`${r.installed.length} new`);
  if (r.updated.length) parts.push(`${r.updated.length} updated`);
  if (r.unchanged.length) parts.push(`${r.unchanged.length} already current`);
  const what = r.set === "core" ? "core skills" : "skills";
  return `${verb} ${r.skills.length} ${what} in ${r.dir}${parts.length ? ` (${parts.join(", ")})` : ""}.`;
}
