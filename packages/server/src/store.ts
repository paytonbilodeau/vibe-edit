import { runEngine } from "./engine.js";
import { NotFoundError } from "./errors.js";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CutRange, FeedbackNote, ProjectConfig, ProjectState, QAReport, VersionRecord } from "@vibe-edit/shared";
import mediaExtensions from "./media-extensions.json" with { type: "json" };
import { probeMedia } from "./media.js";
import { pruneJoinDismissals } from "./review-dismiss.js";
import type { Paths } from "./paths.js";
import { context, Preferences, type LocalNote, type PreferenceProject, type Scope } from "./preferences.js";
import { discardEvidence } from "./learning.js";

export function nextStep(qa?: QAReport): string | undefined {
  if (!qa || qa.passed) return;
  const first = qa.failures?.[0] ?? qa.notes[0] ?? "";
  if (/caption timing/i.test(first)) return "Align the captions with the voice and render again.";
  if (/safe zone/i.test(first)) return "Move the title or caption inside the safe zone in Edits.";
  if (/true peak|loudness/i.test(first)) return "Adjust the mix to the project loudness target and render again.";
  if (/no audio|silent/i.test(first)) return "Check for muted clips in Edits and render again.";
  if (/drift|sync|offset/i.test(first)) return "Check picture and sound against the locked master.";
  if (/blank|black|transparent|flat colou?r/i.test(first)) return "Check the first frame and any overlays in Edits.";
  if (/flash|short shot/i.test(first)) return "Lengthen or remove the short shot and render again.";
  return "Open Edits, check the flagged part and render again.";
}

export const DEFAULT_CONFIG: ProjectConfig = {
  language: "auto",
  micProfile: "no_mic",
  cutLevel: "balanced",
  colorGrade: "light",
  aspectRatio: "16:9",
  customLutPath: null,
  colorPreset: null,
  colorLook: null,
  fromLog: null,
  targetLufs: -16,
  autoRetakes: true,
  removeFillers: false,
  joinFadeMs: 5,
  useAuphonicIfConfigured: false,
  preferredEngine: "hyperframes",
  preferredAgent: "manual",
  activeStyleId: "",
  spokenMarkers: ["cut cut", "full stop restart"],
};

export async function sourceIdentity(file: string) {
  const { size, mtimeMs } = await fs.stat(file);
  return { size, mtimeMs };
}

export async function sourceChanged(p: ProjectState): Promise<boolean> {
  if (!p.sourceIdentity) return false;
  const current = await sourceIdentity(p.sourceVideoPath).catch(() => null);
  return !isDeepStrictEqual(p.sourceIdentity, current);
}

export const SOURCE_CHANGED = "The source file changed. Run the first cut again to use the new recording, or keep the old cut and play its saved version.";

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file).on("data", (d) => hash.update(d)).on("end", () => resolve()).on("error", reject);
  });
  return hash.digest("hex");
}

async function syncDirectory(dir: string): Promise<void> {
  // Node cannot open a directory handle for flushing on Windows.
  if (process.platform === "win32") return;
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } catch (err) {
    if (!["EINVAL", "ENOTSUP"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
  } finally {
    await handle.close();
  }
}

async function writeAtomic(file: string, data: string): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, data, { flag: "wx", flush: true });
    await syncDirectory(dir);
    await fs.rename(tmp, file);
    await syncDirectory(dir);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}

export class DamagedProject extends Error {
  constructor(readonly id: string) {
    super(`Project ${id} is damaged. Restore project.json from a backup.`);
  }
}

/** Only the server needs the render inputs behind a version. Restores copy this with the video. */
export type StoredVersion = VersionRecord & {
  renderedPlan?: { mixId: string; revision: string; laterEffects: boolean; problems?: string[] };
};

type VersionSnapshot = Pick<ProjectState, "words" | "cutRanges" | "takeGroups" | "joinMetrics" | "audioMetrics" | "colorMetrics"> & {
  sourceIdentity?: ProjectState["sourceIdentity"];
  beats?: ProjectState["beats"];
  activeStyleId?: string;
};

