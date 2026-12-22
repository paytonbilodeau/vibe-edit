import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CliCommand } from "./cli-ext.js";
import { compareVersions, ensureLauncher, launcherPath, launcherTarget, vibeEditCopy } from "./launcher.js";
import { type Paths, resolvePaths } from "./paths.js";
import { CLIENT_IDS, clientSkillsDir, installClientSkills } from "./setup-clients.js";
import { tempName, withLock, writeNew } from "./setup-files.js";
import { mediaTool } from "./toolchain.js";
import { recordWeeklyCheck } from "./update-schedule.js";

const execute = promisify(execFile);
const upstream = "paytonbilodeau/vibe-edit";
const archive = "vibe-edit-runtime.tar.gz";
const limit = 64 * 1024 * 1024;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const digestPattern = /^[0-9a-f]{64}$/;
const stable = /^v\d+\.\d+\.\d+$/;
const receiptPath = (p: Paths) => path.join(p.home, "installed-release.json");
type Additions = Record<string, string[]>;
type Install = { schema: 1; additions?: Additions; clients: string[]; destinations?: Record<string, string>; active: string; previous?: string; previousManifest?: string };
type Release = { tag: string; digest: string; size: number };
type Fetch = typeof globalThis.fetch;

async function get(url: string, max: number, request: Fetch): Promise<Buffer> {
  const response = await request(url, { signal: AbortSignal.timeout(max > 1_000_000 ? 180_000 : 20_000),
    headers: { "User-Agent": "vibe-edit-updater" }, credentials: "omit" });
  if (!response.ok || !response.body) throw Error("GitHub returned " + response.status + ". Retry the update later.");
  if (response.url && !/^https:\/\/(api\.github\.com|github\.com|raw\.githubusercontent\.com|release-assets\.githubusercontent\.com|objects\.githubusercontent\.com)\//.test(response.url)) {
    await response.body.cancel();
    throw Error("Unrecognized release host.");
  }
  const chunks: Buffer[] = [];
  const reader = response.body.getReader();
  let bytes = 0;
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.length;
    if (bytes > max) {
      await reader.cancel();
      throw Error("Release response is larger than expected.");
    }
    chunks.push(Buffer.from(item.value));
  }
  return Buffer.concat(chunks);
}

export async function releaseInfo(request: Fetch): Promise<Release> {
  const latest = JSON.parse((await get("https://api.github.com/repos/" + upstream + "/releases/latest", 512_000, request)).toString());
  const tag = latest.tag_name;
  if (latest.draft !== false || latest.prerelease !== false || typeof tag !== "string" || !stable.test(tag)) {
    throw Error("The latest release is not a stable Vibe Edit version.");
  }
  const asset = latest.assets?.find((a: { name: string }) => a.name === archive);
  const digest = String(asset?.digest ?? "").replace(/^sha256:/, "");
  if (!asset || !digestPattern.test(digest) || asset.digest !== "sha256:" + digest ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > limit) {
    throw Error("The stable agent runtime or its checksum is missing. Existing installation unchanged.");
  }
  // Require the exact pin reviewed in the tagged source as well as the release asset digest.
  const installer = (await get("https://raw.githubusercontent.com/" + upstream + "/" + tag + "/scripts/install.sh", 128_000, request)).toString();
  if (/^ARCHIVE_SHA256="([0-9a-f]{64})"$/m.exec(installer)?.[1] !== digest || /^RELEASE="([^"]+)"$/m.exec(installer)?.[1] !== tag) {
    throw Error("The published file and the tagged installer disagree. Update stopped.");
  }
  return { tag, size: asset.size, digest };
}

async function loadInstall(paths: Paths): Promise<Install | undefined> {
  const raw = await fs.readFile(receiptPath(paths), "utf8").catch(err => {
    if (err.code !== "ENOENT") throw err;
    return null;
  });
  if (raw === null) return;
  const value = JSON.parse(raw);
  if (value?.schema !== 1 || typeof value.active !== "string" || !Array.isArray(value.clients) ||
      !value.clients.every((id: string) => CLIENT_IDS.some(x => x === id))) throw Error("Invalid installation receipt. Run setup again.");
  return value;
}

async function saveInstall(paths: Paths, state: Install) {
  const dest = receiptPath(paths), tmp = tempName(dest, "update");
  await writeNew(tmp, JSON.stringify(state) + "\n");
  try { await fs.rename(tmp, dest); } finally { await fs.rm(tmp, { force: true }); }
}

async function locked<T>(p: Paths, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(p.home, { recursive: true });
  const result = await withLock(path.join(p.home, ".release-update.lock"), { busy: "A Vibe Edit update is in progress. Retry later." }, fn);
  return result.value;
}

type Registration = { client?: string; installed?: string[]; dir?: string };

