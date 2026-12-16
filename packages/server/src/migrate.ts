import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pidAlive, readServerInfo, sameHome } from "./live.js";

/**
 * Bring projects from an older library (for example `<folder>/.vibe-edit` from before the
 * shared per-user home, or the desktop app's old `projects-home`) into the current one.
 * Absolute paths stored in project files are rewritten, and files the projects reference
 * elsewhere in the old library (such as imported uploads) come along.
 */

export interface MigrateOptions {
  copy?: boolean;
  dryRun?: boolean;
  /** Only migrate when the destination has no projects yet (used once by the desktop app). */
  ifEmpty?: boolean;
}

export interface MigrateReport {
  from: string;
  to: string;
  mode: "move" | "copy";
  dryRun: boolean;
  status: "migrated" | "nothing_to_migrate" | "skipped";
  reason?: string;
  migrated: string[];
  skipped: Array<{ id: string; reason: string }>;
  failed: Array<{ id: string; error: string }>;
  styles: string[];
  referencedFiles: number;
  rulesMerged: number;
}

const PROJECT_ID = /^[\w-]+$/;

async function projectIds(projectsDir: string): Promise<string[]> {
  if (!existsSync(projectsDir)) return [];
  const out: string[] = [];
  for (const e of await fs.readdir(projectsDir, { withFileTypes: true })) {
    if (e.isDirectory() && PROJECT_ID.test(e.name) && existsSync(path.join(projectsDir, e.name, "project.json"))) out.push(e.name);
  }
  return out.sort();
}

/** `from` may be a library folder (holding projects/) or a projects folder itself. */
function locate(from: string): { root: string; projectsDir: string } {
  const abs = path.resolve(from);
  if (existsSync(path.join(abs, "projects"))) return { root: abs, projectsDir: path.join(abs, "projects") };
  return { root: path.dirname(abs), projectsDir: abs };
}

async function transfer(src: string, dest: string, copy: boolean): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (!copy) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    }
  }
  await fs.cp(src, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  if (!copy) await fs.rm(src, { recursive: true, force: true });
}

function under(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Rewrite every string that points inside an old root. Returns the new value and the old paths seen. */
function rewrite(value: unknown, roots: Array<[string, string]>, seen: Set<string>): unknown {
  if (typeof value === "string") {
    for (const [oldRoot, newRoot] of roots) {
      if (path.isAbsolute(value) && under(value, oldRoot)) {
        seen.add(value);
        return path.join(newRoot, path.relative(oldRoot, value));
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => rewrite(v, roots, seen));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, roots, seen)]));
  }
  return value;
}

async function jsonFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== "objects") out.push(...(await jsonFiles(p)));
    else if (e.isFile() && e.name.endsWith(".json")) out.push(p);
  }
  return out;
}

