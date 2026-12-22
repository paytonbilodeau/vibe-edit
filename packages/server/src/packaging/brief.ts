import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { NotFoundError } from "../errors.js";
import { requestObject } from "../schemas.js";
import { tempName, withLock, writeNew } from "../setup-files.js";
import { sha256File } from "../store.js";
import { inspectImage } from "./image.js";
import type { ImageTelemetry } from "./pixels.js";
import { compare } from "./scoring.js";

const uuid = z.uuid();
const projectId = z.string().regex(/^[\w-]+$/).max(150);
const format = z.enum(["youtube", "shorts", "reels", "tiktok"]);
const source = z.enum(["provided", "generated", "frame"]);
const text = (max: number) => z.string().trim().min(1).max(max);
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const titles = z.array(text(240)).max(8).refine(unique, "Use distinct titles.");
const context = {
  projectId: projectId.optional(),
  audience: z.string().trim().max(1000).optional(),
  proof: z.string().trim().max(8000).optional(),
  hook: z.string().trim().max(4000).optional(),
  script: z.string().trim().max(60_000).optional(),
  concepts: z.array(text(2000)).max(8).optional(),
  titles: titles.optional(),
  formats: z.array(format).min(1).max(4).refine(unique, "Use distinct formats.").optional(),
};
const key = { briefId: uuid, revision: z.number().int().positive() };
const selector = { briefId: uuid.optional(), projectId: projectId.optional() };
const target = { ...key, variantId: uuid };
const fraction = z.number().min(0).max(1);
export const requests = {
  create: requestObject({ topic: text(1000), ...context }),
  list: requestObject({}),
  get: requestObject(selector),
  update: requestObject({ ...key, topic: text(1000).optional(), ...context }),
  image: requestObject({
    ...key, format, filePath: text(4096), variantId: uuid.optional(), thumbnailText: z.string().trim().max(500).optional(),
    source: source.optional(), summary: text(1000).optional(),
  }),
  annotate: requestObject({ ...target, text: text(2000), point: requestObject({ x: fraction, y: fraction }).optional() }),
  resolve: requestObject({ ...target, annotationIds: z.array(uuid).min(1).max(100).refine(unique, "Use distinct annotation IDs.") }),
  compare: requestObject({
    ...selector, format: format.optional(), titles: titles.optional(),
    variantIds: z.array(uuid).min(1).max(4).refine(unique, "Use distinct image IDs.").optional(),
  }),
};

type Input<K extends keyof typeof requests> = z.infer<typeof requests[K]>;
export type Format = z.infer<typeof format>;

export interface ImageVersion {
  version: number;
  digest: string;
  filePath: string;
  thumbnailText?: string;
  source: z.infer<typeof source>;
  summary?: string;
  metrics: ImageTelemetry;
}

interface Annotation {
  annotationId: string;
  variantId: string;
  version: number;
  digest: string;
  text: string;
  point?: { x: number; y: number };
  resolvedInVersion?: number;
}

interface Variant {
  variantId: string;
  format: Format;
  versions: ImageVersion[];
  annotations: Annotation[];
}

export interface Brief extends Input<"create"> {
  briefId: string;
  revision: number;
  updatedAt: string;
  formats: Format[];
  titles: string[];
  variants: Variant[];
}

function variantOf(brief: Brief, id: string) {
  const variant = brief.variants.find(v => v.variantId === id);
  if (!variant) throw new NotFoundError("Image variant not found in this brief.");
  return variant;
}

function conflict(message: string): never {
  throw new HTTPException(409, { message });
}

/** A brief exists before any recording. Its optional project link never writes to the timeline or video notes. */
export class BriefStore {
  private readonly dir: string;
  constructor(home: string, private readonly project: (id: string) => Promise<unknown>) {
    this.dir = path.join(home, "packaging");
  }

  private file(id: string) {
    return path.join(this.dir, uuid.parse(id) + ".json");
  }

