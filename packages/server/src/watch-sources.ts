import { NotFoundError } from "./errors.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { WatchFolderConfig } from "@vibe-edit/shared";
import type { ProjectStore } from "./store.js";
import { addAsset } from "./wf-sources.js";
import type { Ctx } from "./workflows.js";

/** Media a watch folder picks up. Captions, LUTs and documents are imported on purpose, not by watching. */
const WATCH_MEDIA = /\.(mp4|mov|m4v|mkv|webm|avi|mxf|mts|m2ts|wav|mp3|m4a|aac|flac|aif|aiff|ogg|opus|png|jpe?g|webp|gif|tiff?|heic|bmp)$/i;
const PARTIAL = /\.(part|crdownload|download|tmp|partial|ytdl)$/i;
const SIDE = "watch-folder.json";
const MAX_ERRORS = 20;

/** Scans of one project run one at a time, so the poller and a manual scan never import a file twice. */
const scanLocks = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (scanLocks.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  scanLocks.set(key, next);
  next.finally(() => {
    if (scanLocks.get(key) === next) scanLocks.delete(key);
  }).catch(() => undefined);
  return next;
}

interface Seen {
  size: number;
  mtimeMs: number;
  assetId?: string;
  error?: string;
  at: string;
}

interface WatchSide {
  path: string;
  files: Record<string, Seen>;
}

export interface WatchStatus {
  projectId: string;
  config: WatchFolderConfig | null;
  running: boolean;
  intervalMs: number;
  lastScanAt: string | null;
  folderMissing: boolean;
  waiting: string[];
  imported: number;
  recent: Array<{ file: string; assetId?: string; error?: string; at: string }>;
  errors: string[];
}

interface Live {
  timer?: NodeJS.Timeout;
  busy: boolean;
  pending: Map<string, { size: number; mtimeMs: number }>;
  lastScanAt: string | null;
  folderMissing: boolean;
  errors: string[];
}

export function watchEligible(name: string): boolean {
  return !name.startsWith(".") && !name.startsWith("~$") && !PARTIAL.test(name) && WATCH_MEDIA.test(name);
}

/**
 * Polls one folder per project. A file is imported once its size and modified time are unchanged across
 * two scans. What was imported (or rejected) is kept in the project's watch-folder.json, so a restart
 * catches up on files added while the server was off and never imports the same file twice.
 */
export class WatchService {
  private live = new Map<string, Live>();

  constructor(private wf: Ctx, readonly intervalMs = Number(process.env.VIBE_WATCH_INTERVAL_MS) || 2000) {}

  private state(id: string): Live {
    let s = this.live.get(id);
    if (!s) {
      s = { busy: false, pending: new Map(), lastScanAt: null, folderMissing: false, errors: [] };
      this.live.set(id, s);
    }
    return s;
  }

  /** Start watching every project that has a folder set. Called once when the server starts. */
  async startAll(): Promise<void> {
    for (const p of await this.wf.store.list()) if (p.watchFolder?.path) this.start(p.id);
  }

  start(id: string): void {
    const s = this.state(id);
    if (s.timer) return;
    s.timer = setInterval(() => void this.tick(id), this.intervalMs);
    s.timer.unref();
    void this.tick(id);
  }

  stop(id: string): void {
    const s = this.live.get(id);
    if (s?.timer) clearInterval(s.timer);
    this.live.delete(id);
  }

  stopAll(): void {
    for (const id of [...this.live.keys()]) this.stop(id);
  }

  isRunning(id: string): boolean {
    return !!this.live.get(id)?.timer;
  }

  /** One scan. Returns the files imported in this pass. */
  async tick(id: string): Promise<string[]> {
    const s = this.state(id);
    if (s.busy) return [];
    s.busy = true;
    try {
      return await serialized(this.wf.store.dir(id), () => scanFolder(this.wf, id, s));
    } catch (err) {
      pushError(s, err);
      return [];
    } finally {
      s.busy = false;
    }
  }

  async status(id: string): Promise<WatchStatus> {
    return watchStatus(this.wf, id, this.live.get(id), this.intervalMs, this.isRunning(id));
  }

  /** Scan now on the running watcher's own state, then once more after a short wait for files still settling. */
  async scanNow(id: string, settleMs: number): Promise<{ imported: string[]; status: WatchStatus }> {
    const s = this.state(id);
    const key = this.wf.store.dir(id);
    const imported = await serialized(key, () => scanFolder(this.wf, id, s));
    if (s.pending.size) {
      await new Promise((r) => setTimeout(r, settleMs));
      imported.push(...(await serialized(key, () => scanFolder(this.wf, id, s))));
    }
    return { imported, status: await this.status(id) };
  }
}

function pushError(s: Live, err: unknown): void {
  const msg = `${new Date().toISOString()} ${err instanceof Error ? err.message : String(err)}`;
  s.errors = [...s.errors.slice(-(MAX_ERRORS - 1)), msg];
}

async function readSide(wf: Ctx, id: string, folder: string): Promise<WatchSide> {
  const side = await wf.store.readSide<WatchSide | null>(id, SIDE, null);
  return side && side.path === folder ? side : { path: folder, files: {} };
}