export async function migrateHome(from: string, to: string, opts: MigrateOptions = {}): Promise<MigrateReport> {
  const src = locate(from);
  const destRoot = path.resolve(to);
  const destProjects = path.join(destRoot, "projects");
  const report: MigrateReport = {
    from: src.root, to: destRoot, mode: opts.copy ? "copy" : "move", dryRun: Boolean(opts.dryRun),
    status: "nothing_to_migrate", migrated: [], skipped: [], failed: [], styles: [], referencedFiles: 0, rulesMerged: 0,
  };
  if (sameHome(src.root, destRoot) || sameHome(src.projectsDir, destProjects)) {
    throw new Error(`${src.root} is already the current library`);
  }
  if (!existsSync(src.projectsDir)) throw new Error(`no projects folder found at ${src.projectsDir}`);
  const info = await readServerInfo(src.root);
  if (!opts.copy && info && pidAlive(info.pid)) {
    throw new Error(`a Vibe Edit server (pid ${info.pid}) is using ${src.root}. Quit it first, or pass --copy.`);
  }
  const ids = await projectIds(src.projectsDir);
  if (!ids.length) return report;
  const existing = await projectIds(destProjects);
  if (opts.ifEmpty && existing.length) {
    return { ...report, status: "skipped", reason: `the current library already has ${existing.length} project(s); old projects were left in place` };
  }

  for (const id of ids) {
    const oldDir = path.join(src.projectsDir, id);
    const newDir = path.join(destProjects, id);
    if (existing.includes(id) || existsSync(newDir)) {
      report.skipped.push({ id, reason: "a project with this id already exists in the current library" });
      continue;
    }
    if (opts.dryRun) {
      report.migrated.push(id);
      continue;
    }
    try {
      // Paths recorded in the project win over the folder the user typed (symlinks, moved drives).
      const recorded = JSON.parse(await fs.readFile(path.join(oldDir, "project.json"), "utf8")) as { workspaceDir?: string };
      const roots: Array<[string, string]> = [[oldDir, newDir], [src.root, destRoot]];
      if (recorded.workspaceDir && path.isAbsolute(recorded.workspaceDir)) {
        roots.unshift([recorded.workspaceDir, newDir], [path.dirname(path.dirname(recorded.workspaceDir)), destRoot]);
      }
      await transfer(oldDir, newDir, Boolean(opts.copy));
      const seen = new Set<string>();
      for (const file of await jsonFiles(newDir)) {
        const before = await fs.readFile(file, "utf8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(before);
        } catch {
          continue;
        }
        const after = JSON.stringify(rewrite(parsed, roots, seen), null, 2);
        if (after !== JSON.stringify(parsed, null, 2)) await fs.writeFile(file, after);
      }
      // Files outside the project folder but inside the old library (imported uploads).
      for (const old of seen) {
        const [oldRoot, newRoot] = roots.find(([o]) => under(old, o))!;
        if (under(old, oldDir) || (recorded.workspaceDir && under(old, recorded.workspaceDir))) continue;
        const target = path.join(newRoot, path.relative(oldRoot, old));
        if (existsSync(target) || !existsSync(old) || !(await fs.stat(old)).isFile()) continue;
        await transfer(old, target, Boolean(opts.copy));
        report.referencedFiles++;
      }
      report.migrated.push(id);
    } catch (err) {
      report.failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Saved style packs and promoted rules are part of the library too.
  const oldStyles = path.join(src.root, "styles");
  if (existsSync(oldStyles)) {
    for (const e of await fs.readdir(oldStyles)) {
      const target = path.join(destRoot, "styles", e);
      if (existsSync(target)) continue;
      if (!opts.dryRun) await transfer(path.join(oldStyles, e), target, Boolean(opts.copy));
      report.styles.push(e);
    }
  }
  const oldRules = path.join(src.root, "rules.md");
  if (existsSync(oldRules)) {
    const newRules = path.join(destRoot, "rules.md");
    const have = existsSync(newRules) ? await fs.readFile(newRules, "utf8") : "";
    const lines = (await fs.readFile(oldRules, "utf8")).split("\n").filter((l) => l.startsWith("- ") && !have.includes(l));
    if (lines.length && !opts.dryRun) {
      await fs.mkdir(destRoot, { recursive: true });
      const header = have ? (have.endsWith("\n") ? "" : "\n") : "# Vibe Edit rules\n\nDurable editing rules promoted from review notes.\n\n";
      await fs.appendFile(newRules, header + lines.join("\n") + "\n");
    }
    report.rulesMerged = lines.length;
  }
  report.status = report.migrated.length || report.styles.length || report.rulesMerged ? "migrated" : report.skipped.length ? "skipped" : "nothing_to_migrate";
  if (report.status === "skipped") report.reason = "every project id already exists in the current library";
  return report;
}

/** A one-line hint when the folder Vibe Edit used to default to still holds projects. */
export async function legacyHomeHint(home: string, cwd = process.cwd()): Promise<string | null> {
  const legacy = path.join(cwd, ".vibe-edit");
  if (sameHome(legacy, home)) return null;
  const ids = await projectIds(path.join(legacy, "projects")).catch(() => []);
  if (!ids.length) return null;
  return `Found ${ids.length} project(s) in ${legacy} from an older version. Bring them in with: vibe-edit migrate --from "${legacy}"`;
}