function snapshotOf(p: ProjectState): VersionSnapshot {
  const { words, cutRanges, takeGroups, joinMetrics, audioMetrics, colorMetrics, beats } = p;
  return { words, cutRanges, takeGroups, joinMetrics, audioMetrics, colorMetrics, beats, sourceIdentity: p.sourceIdentity, activeStyleId: p.config.activeStyleId };
}

/** Older restores copied the title and hash but pointed parentId at the version they replaced. */
function hydrateVersions(p: ProjectState): void {
  const seen = new Map<string, VersionRecord>();
  for (const v of p.versions) {
    if (v.stage === "locked_master") v.baseMasterId = v.id;
    else if ((v.stage === "motion_draft" || v.stage === "final") && !v.baseMasterId) {
      const restored = /^Restore of (v\d+):/.exec(v.title);
      const source = seen.get(restored?.[1] ?? v.parentId ?? "");
      if (source && (!restored || (source.sha256 === v.sha256 && source.stage === v.stage))) {
        v.baseMasterId = source.baseMasterId;
      }
    }
    seen.set(v.id, v);
  }
  p.beats ??= [];
  const baseId = seen.get(p.activeVersionId ?? "")?.baseMasterId;
  if (p.cutLocked && seen.get(baseId ?? "")?.stage !== "locked_master") p.cutLocked = false;
}

export function lockedMaster(p: ProjectState): VersionRecord {
  const active = p.versions.find((v) => v.id === p.activeVersionId);
  const master = p.versions.find((v) => v.id === active?.baseMasterId && v.stage === "locked_master");
  if (!p.cutLocked || p.cutsPending || !master) throw new Error("Lock the current cut before rendering motion.");
  return master;
}

/** A long-running job must never commit to another branch or discard newer edits. */
export function assertEditCurrent(current: ProjectState, source: ProjectState): void {
  if (current.activeVersionId !== source.activeVersionId || !!current.cutsPending !== !!source.cutsPending ||
      current.config.activeStyleId !== source.config.activeStyleId ||
      current.config.targetLufs !== source.config.targetLufs || !isDeepStrictEqual(current.words, source.words) ||
      !isDeepStrictEqual(current.cutRanges, source.cutRanges) || !isDeepStrictEqual(current.beats, source.beats)) {
    throw new Error("The edit changed while this job was running. Review the current version and try again.");
  }
}

/**
 * File-backed project store under <home>/projects/<id>/.
 *   project.json            ProjectState
 *   versions/objects/<sha>  content-addressed renders (never rewritten)
 *   versions/vN.json        version manifests
 *   annotations/<note>.png  drawn frame notes
 *   review-decisions.md     append-only decision log
 * Durable preferences live in <home>/preferences.json alongside legacy rules.md.
 */
export class ProjectStore extends EventEmitter {
  readonly damage = new Map<string, string>();
  private cache = new Map<string, ProjectState>();
  private locks = new Map<string, Promise<unknown>>();
  /** project.json identity (inode, size, mtime) when cached: another process may share this home. */
  private sigs = new Map<string, string>();

  readonly preferences: Preferences;

  constructor(readonly paths: Paths) {
    super();
    this.preferences = new Preferences(paths.home, writeAtomic);
  }

  dir(id: string): string {
    return path.join(this.paths.projectsDir, id);
  }