async function scanFolder(wf: Ctx, id: string, s: Live): Promise<string[]> {
  const p = await wf.store.get(id);
  const cfg = p?.watchFolder;
  if (!p || !cfg?.path) return [];
  s.lastScanAt = new Date().toISOString();
  const entries = await fs.readdir(cfg.path, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  });
  s.folderMissing = entries === null;
  if (!entries) return [];
  const side = await readSide(wf, id, cfg.path);
  const imported: string[] = [];
  const present = new Set<string>();
  let changed = false;
  for (const entry of entries) {
    if (entry.isDirectory() || !watchEligible(entry.name)) continue;
    const full = path.join(cfg.path, entry.name);
    const st = await fs.stat(full).catch(() => null);
    if (!st?.isFile()) continue;
    present.add(entry.name);
    const seen = side.files[entry.name];
    if (seen && seen.size === st.size && seen.mtimeMs === st.mtimeMs) continue;
    const before = s.pending.get(entry.name);
    if (!st.size || !before || before.size !== st.size || before.mtimeMs !== st.mtimeMs) {
      s.pending.set(entry.name, { size: st.size, mtimeMs: st.mtimeMs });
      continue;
    }
    s.pending.delete(entry.name);
    const record: Seen = { size: st.size, mtimeMs: st.mtimeMs, at: new Date().toISOString() };
    try {
      const { asset } = await addAsset(wf, id, {
        path: full, mode: cfg.mode === "reference" ? "reference" : "copy", source: "local",
        meta: { watchFolder: true },
      });
      record.assetId = asset.id;
      imported.push(entry.name);
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
      pushError(s, new Error(`${entry.name}: ${record.error}`));
    }
    side.files[entry.name] = record;
    changed = true;
  }
  for (const name of [...s.pending.keys()]) if (!present.has(name)) s.pending.delete(name);
  if (changed) {
    await wf.store.writeSide(id, SIDE, side);
    if (imported.length) await wf.store.logDecision(id, `Watch folder imported ${imported.length} file(s): ${imported.join(", ")}`);
  }
  return imported;
}

async function watchStatus(wf: Ctx, id: string, s: Live | undefined, intervalMs: number, running: boolean): Promise<WatchStatus> {
  const p = await wf.store.get(id);
  if (!p) throw new NotFoundError(`project ${id} not found`);
  const cfg = p.watchFolder ?? null;
  const side = cfg ? await readSide(wf, id, cfg.path) : { path: "", files: {} };
  const recent = Object.entries(side.files)
    .filter(([, v]) => v.assetId || v.error)
    .sort((a, b) => b[1].at.localeCompare(a[1].at))
    .slice(0, 10)
    .map(([file, v]) => ({ file, at: v.at, ...(v.assetId ? { assetId: v.assetId } : {}), ...(v.error ? { error: v.error } : {}) }));
  return {
    projectId: id,
    config: cfg,
    running,
    intervalMs,
    lastScanAt: s?.lastScanAt ?? null,
    folderMissing: s?.folderMissing ?? false,
    waiting: s ? [...s.pending.keys()] : [],
    imported: Object.values(side.files).filter((v) => v.assetId).length,
    recent,
    errors: s?.errors ?? [],
  };
}

/** Mark what is in the folder now as already seen, so only files added later are imported. */
export async function baselineFolder(wf: Ctx, id: string, folder: string): Promise<number> {
  const side: WatchSide = { path: folder, files: {} };
  const at = new Date().toISOString();
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory() || !watchEligible(entry.name)) continue;
    const st = await fs.stat(path.join(folder, entry.name)).catch(() => null);
    if (st?.isFile()) side.files[entry.name] = { size: st.size, mtimeMs: st.mtimeMs, at };
  }
  await wf.store.writeSide(id, SIDE, side);
  return Object.keys(side.files).length;
}

/** Two scans a short time apart, for callers without a running server (the CLI, tests). */
export async function scanNow(wf: Ctx, id: string, settleMs = 1200): Promise<{ imported: string[]; status: WatchStatus }> {
  const svc = services.get(wf.store);
  if (svc?.isRunning(id)) return svc.scanNow(id, settleMs);
  const s: Live = { busy: false, pending: new Map(), lastScanAt: null, folderMissing: false, errors: [] };
  const key = wf.store.dir(id);
  const imported = await serialized(key, () => scanFolder(wf, id, s));
  if (s.pending.size) {
    await new Promise((r) => setTimeout(r, settleMs));
    imported.push(...(await serialized(key, () => scanFolder(wf, id, s))));
  }
  return { imported, status: await watchStatus(wf, id, s, 0, false) };
}

const services = new WeakMap<ProjectStore, WatchService>();

export function watchServiceFor(store: ProjectStore): WatchService | undefined {
  return services.get(store);
}

export async function startWatchService(wf: Ctx, intervalMs?: number): Promise<WatchService> {
  let svc = services.get(wf.store);
  if (!svc) {
    svc = new WatchService(wf, intervalMs);
    services.set(wf.store, svc);
  }
  await svc.startAll();
  return svc;
}

export function stopWatchService(store: ProjectStore): void {
  services.get(store)?.stopAll();
  services.delete(store);
}