/** Never infer the profile to update from a later session's configuration environment. */
async function destination(p: Paths, id: string, reported?: string) {
  const client = CLIENT_IDS.find(x => x === id);
  const folder = client && clientSkillsDir(client, p);
  if (!folder || (reported && path.resolve(reported) !== path.resolve(folder))) return;
  try {
    if (!(await fs.lstat(folder)).isDirectory()) return;
    return sha(Buffer.from(path.resolve(folder) + "\0" + await fs.realpath(folder)));
  } catch { return; }
}

/** Activation and its rollback receipt share the same lock as weekly updates. */
export async function activateInstall(paths: Paths, configure: () => Registration) {
  return locked(paths, async () => {
    const before = await loadInstall(paths);
    const launcher = launcherPath(paths);
    const original = await fs.readFile(launcher).catch(err => {
      if (err.code !== "ENOENT") throw err;
      return undefined;
    });
    const clients = new Set(before?.clients ?? []);
    const destinations = { ...before?.destinations };
    const same = before?.active === paths.repoRoot;
    const additions: Additions = same ? { ...before.additions } : {};
    let history: Pick<Install, "previous" | "previousManifest"> = {};
    if (same) history = { previous: before.previous, previousManifest: before.previousManifest };
    else if (before && path.dirname(before.active) === path.dirname(paths.repoRoot)) {
      const previousManifest = await verifyTree(before.active).catch(() => null);
      if (previousManifest) history = { previous: before.active, previousManifest };
    }
    let registration: Registration = {};
    try {
      registration = configure();
      const { client, dir, installed } = registration;
      const identity = client && await destination(paths, client, dir);
      if (client && identity) {
        clients.add(client);
        if (destinations[client] !== identity) delete additions[client];
        destinations[client] = identity;
        if (history.previous && installed?.length) {
          additions[client] = [...new Set([...(additions[client] ?? []), ...installed])];
        }
      }
      await saveInstall(paths, { schema: 1, active: paths.repoRoot, clients: [...clients], destinations,
        ...history, additions: Object.keys(additions).length ? additions : undefined });
    } catch (error) {
      if (await launcherTarget(launcher) === paths.cliPath) {
        if (original) {
          const restore = tempName(launcher, "restore");
          await writeNew(restore, original, 0o755);
          await fs.rename(restore, launcher);
        } else await fs.rm(launcher, { force: true });
      }
      if (!same && history.previous && registration.client && registration.installed &&
          await destination(paths, registration.client, registration.dir) === destinations[registration.client]) {
        const prior = resolvePaths({ repoRoot: history.previous, home: paths.home, userHome: paths.userHome });
        await refreshSkills(prior, [registration.client], false, paths, { [registration.client]: registration.installed }, destinations);
      }
      throw error;
    }
    return recordWeeklyCheck(paths).then(() => true, () => false);
  });
}

export function rememberInstall(paths: Paths, client?: string) {
  return activateInstall(paths, () => ({ client }));
}

async function verifyTree(root: string, expectedManifest?: string) {
  const manifestFile = path.join(root, "manifest.json");
  if (!(await fs.lstat(root)).isDirectory() || !(await fs.lstat(manifestFile)).isFile()) {
    throw Error("Invalid release folder or manifest.");
  }
  const manifest = await fs.readFile(manifestFile);
  if (expectedManifest && sha(manifest) !== expectedManifest) throw Error("The previous release manifest changed.");
  const files: Record<string, string> = JSON.parse(manifest.toString());
  for (const file of ["packages/server/dist/cli.js", "package.json", "engine/cut_engine.py", "skills/vibe-edit/SKILL.md"]) {
    if (!files[file]) throw Error("Incomplete runtime. Missing " + file);
  }
  let count = 0;
  async function check(folder: string, prefix: string) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const file = prefix + entry.name, local = path.join(folder, entry.name);
      if (entry.isDirectory()) await check(local, file + "/");
      else if (!entry.isFile()) throw Error("Preserved a modified or incomplete runtime. Check " + file);
      else if (file !== "manifest.json" && entry.name !== ".DS_Store") {
        if (!Object.hasOwn(files, file) || !digestPattern.test(files[file]) ||
            sha(await fs.readFile(local)) !== files[file]) throw Error("Preserved a modified or incomplete runtime. Check " + file);
        count++;
      }
    }
  }
  await check(root, "");
  if (count !== Object.keys(files).length) throw Error("Preserved a modified or incomplete runtime. Run setup to repair it.");
  return sha(manifest);
}