  mediaUrl(id: string, absPath: string): string {
    const rel = path.relative(this.dir(id), absPath);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) return `/api/projects/${id}/media/${rel.split(path.sep).map(encodeURIComponent).join("/")}`;
    return `/api/projects/${id}/media/source`;
  }

  async list(): Promise<ProjectState[]> {
    await fs.mkdir(this.paths.projectsDir, { recursive: true });
    const ids = await fs.readdir(this.paths.projectsDir);
    for (const id of this.damage.keys()) if (!ids.includes(id)) this.damage.delete(id);
    const out: ProjectState[] = [];
    for (const id of ids) {
      const p = await this.readForList(id);
      if (p) out.push(p);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private async sig(id: string): Promise<string | null> {
    try {
      const st = await fs.stat(path.join(this.dir(id), "project.json"));
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return null;
    }
  }

  async get(id: string): Promise<PreferenceProject | null> {
    const p = await this.getStored(id);
    return p && this.preferences.effective(p);
  }

  private async getStored(id: string): Promise<ProjectState | null> {
    if (!/^[\w-]+$/.test(id)) return null;
    const cached = this.cache.get(id);
    const sig = await this.sig(id);
    if (cached && sig === this.sigs.get(id)) return cached;
    const file = path.join(this.dir(id), "project.json");
    this.cache.delete(id);
    this.sigs.delete(id);
    this.damage.delete(id);
    if (!sig && !existsSync(file + ".bak")) return null;
    for (const candidate of [file, file + ".bak"]) {
      let p: ProjectState;
      try {
        p = JSON.parse(await fs.readFile(candidate, "utf8"));
        if (p.id !== id || !Array.isArray(p.words) || !Array.isArray(p.cutRanges) ||
            !Array.isArray(p.versions) || !p.config || typeof p.updatedAt !== "string") continue;
        hydrateVersions(p);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code && code !== "ENOENT") throw err;
        continue;
      }
      if (candidate !== file) this.damage.set(id, `Project ${id} loaded from project.json.bak. Check the last edit before saving.`);
      this.cache.set(id, p);
      if (sig) this.sigs.set(id, sig);
      return p;
    }
    const error = new DamagedProject(id);
    this.damage.set(id, error.message);
    throw error;
  }

  private async readForList(id: string) {
    try {
      return await this.getStored(id);
    } catch (err) {
      if (err instanceof DamagedProject) return null;
      throw err;
    }
  }

  /**
   * Pick up projects another process created, changed or deleted in this home and emit
   * "project" / "delete" so open Studios refresh. The first call only primes the cache.
   */
  async refresh(emit = true): Promise<void> {
    const ids = existsSync(this.paths.projectsDir) ? await fs.readdir(this.paths.projectsDir) : [];
    for (const id of ids) {
      const before = this.cache.get(id);
      const p = await this.readForList(id);
      if (emit && before && !p && !this.damage.has(id)) this.emit("delete", id);
      if (emit && p && p !== before) this.emit("project", p);
    }
    for (const id of [...this.cache.keys()]) {
      if (ids.includes(id)) continue;
      this.cache.delete(id);
      this.sigs.delete(id);
      if (emit) this.emit("delete", id);
    }
  }

  /** Keep the last input check and publication together, including exports with no project changes. */
  async withProjectLock<T>(id: string, fn: (p: ProjectState) => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const p = structuredClone(await this.getStored(id));
      if (!p) throw new NotFoundError(`project ${id} not found`);
      return fn(p);
    });
    this.locks.set(id, next);
    return next;
  }

  async update(id: string, fn: (p: ProjectState) => void | Promise<void>): Promise<ProjectState> {
    return this.withProjectLock(id, async (p) => {
      const originalPath = p.sourceVideoPath;
      const words = p.words;
      const active = p.activeVersionId;
      const cut = p.cutRanges;
      await fn(p);
      if (originalPath !== p.sourceVideoPath) p.sourceIdentity = await sourceIdentity(p.sourceVideoPath);
      if (p.cutRanges !== cut && p.reviewDismissals?.some((d) => d.kind === "join")) {
        // A dismissed join that left the cut is checked again if a later cut makes it again.
        const base = p.cutsPending ? (await this.readSide<{ ranges?: CutRange[] }>(id, "pending-base.json", {})).ranges : undefined;
        p.reviewDismissals = pruneJoinDismissals(p.reviewDismissals, p.cutRanges, base);
      }
      if (p.words !== words && active === p.activeVersionId && p.sourceDurationSec > 0 &&
          p.words.some(w => w.end > p.sourceDurationSec + 0.001)) {
        throw new Error("Transcript times exceed the recording. Choose an earlier end time.");
      }
      p.updatedAt = new Date().toISOString();
      const file = path.join(this.dir(id), "project.json");
      // Only rotate a successfully loaded project. A recovery must preserve the good backup.
      const previous = this.cache.get(id);
      if (previous && !this.damage.has(id)) await writeAtomic(file + ".bak", JSON.stringify(previous));
      p.schemaVersion ??= 1;
      await writeAtomic(file, JSON.stringify(p, null, 2));
      this.damage.delete(id);
      this.cache.set(id, p);
      this.sigs.set(id, (await this.sig(id)) ?? "");
      this.emit("project", p);
      return p;
    });
  }

  async create(input: { name: string; sourceVideoPath: string; audioPath?: string; audioTrack?: number; ownedUpload?: boolean; config?: Partial<ProjectConfig> }): Promise<ProjectState> {
    let source = path.resolve(input.sourceVideoPath);
    if (!existsSync(source)) throw new Error(`source file does not exist: ${source}`);
    const label = input.name || path.basename(source);
    const ext = path.extname(label);
    const name = (mediaExtensions.includes(ext.slice(1).toLowerCase()) ? label.slice(0, -ext.length) : label) || "Project";
    const id = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "project"}-${randomUUID().slice(0, 8)}`;
    let audioSync: ProjectState["audioSync"];
    if (input.audioPath !== undefined || input.audioTrack !== undefined) {
      await fs.mkdir(this.paths.projectsDir, { recursive: true });
      const folder = this.dir(id);
      await fs.mkdir(folder);
      try {
        const args = [source, folder, "--track", String(input.audioTrack ?? 0)];
        if (input.audioPath) args.push("--mic", path.resolve(input.audioPath));
        const prepared = await runEngine<Pick<ProjectState, "sourceVideoPath" | "audioSync">>(
          this.paths, "mic_source", args);
        source = prepared.sourceVideoPath;
        audioSync = prepared.audioSync;
      } catch (error) {
        await fs.rm(folder, { recursive: true, force: true });
        throw error;
      }
    }
    const identity = await sourceIdentity(source);
    const info = await probeMedia(source);
    if (!info.hasAudio && !info.hasVideo) throw new Error("source has no audio or video streams");
    const now = new Date().toISOString();
    const project: ProjectState = {
      audioTrack: input.audioTrack, audioSync,
      schemaVersion: 1,
      id,
      name,
      workspaceDir: this.dir(id),
      sourceVideoPath: source,
      sourceIdentity: identity,
      ...(input.ownedUpload ? { ownedUpload: path.basename(source) } : {}),
      sourceVideoUrl: `/api/projects/${id}/media/source`,
      sourceDurationSec: info.durationSec,
      sourceFps: info.fps,
      sourceWidth: info.width,
      sourceHeight: info.height,
      config: { ...DEFAULT_CONFIG, ...(input.config ?? {}) },
      currentTab: "submit",
      cutLocked: false,
      words: [],
      cutRanges: [],
      takeGroups: [],
      versions: [],
      activeVersionId: null,
      notes: [],
      beats: [],
      rules: [],
      createdAt: now,
      updatedAt: now,
    };
    await fs.mkdir(path.join(this.dir(id), "versions", "objects"), { recursive: true });
    const file = path.join(this.dir(id), "project.json");
    await writeAtomic(file, JSON.stringify(project, null, 2));
    await writeAtomic(file + ".bak", JSON.stringify(project));
    this.cache.set(id, project);
    this.sigs.set(id, (await this.sig(id)) ?? "");
    await this.logDecision(id, `Project created from ${path.basename(source)}`);
    this.emit("project", project);
    return this.preferences.effective(project);
  }

  async delete(id: string): Promise<boolean> {
    if (!/^[\w-]+$/.test(id)) return false;
    const p = await this.get(id);
    if (!p) return false;
    const uploads = path.join(this.paths.home, "uploads");
    const owned = p.ownedUpload && /^[a-f0-9-]{36}\.[a-z0-9]+$/.test(p.ownedUpload)
      ? path.join(uploads, p.ownedUpload) : undefined;
    let removeUpload = false;
    if (owned && owned === p.sourceVideoPath && p.sourceIdentity && !(await sourceChanged(p))
        && (await fs.lstat(uploads)).isDirectory() && (await fs.lstat(owned)).isFile()) {
      const others = await this.list();
      removeUpload = !this.damage.size && !others.some((other) => other.id !== id &&
        (other.sourceVideoPath === owned || other.assets?.some((asset) => asset.path === owned)));
    }
    await fs.rm(this.dir(id), { recursive: true, force: true });
    if (removeUpload && owned) await fs.unlink(owned);
    this.cache.delete(id);
    this.sigs.delete(id);
    this.locks.delete(id);
    this.damage.delete(id);
    this.emit("delete", id);
    return true;
  }

  /** Store a render content-addressed and append a version record. */
  async addVersion(
    id: string,
    input: {
      filePath: string;
      stage: VersionRecord["stage"];
      title: string;
      prompt?: string;
      cutMap?: VersionRecord["cutMap"];
      resolvesNoteIds?: string[];
      qa?: QAReport;
      move?: boolean;
      cut?: Pick<ProjectState, "words" | "cutRanges" | "takeGroups" | "joinMetrics">;
      stem?: string;
      master?: Pick<ProjectState, "audioMetrics" | "colorMetrics"> & {
        config?: Partial<Pick<ProjectConfig, "micProfile" | "colorGrade" | "customLutPath" | "colorPreset" | "colorLook" | "fromLog" | "targetLufs">>;
      };
      sourceIdentity?: ProjectState["sourceIdentity"];
  beats?: ProjectState["beats"];
      source?: ProjectState;
      renderedPlan?: StoredVersion["renderedPlan"];
      assertCurrent?: (project: ProjectState) => void;
      onCommit?: (project: ProjectState, version: VersionRecord) => Promise<void>;
    },
  ): Promise<{ project: ProjectState; version: VersionRecord }> {
    const sha = await sha256File(input.filePath);
    const objDir = path.join(this.dir(id), "versions", "objects");
    await fs.mkdir(objDir, { recursive: true });
    const objPath = path.join(objDir, `${sha}${path.extname(input.filePath) || ".mp4"}`);
    const info = await probeMedia(input.filePath);
    let version!: StoredVersion;
    const project = await this.update(id, async (p) => {
      if (input.source) assertEditCurrent(p, input.source);
      input.assertCurrent?.(p);
      const versionId = `v${p.versions.length + 1}`;
      const isCut = input.stage === "first_cut" || input.stage === "raw";
      const isMaster = input.stage === "locked_master";
      const active: StoredVersion | undefined = p.versions.find(v => v.id === p.activeVersionId);
      // Motion uses the locked master directly. Chained effects and re-mastering use the active file.
      const base: StoredVersion | undefined = input.stage === "motion_draft" ? lockedMaster(p) : active;
      const inherited = isCut ? undefined : base?.renderedPlan;
      if (isMaster && p.cutsPending) throw new Error("Render the current cut before locking it.");
      version = {
        id: versionId,
        baseMasterId: isCut ? undefined : isMaster ? versionId : lockedMaster(p).id,
        parentId: p.activeVersionId,
        renderedPlan: input.renderedPlan ?? (inherited && { ...inherited, laterEffects: true }),
        stage: input.stage,
        title: input.title,
        prompt: input.prompt ?? "",
        videoPath: objPath,
        videoUrl: this.mediaUrl(id, objPath),
        durationSec: info.durationSec,
        fps: info.fps,
        width: info.width,
        height: info.height,
        sha256: sha,
        cutMap: input.cutMap ?? (isCut ? undefined : active?.cutMap),
        resolvesNoteIds: input.resolvesNoteIds ?? [],
        qa: input.qa,
        ...(input.qa && !input.qa.passed ? { nextStep: nextStep(input.qa), needsFix: input.qa.failures?.length ? input.qa.failures : ["QA check failed"] } : {}),
        createdAt: new Date().toISOString(),
      };
      // Check the snapshot before a stale render can leave an unreferenced video in history.
      if (!existsSync(objPath)) {
        if (input.move) await fs.rename(input.filePath, objPath).catch(() => fs.copyFile(input.filePath, objPath));
        else await fs.copyFile(input.filePath, objPath, fs.constants.COPYFILE_FICLONE);
      }
      await input.onCommit?.(p, version);
      if (isCut) {
        p.words = input.cut?.words ?? [];
        p.cutRanges = input.cut?.cutRanges ?? [];
        p.takeGroups = input.cut?.takeGroups ?? [];
        p.joinMetrics = input.cut?.joinMetrics;
        p.audioMetrics = undefined;
        p.colorMetrics = undefined;
        p.beats = [];
        p.cutsPending = false;
        p.cutLocked = false;
        p.currentTab = input.stage === "raw" ? "submit" : "review";
        await this.writeSide(id, "cut_result.json", {
          words: p.words, cutRanges: p.cutRanges, takeGroups: p.takeGroups, removedSpans: version.cutMap?.removedSpans ?? [],
        });
        if (input.stem) {
          const stems = await this.readSide<Record<string, string>>(id, "stems.json", {});
          await this.writeSide(id, "stems.json", { ...stems, [version.id]: input.stem });
        }
      } else if (isMaster) {
        Object.assign(p.config, input.master?.config);
        p.audioMetrics = input.master?.audioMetrics ?? input.qa?.audioMetrics;
        p.colorMetrics = input.master?.colorMetrics;
        p.beats = [];
        p.cutLocked = true;
        p.currentTab = "motion";
      } else if (input.beats) {
        p.beats = input.beats;
      }
      await this.writeSide(id, `versions/${version.id}.cuts.json`, snapshotOf(p));
      p.versions.push(version);
      p.activeVersionId = version.id;
      for (const n of p.notes) if (version.resolvesNoteIds.includes(n.id)) n.resolvedInVersion = version.id;
      await writeAtomic(path.join(this.dir(id), "versions", `${version.id}.json`), JSON.stringify(version, null, 2));
    });
    await this.logDecision(id, `${version.id} (${version.stage}): ${version.title} [sha256 ${sha.slice(0, 12)}]`);
    return { project, version };
  }

  /** Non-destructive restore: verify the object's checksum, then point a new vN at the same bytes. */
  async restore(id: string, versionId: string): Promise<ProjectState> {
    const p = await this.get(id);
    const v = p?.versions.find((x) => x.id === versionId);
    if (!p || !v) throw new NotFoundError(`version ${versionId} not found`);
    const sha = await sha256File(v.videoPath);
    if (sha !== v.sha256) throw new Error(`checksum mismatch for ${versionId}; object was modified`);
    const project = await this.update(id, async (proj) => {
      const nv: VersionRecord = {
        ...v,
        id: `v${proj.versions.length + 1}`,
        parentId: proj.activeVersionId,
        title: `Restore of ${v.id}: ${v.title}`,
        prompt: "",
        resolvesNoteIds: [],
        createdAt: new Date().toISOString(),
      };
      if (nv.stage === "locked_master") nv.baseMasterId = nv.id;
      const snapshot = await this.readSide<VersionSnapshot | null>(id, `versions/${v.id}.cuts.json`, null);
      if (!snapshot && proj.cutsPending) {
        throw new Error("Render or reset the pending edits before restoring a legacy version.");
      }
      // Legacy snapshots omitted motion and mastering. Never borrow them from the version being left.
      if (snapshot?.sourceIdentity) proj.sourceIdentity = snapshot.sourceIdentity;
      proj.words = snapshot?.words ?? [];
      proj.cutRanges = snapshot?.cutRanges ?? [];
      proj.takeGroups = snapshot?.takeGroups ?? [];
      proj.joinMetrics = snapshot?.joinMetrics;
      proj.audioMetrics = snapshot?.audioMetrics ?? v.qa?.audioMetrics;
      proj.colorMetrics = snapshot?.colorMetrics;
      proj.beats = snapshot?.beats ?? [];
      if (snapshot?.activeStyleId !== undefined) proj.config.activeStyleId = snapshot.activeStyleId;
      proj.cutsPending = false;
      await this.writeSide(id, `versions/${nv.id}.cuts.json`, snapshotOf(proj));
      await this.writeSide(id, "cut_result.json", {
        words: proj.words, cutRanges: proj.cutRanges, removedSpans: nv.cutMap?.removedSpans ?? [],
      });
      const stems = await this.readSide<Record<string, string>>(id, "stems.json", {});
      if (stems[v.id]) await this.writeSide(id, "stems.json", { ...stems, [nv.id]: stems[v.id] });
      proj.versions.push(nv);
      proj.activeVersionId = nv.id;
      proj.cutLocked = proj.versions.some((x) => x.id === nv.baseMasterId && x.stage === "locked_master");
      proj.currentTab = proj.cutLocked ? "motion" : nv.stage === "raw" ? "submit" : "review";
      await writeAtomic(path.join(this.dir(id), "versions", `${nv.id}.json`), JSON.stringify(nv, null, 2));
    });
    await this.logDecision(id, `Restored ${versionId} as ${project.activeVersionId}`);
    return project;
  }

  async saveAnnotation(id: string, noteId: string, dataUrl: string, allowPhotos = false): Promise<{ filePath: string; url: string }> {
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!m || (!allowPhotos && m[1] !== "png")) throw new Error("annotatedPngDataUrl must be a base64 PNG data URL");
    const bytes = Buffer.from(m[2], "base64");
    if (bytes.length > 25 * 1024 * 1024) throw new Error("Annotation image too large");
    if (m[1] === "png" && bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("not a PNG");
    if (m[1] === "jpeg" && bytes.subarray(0, 3).toString("hex") !== "ffd8ff") throw new Error("Invalid JPEG frame.");
    if (m[1] === "webp" && (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP"))
      throw new Error("Invalid WebP frame.");
    const filePath = path.join(this.dir(id), "annotations", `${noteId}.${m[1]}`);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, bytes);
    return { filePath, url: this.mediaUrl(id, filePath) };
  }

  async addNote(id: string, note: Omit<FeedbackNote, "id" | "createdAt"> & { oneOff?: boolean }, pngDataUrl?: string): Promise<FeedbackNote> {
    const full: LocalNote = { ...note, id: `n-${randomUUID().slice(0, 8)}`, createdAt: new Date().toISOString() };
    if (pngDataUrl) {
      const saved = await this.saveAnnotation(id, full.id, pngDataUrl);
      full.annotatedFramePath = saved.filePath;
      full.annotatedFrameUrl = saved.url;
    }
    await this.update(id, (p) => {
      full.localSource = context(p);
      p.notes.push(full);
    });
    await this.logDecision(id, `Note ${full.id} on ${full.versionId} @ ${full.timestampSec.toFixed(2)}s [${full.category}]: ${full.text}`);
    return full;
  }

  /** The note is the evidence. Promotion never rewrites its wording. */
  async promoteRule(id: string, rule?: string, sourceNoteId?: string, scope?: Scope) {
    const p = await this.update(id, async project => {
      const note: LocalNote | undefined = project.notes.find(n => n.id === sourceNoteId);
      if (sourceNoteId !== undefined && !note) throw new NotFoundError("Note not found.");
      const text = rule ?? (note?.bikeMethod?.invariantRule || note?.text || "");
      await this.preferences.promote(project, text, note, scope);
      if (note) {
        if (note.resolvedInVersion) await discardEvidence(this, id, note.id);
        note.promotedToRule = true;
      }
    });
    return this.preferences.effective(p);
  }

  async logDecision(id: string, line: string): Promise<void> {
    const file = path.join(this.dir(id), "review-decisions.md");
    if (!existsSync(file)) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "# Review decisions\n\n");
    }
    await fs.appendFile(file, `- ${new Date().toISOString()} ${line.replace(/\s+/g, " ").trim()}\n`);
  }

  /** Side files that are not part of ProjectState (e.g. lossless cut stems per version). */
  async readSide<T>(id: string, name: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.dir(id), name), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  async writeSide(id: string, name: string, data: unknown): Promise<void> {
    await writeAtomic(path.join(this.dir(id), name), JSON.stringify(data, null, 2));
  }
}