  private async read(id: string): Promise<Brief> {
    const raw = await fs.readFile(this.file(id), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") throw new NotFoundError("Packaging brief not found.");
      throw e;
    });
    const brief: Brief = JSON.parse(raw);
    if (brief.briefId !== id || !Array.isArray(brief.variants)) throw new Error("Invalid packaging brief.");
    return brief;
  }

  async list() {
    const files = await fs.readdir(this.dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const briefs = [];
    for (const file of files) {
      if (!file.endsWith(".json") || !uuid.safeParse(file.slice(0, -5)).success) continue;
      const { briefId, revision, topic, projectId, formats, updatedAt } = await this.read(file.slice(0, -5));
      briefs.push({ briefId, revision, topic, projectId, formats, updatedAt });
    }
    return { briefs: briefs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
  }

  async get({ briefId, projectId }: Input<"get">) {
    if (!!briefId === !!projectId) throw new Error("Supply exactly one of briefId or projectId.");
    if (briefId) return this.read(briefId);
    const match = (await this.list()).briefs.find(b => b.projectId === projectId);
    if (!match) throw new NotFoundError("No packaging brief is linked to this project.");
    return this.read(match.briefId);
  }

  private async current({ briefId, revision }: Input<"update">) {
    const brief = await this.read(briefId);
    if (brief.revision !== revision) conflict("This brief changed. Read it again before editing.");
    return brief;
  }

  // CLI and MCP processes share this lock. Decode outside it, then recheck the revision inside it.
  private async save(change: () => Promise<Brief>, image?: { path: string; bytes: Buffer }) {
    const { value, leftover } = await withLock(path.join(this.dir, ".write.lock"), {
      busy: "Another process is saving a brief. Read it again before retrying.",
    }, async () => {
      const brief = await change();
      brief.revision++;
      brief.updatedAt = new Date().toISOString();
      const file = this.file(brief.briefId);
      const temp = tempName(file, "brief");
      await writeNew(temp, JSON.stringify(brief));
      try {
        if (image) await writeNew(image.path, image.bytes);
        try {
          await fs.rename(temp, file);
        } catch (err) {
          if (image) await fs.unlink(image.path).catch(() => {});
          throw err;
        }
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
      return brief;
    });
    return leftover ? { ...value, warning: leftover } : value;
  }

  private async bind(brief: Brief, id?: string) {
    if (!id) return;
    if (brief.projectId && brief.projectId !== id) conflict("This brief already belongs to another project.");
    await this.project(id);
    const existing = (await this.list()).briefs.find(b => b.projectId === id);
    if (existing && existing.briefId !== brief.briefId) conflict("This project already has a brief. Resume it by projectId.");
    brief.projectId = id;
  }

  create(data: Input<"create">) {
    return this.save(async () => {
      const brief: Brief = {
        ...data, briefId: randomUUID(), revision: 0, updatedAt: "",
        titles: data.titles ?? [], formats: data.formats ?? ["youtube"], variants: [],
      };
      await this.bind(brief, data.projectId);
      return brief;
    });
  }

  update(input: Input<"update">) {
    return this.save(async () => {
      const brief = await this.current(input);
      const { briefId, revision, projectId, ...changes } = input;
      if (!projectId && !Object.keys(changes).length) throw new Error("Supply a brief field or projectId to update.");
      if (changes.formats && brief.variants.some(v => !changes.formats!.includes(v.format))) {
        conflict("Keep formats that already have images.");
      }
      await this.bind(brief, projectId);
      return Object.assign(brief, changes);
    });
  }

  async image(input: Input<"image">) {
    const { variantId, format, source, thumbnailText, summary } = input;
    const before = await this.current(input);
    if (!before.formats.includes(format)) throw new Error("Add this format to the brief first.");
    if (variantId) {
      if (variantOf(before, variantId).format !== format) throw new Error("Use the original variant's format.");
      if (!summary) throw new Error("Describe the revision in summary.");
    } else if (before.variants.filter(v => v.format === format).length >= 4) {
      conflict("Four images already exist for this format. Revise one by variantId.");
    }

    const { bytes, type, digest, metrics } = await inspectImage(input.filePath);
    const filePath = path.join(this.dir, randomUUID() + "." + type);
    const id = variantId ?? randomUUID();
    const saved = await this.save(async () => {
      const brief = await this.current(input);
      if (!variantId) brief.variants.push({ variantId: id, format, versions: [], annotations: [] });
      const variant = variantOf(brief, id);
      if (variant.versions.at(-1)?.digest === digest) conflict("The revised file is identical to the current image.");
      variant.versions.push({ version: variant.versions.length + 1, filePath, digest, source: source ?? "provided",
        thumbnailText, summary, metrics });
      return brief;
    }, { path: filePath, bytes });
    return { briefId: saved.briefId, revision: saved.revision, variantId: id, format, ...variantOf(saved, id).versions.at(-1),
      ...("warning" in saved && { warning: saved.warning }) };
  }

  annotate(input: Input<"annotate">) {
    return this.save(async () => {
      const brief = await this.current(input);
      const variant = variantOf(brief, input.variantId);
      const { version, digest } = variant.versions.at(-1)!;
      variant.annotations.push({ annotationId: randomUUID(), variantId: input.variantId,
        version, digest, text: input.text, point: input.point });
      return brief;
    });
  }

  resolve(input: Input<"resolve">) {
    return this.save(async () => {
      const brief = await this.current(input);
      const variant = variantOf(brief, input.variantId);
      for (const id of input.annotationIds) {
        const note = variant.annotations.find(a => a.annotationId === id);
        if (!note || note.resolvedInVersion) throw new Error("Choose only open annotations from this variant.");
        note.resolvedInVersion = variant.versions.at(-1)!.version;
      }
      return brief;
    });
  }

  async compare(input: Input<"compare">) {
    const brief = await this.get(input);
    const format = input.format ?? brief.formats[0];
    if (!brief.formats.includes(format)) throw new Error("Choose a format from this brief.");
    const variants = input.variantIds?.map(id => variantOf(brief, id)) ?? brief.variants.filter(v => v.format === format);
    const images = [];
    for (const variant of variants) {
      if (variant.format !== format) throw new Error("Compare one format at a time.");
      const image = variant.versions.at(-1)!;
      const stat = path.dirname(image.filePath) === this.dir && await fs.lstat(image.filePath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size !== image.metrics.fileSizeBytes || await sha256File(image.filePath) !== image.digest) {
        conflict("The saved image is missing or changed. Supply a new revision for variant " + variant.variantId + ".");
      }
      images.push({ variantId: variant.variantId, ...image });
    }
    return compare(brief, format, input.titles ?? brief.titles, images);
  }
}