/** A smoke test inherits the old launcher's PATH. A fresh AI session will not. */
async function preparePrivateTools(previous: Paths, next: Paths, release?: Release) {
  const platform = process.platform + "-" + process.arch;
  const pins = async (p: Paths) =>
    JSON.parse(await fs.readFile(path.join(p.repoRoot, "scripts/prerequisites.json"), "utf8"))[platform] ?? {};
  const old = await pins(previous), fresh = await pins(next);
  const root = path.resolve(next.repoRoot, "../..");
  const required: string[] = [];
  for (const name of ["python", "ffmpeg"]) {
    const source = old[name]?.sha256, target = fresh[name]?.sha256;
    if (!digestPattern.test(source) || source === target) continue;
    const bin = (pin: string) => path.join(root, "tools", name + "-" + pin.slice(0, 16),
      process.platform === "win32" && name === "python" ? "" : "bin");
    const present = (folder: string) => fs.lstat(folder).then(s => s.isDirectory(), () => false);
    if (!await present(bin(source))) continue;
    if (!digestPattern.test(target)) throw Error("The new release lacks a required private " + name + " runtime.");
    if (await present(bin(target))) continue;
    if (!release) throw Error("The previous private " + name + " runtime is missing. Run setup again.");
    required.push(name);
  }
  if (required.length && release) {
    await execute(process.execPath, [path.join(next.repoRoot, "scripts/bootstrap.mjs"), root, release.digest, release.tag,
      "--prepare-private", ...required], { cwd: root, timeout: 1_800_000, windowsHide: true });
  }
}

async function smoke(paths: Paths, previous: Paths, version: string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-edit-check-"));
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home, VIBE_EDIT_USER_HOME: home, VIBE_EDIT_HOME: path.join(home, "library"),
      VIBE_EDIT_REPO: paths.repoRoot, VIBE_EDIT_APP_DATA: path.join(home, "data"), VIBE_EDIT_PYTHON: previous.python,
      VIBE_EDIT_URL: "", VIBE_EDIT_NO_BROWSER: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1",
      XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".local", "share"), LOCALAPPDATA: path.join(home, "local"), APPDATA: path.join(home, "roaming"),
      VIBE_FFMPEG: mediaTool("ffmpeg"), VIBE_FFPROBE: mediaTool("ffprobe") };
    const cli = async (...argv: string[]) => (await execute(process.execPath, [paths.cliPath, ...argv],
      { env, cwd: home, timeout: 120_000, maxBuffer: 12_000_000, windowsHide: true })).stdout;
    if ((await cli("--version")).trim() !== version) throw Error("The candidate reported the wrong version.");
    const list = JSON.parse(await cli("tools", "--json")).tools;
    for (const tool of ["vibe_make", "vibe_import_feedback", "vibe_package_create", "vibe_get_project", "vibe_study_reference"]) {
      if (!list.some((t: {name: string}) => t.name === tool)) throw Error("Missing " + tool);
    }
    const sample = JSON.parse(await cli("setup", "--basic", "--client", "cli", "--skip-installs", "--confirm", "--json"));
    if (!sample.ok || !sample.basicVerified || !sample.sample?.outputPath || !(await fs.stat(sample.sample.outputPath)).size) {
      throw Error("The new version could not complete a local sample. Your active version is unchanged.");
    }
  } finally { await fs.rm(home, { recursive: true, force: true }); }
}

async function refreshSkills(paths: Paths, clients: string[], dryRun: boolean, from: Paths, additions?: Additions, destinations: Record<string, string> = {}) {
  const manifest = JSON.parse(await fs.readFile(path.join(from.repoRoot, "manifest.json"), "utf8"));
  const summary = [];
  for (const id of clients) {
    const identity = await destination(paths, id);
    if (!identity || destinations[id] !== identity) {
      summary.push({ client: id, installed: [], retired: [], updated: [], kept: [], backups: [],
        skipped: "The registered skills folder is missing or belongs to another profile. Run setup from the original host." });
      continue;
    }
    const rollbackAdditions: Record<string, string> = {};
    for (const name of additions?.[id] ?? []) {
      const hash = manifest["skills/" + name + "/SKILL.md"];
      if (!hash || !digestPattern.test(hash)) throw Error("Invalid skill receipt for rollback.");
      rollbackAdditions[name] = hash;
    }
    const res = await installClientSkills(paths, { target: id, set: "all", dryRun, rollbackAdditions });
    if (!res.ok) throw Error(res.message);
    for (const dir of res.results) {
      summary.push({ client: id, installed: dir.installed, retired: dir.retired, updated: dir.updated, kept: dir.kept, backups: dir.backups });
    }
  }
  return summary;
}

