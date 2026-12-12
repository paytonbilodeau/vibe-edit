import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { FeedbackNote, ProjectConfig, ProjectState, QAReport, VersionRecord } from "@vibe-edit/shared";
import { probeMedia } from "./media.js";
import type { Paths } from "./paths.js";

export const DEFAULT_CONFIG: ProjectConfig = {
  micProfile: "no_mic",
  cutLevel: "balanced",
  colorGrade: "light",
  aspectRatio: "16:9",
  customLutPath: null,
  useAuphonicIfConfigured: false,
  preferredEngine: "hyperframes",
  preferredAgent: "claude",
  activeStyleId: "",
  spokenMarkers: ["cut cut", "full stop restart"],
};

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file).on("data", (d) => hash.update(d)).on("end", () => resolve()).on("error", reject);
  });
  return hash.digest("hex");
}

async function writeAtomic(file: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * File-backed project store under <home>/projects/<id>/.
 *   project.json            ProjectState
 *   versions/objects/<sha>  content-addressed renders (never rewritten)
 *   versions/vN.json        version manifests
 *   annotations/<note>.png  drawn frame notes
 *   review-decisions.md     append-only decision log
 * Durable rules live in <home>/rules.md.
 */
export class ProjectStore extends EventEmitter {
  private cache = new Map<string, ProjectState>();
  private locks = new Map<string, Promise<unknown>>();

  constructor(readonly paths: Paths) {
    super();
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
    const out: ProjectState[] = [];
    for (const id of ids) {
      const p = await this.get(id);
      if (p) out.push(p);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string): Promise<ProjectState | null> {
    if (!/^[\w-]+$/.test(id)) return null;
    const cached = this.cache.get(id);
    if (cached) return cached;
    try {
      const p = JSON.parse(await fs.readFile(path.join(this.dir(id), "project.json"), "utf8")) as ProjectState;
      this.cache.set(id, p);
      return p;
    } catch {
      return null;
    }
  }

  /** Serialize writes per project: read-modify-write without lost updates. */
  async update(id: string, fn: (p: ProjectState) => void | Promise<void>): Promise<ProjectState> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(async () => {
      const p = structuredClone(await this.get(id));
      if (!p) throw new Error(`project ${id} not found`);
      await fn(p);
      p.updatedAt = new Date().toISOString();
      await writeAtomic(path.join(this.dir(id), "project.json"), JSON.stringify(p, null, 2));
      this.cache.set(id, p);
      this.emit("project", p);
      return p;
    });
    this.locks.set(id, next);
    return next;
  }

  async create(input: { name: string; sourceVideoPath: string; config?: Partial<ProjectConfig> }): Promise<ProjectState> {
    const source = path.resolve(input.sourceVideoPath);
    if (!existsSync(source)) throw new Error(`source file does not exist: ${source}`);
    const info = await probeMedia(source);
    if (!info.hasAudio && !info.hasVideo) throw new Error("source has no audio or video streams");
    const id = `${(input.name || "project").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "project"}-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const project: ProjectState = {
      id,
      name: input.name || path.basename(source),
      workspaceDir: this.dir(id),
      sourceVideoPath: source,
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
      versions: [],
      activeVersionId: null,
      notes: [],
      beats: [],
      rules: [],
      createdAt: now,
      updatedAt: now,
    };
    await fs.mkdir(path.join(this.dir(id), "versions", "objects"), { recursive: true });
    await writeAtomic(path.join(this.dir(id), "project.json"), JSON.stringify(project, null, 2));
    this.cache.set(id, project);
    await this.logDecision(id, `Project created from ${path.basename(source)}`);
    this.emit("project", project);
    return project;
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
      cut?: Pick<ProjectState, "words" | "cutRanges" | "joinMetrics">;
    },
  ): Promise<{ project: ProjectState; version: VersionRecord }> {
    const sha = await sha256File(input.filePath);
    const objDir = path.join(this.dir(id), "versions", "objects");
    await fs.mkdir(objDir, { recursive: true });
    const objPath = path.join(objDir, `${sha}${path.extname(input.filePath) || ".mp4"}`);
    if (!existsSync(objPath)) {
      if (input.move) await fs.rename(input.filePath, objPath).catch(() => fs.copyFile(input.filePath, objPath));
      else await fs.copyFile(input.filePath, objPath);
    }
    const info = await probeMedia(objPath);
    let version!: VersionRecord;
    const project = await this.update(id, async (p) => {
      version = {
        id: `v${p.versions.length + 1}`,
        parentId: p.activeVersionId,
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
        cutMap: input.cutMap ?? p.versions.find((v) => v.id === p.activeVersionId)?.cutMap,
        resolvesNoteIds: input.resolvesNoteIds ?? [],
        qa: input.qa,
        createdAt: new Date().toISOString(),
      };
      if (input.cut) {
        Object.assign(p, input.cut, { cutsPending: false, cutLocked: false, currentTab: "review" });
      }
      if (p.cutRanges.length) {
        await this.writeSide(id, `versions/${version.id}.cuts.json`, {
          words: p.words, cutRanges: p.cutRanges, joinMetrics: p.joinMetrics,
        });
      }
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
    if (!p || !v) throw new Error(`version ${versionId} not found`);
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
      const snapshot = await this.readSide<Pick<ProjectState, "words" | "cutRanges" | "joinMetrics"> | null>(
        id, `versions/${v.id}.cuts.json`, null);
      if (snapshot) {
        await this.writeSide(id, `versions/${nv.id}.cuts.json`, snapshot);
        proj.words = snapshot.words;
        proj.cutRanges = snapshot.cutRanges;
        proj.joinMetrics = snapshot.joinMetrics;
        proj.cutsPending = false;
      } else if (proj.cutsPending) {
        throw new Error("Render or reset the pending edits before restoring a legacy version.");
      }
      const stems = await this.readSide<Record<string, string>>(id, "stems.json", {});
      if (stems[v.id]) await this.writeSide(id, "stems.json", { ...stems, [nv.id]: stems[v.id] });
      proj.versions.push(nv);
      proj.activeVersionId = nv.id;
      proj.currentTab = nv.stage === "first_cut" ? "review" : nv.stage === "raw" ? "submit" : "motion";
      proj.cutLocked = nv.stage !== "first_cut" && nv.stage !== "raw";
      await writeAtomic(path.join(this.dir(id), "versions", `${nv.id}.json`), JSON.stringify(nv, null, 2));
    });
    await this.logDecision(id, `Restored ${versionId} as ${project.activeVersionId}`);
    return project;
  }

  async saveAnnotation(id: string, noteId: string, dataUrl: string): Promise<{ filePath: string; url: string }> {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!m) throw new Error("annotatedPngDataUrl must be a base64 PNG data URL");
    const bytes = Buffer.from(m[1], "base64");
    if (bytes.length > 25 * 1024 * 1024) throw new Error("annotation PNG too large");
    if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("not a PNG");
    const filePath = path.join(this.dir(id), "annotations", `${noteId}.png`);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, bytes);
    return { filePath, url: this.mediaUrl(id, filePath) };
  }

  async addNote(id: string, note: Omit<FeedbackNote, "id" | "createdAt">, pngDataUrl?: string): Promise<FeedbackNote> {
    const full: FeedbackNote = { ...note, id: `n-${randomUUID().slice(0, 8)}`, createdAt: new Date().toISOString() };
    if (pngDataUrl) {
      const saved = await this.saveAnnotation(id, full.id, pngDataUrl);
      full.annotatedFramePath = saved.filePath;
      full.annotatedFrameUrl = saved.url;
    }
    await this.update(id, (p) => {
      p.notes.push(full);
    });
    await this.logDecision(id, `Note ${full.id} on ${full.versionId} @ ${full.timestampSec.toFixed(2)}s [${full.category}]: ${full.text}`);
    return full;
  }

  /** Append a dated rule to the project and to the durable <home>/rules.md. */
  async promoteRule(id: string, rule: string, sourceNoteId?: string): Promise<void> {
    const date = today();
    await this.update(id, (p) => {
      p.rules.push({ id: `rule-${randomUUID().slice(0, 8)}`, date, rule, sourceNoteId });
    });
    const file = path.join(this.paths.home, "rules.md");
    await fs.mkdir(this.paths.home, { recursive: true });
    if (!existsSync(file)) await fs.writeFile(file, "# Vibe Edit rules\n\nDurable editing rules promoted from review notes.\n\n");
    await fs.appendFile(file, `- ${date}: ${rule.replace(/\s+/g, " ").trim()}${sourceNoteId ? ` (from ${sourceNoteId})` : ""}\n`);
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
