import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { Paths } from "./paths.js";

/**
 * Skills install. The core set covers one full edit: the main skill (pipeline, colour, master, export) plus the
 * five recipes most edits use: the dialogue pass, audio cleanup, captions, applying notes, and the check before
 * export. `all` installs every bundled skill. A copy someone edited by hand is saved to
 * <Vibe Edit home>/backups/skills/<time>/ before it is replaced, so nothing is lost. A new copy is made and checked
 * beside the old one first, then swapped in; if anything fails, the installed copy stays or is put back.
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

async function listTree(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listTree(p, base)));
    else if (e.isFile()) out.push(path.relative(base, p));
  }
  return out.sort();
}

/** True when both folders hold the same files with the same bytes. */
export async function sameTree(a: string, b: string): Promise<boolean> {
  try {
    const [fa, fb] = await Promise.all([listTree(a), listTree(b)]);
    if (fa.length !== fb.length || fa.some((f, i) => f !== fb[i])) return false;
    for (const f of fa) {
      const [x, y] = await Promise.all([fs.readFile(path.join(a, f)), fs.readFile(path.join(b, f))]);
      if (!x.equals(y)) return false;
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
    await fs.cp(src, tmp, { recursive: true });
    if (!(await sameTree(src, tmp))) throw new Error("the copy did not match the bundled skill");
    return tmp;
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw err;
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
  for (const s of skills) {
    stop();
    const src = path.join(paths.skillsDir, s);
    const dest = path.join(dir, s);
    if (!existsSync(dest)) {
      if (!dryRun) {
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
      }
      res.installed.push(s);
      continue;
    }
    if (await sameTree(src, dest)) {
      res.unchanged.push(s);
      continue;
    }
    if (dryRun) {
      res.updated.push(s);
      continue;
    }
    const label = dir.replace(/[\\/:]+/g, "_").replace(/^_+/, "").slice(-80);
    let backup = path.join(paths.home, "backups", "skills", when, label, s);
    for (let n = 1; existsSync(backup); n++) backup = path.join(paths.home, "backups", "skills", `${when}-${n}`, label, s);
    try {
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.cp(dest, backup, { recursive: true, errorOnExist: true, force: false });
    } catch (err) {
      await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`Could not save a copy of the ${s} skill in ${dir} before updating it (${errText(err)}). Nothing was changed.`);
    }
    const kept = `Your edited copy is also saved at ${backup}.`;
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
    await fs.rm(old, { recursive: true, force: true }).catch(() => undefined);
    res.updated.push(s);
    res.backups.push(backup);
  }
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