export async function updateRelease(paths: Paths, action: "check" | "apply" | "rollback", request: Fetch = fetch) {
  const current = vibeEditCopy(paths.cliPath)?.version;
  if (!current) throw Error("Cannot identify this Vibe Edit version.");
  return locked(paths, async () => {
    const release = action === "rollback" ? undefined : await releaseInfo(request);
    if (release && (action === "check" || compareVersions(release.tag, current) <= 0)) {
      const available = compareVersions(release.tag, current) > 0;
      const recorded = !available && await recordWeeklyCheck(paths).then(() => true, () => false);
      return { ok: true, status: available ? "available" : "current", current, recorded, latest: release.tag.slice(1) };
    }
    const installed = await loadInstall(paths);
    const parent = path.dirname(paths.repoRoot);
    const launcher = launcherPath(paths);
    const isActive = async () => await launcherTarget(launcher) === paths.cliPath;
    if (!installed || installed.active !== paths.repoRoot || path.basename(parent) !== "releases" ||
        !/^[a-f0-9]{64}(-repair-[\w-]+)?$/.test(path.basename(paths.repoRoot)) || !await isActive()) {
      throw Error("Use the current Vibe Edit launcher. For a source checkout, run the official setup first.");
    }
    const previousManifest = await verifyTree(paths.repoRoot);
    let target: string, version: string;
    if (release) {
      const body = await get("https://github.com/" + upstream + "/releases/download/" + release.tag + "/" + archive, release.size, request);
      if (body.length !== release.size || sha(body) !== release.digest) throw Error("Release checksum mismatch. Nothing was switched.");
      const tmp = await fs.mkdtemp(path.join(parent, ".candidate-"));
      try {
        const bundle = path.join(tmp, archive);
        await writeNew(bundle, body);
        const stage = path.join(tmp, "runtime");
        await fs.mkdir(stage);
        await execute("tar", ["-xzf", bundle, "-C", stage], { timeout: 60_000, windowsHide: true });
        const manifest = await verifyTree(stage);
        target = path.join(parent, release.digest);
        const existing = await fs.lstat(target).catch(err => { if (err.code !== "ENOENT") throw err; return null; });
        if (existing) {
          if (!existing.isDirectory()) throw Error("The release folder is not a directory.");
          await verifyTree(target, manifest);
        } else await fs.rename(stage, target);
      } finally { await fs.rm(tmp, { recursive: true, force: true }); }
      version = release.tag.slice(1);
    } else {
      if (!installed.previous || path.dirname(installed.previous) !== parent || !installed.previousManifest ||
          !(await fs.lstat(installed.previous)).isDirectory()) throw Error("There is no verified previous release to restore.");
      target = installed.previous;
      await verifyTree(target, installed.previousManifest);
      version = JSON.parse(await fs.readFile(path.join(target, "package.json"), "utf8")).version;
    }
    const next = resolvePaths({ repoRoot: target, home: paths.home, userHome: paths.userHome });
    await preparePrivateTools(paths, next, release);
    await smoke(next, paths, version);
    const undo = release ? undefined : installed.additions;
    const planned = await refreshSkills(next, installed.clients, true, paths, undo, installed.destinations);
    const additions = (ops: typeof planned) => {
      const entries = ops.filter(s => s.installed.length).map(s => [s.client, s.installed] as const);
      return entries.length ? Object.fromEntries(entries) : undefined;
    };
    if (!await isActive()) throw Error("The active installation changed. Retry with the current launcher.");
    const original = await fs.readFile(launcher);
    let skills;
    try {
      skills = await refreshSkills(next, installed.clients, false, paths, undo, installed.destinations);
      await ensureLauncher(next);
      await saveInstall(next, { schema: 1, additions: additions(skills), clients: installed.clients, destinations: installed.destinations, active: target, previous: paths.repoRoot, previousManifest });
    } catch (err) {
      const restore = tempName(launcher, randomUUID());
      if (await launcherTarget(launcher) === next.cliPath) {
        await writeNew(restore, original, 0o755);
        await fs.rename(restore, launcher);
      }
      await refreshSkills(paths, installed.clients, false, next, additions(skills ?? planned), installed.destinations);
      throw err;
    }
    const recorded = await recordWeeklyCheck(paths).then(() => true, () => false);
    return { ok: true, status: release ? "updated" : "restored", previous: current, current: version, launcher, skills, recorded,
      next: "Use the launcher immediately. Reconnect MCP after active work finishes to pick up new tools." };
  });
}

export const UPDATE_COMMANDS: Record<string, CliCommand> = {
  update: {
    usage: "update [--apply | --rollback] [--json]        check the stable release, verify and apply, or restore the previous release",
    run: async (args, ctx) => {
      if (args.some(a => !["--apply", "--rollback", "--json"].includes(a)) || (args.includes("--apply") && args.includes("--rollback"))) {
        throw Error("Use update, update --apply or update --rollback.");
      }
      const result = await updateRelease(ctx.paths, args.includes("--apply") ? "apply" : args.includes("--rollback") ? "rollback" : "check");
      console.log(JSON.stringify(result, null, ctx.asJson ? 0 : 2));
    },
  },
};
