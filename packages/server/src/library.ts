import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { MotionTemplate, StyleTokens } from "@vibe-edit/shared";
import type { Paths } from "./paths.js";
import { styleTokens } from "./schemas.js";

type Curation = Record<string, { curation?: MotionTemplate["curation"]; note?: string }>;

async function walkJson(dir: string, depth = 3): Promise<string[]> {
  if (!existsSync(dir) || depth < 0) return [];
  const out: string[] = [];
  for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory() && !ent.name.startsWith(".") && ent.name !== "node_modules") out.push(...(await walkJson(p, depth - 1)));
    else if (ent.isFile() && ent.name.endsWith(".json")) out.push(p);
  }
  return out;
}

function toUrl(paths: Paths, file: string): string {
  const rel = path.relative(paths.libraryDir, file);
  return rel.startsWith("..") ? file : `/library/${rel.split(path.sep).map(encodeURIComponent).join("/")}`;
}

function normalizeTemplate(paths: Paths, raw: Record<string, unknown>, file: string): MotionTemplate | null {
  const slug = String(raw.slug ?? raw.id ?? "");
  if (!slug || !raw.name) return null;
  const dir = path.dirname(file);
  const preview = typeof raw.previewPath === "string" ? raw.previewPath : "";
  const previewAbs = preview && !preview.startsWith("/") && !/^https?:/.test(preview) ? path.join(dir, preview) : preview;
  return {
    id: String(raw.id ?? slug),
    slug,
    name: String(raw.name),
    category: (raw.category as MotionTemplate["category"]) ?? "emphasis",
    aspects: (Array.isArray(raw.aspects) ? raw.aspects : ["16:9", "9:16"]) as MotionTemplate["aspects"],
    whenToUse: String(raw.whenToUse ?? ""),
    defaultDurationSec: Number(raw.defaultDurationSec ?? 3),
    engine: (raw.engine as MotionTemplate["engine"]) ?? "hyperframes",
    previewPath: previewAbs && existsSync(previewAbs) ? toUrl(paths, previewAbs) : preview,
    propsSchema: (raw.propsSchema as Record<string, string>) ?? {},
  };
}

/** Motion templates live in library/templates as template.json files (or JSON arrays of templates). */
export class Library {
  constructor(readonly paths: Paths) {}

  private curationFile(): string {
    return path.join(this.paths.home, "library", "curation.json");
  }

  private async curation(): Promise<Curation> {
    try {
      return JSON.parse(await fs.readFile(this.curationFile(), "utf8")) as Curation;
    } catch {
      return {};
    }
  }

  private async templateJsonFiles(): Promise<string[]> {
    const files: string[] = [];
    const catalog = path.join(this.paths.libraryDir, "catalog.json");
    if (existsSync(catalog)) files.push(catalog);
    files.push(...(await walkJson(path.join(this.paths.libraryDir, "templates"))));
    return files;
  }

  /** Absolute folder of a template (for engines that render a template project). */
  async templateDir(slug: string): Promise<string | null> {
    for (const file of await this.templateJsonFiles()) {
      try {
        const data = JSON.parse(await fs.readFile(file, "utf8"));
        const items = Array.isArray(data) ? data : [data];
        if (items.some((t) => t && (t.slug === slug || t.id === slug))) {
          return file.endsWith("catalog.json") ? path.join(this.paths.libraryDir, "templates") : path.dirname(file);
        }
      } catch {
        /* skip unreadable json */
      }
    }
    return null;
  }

  async templates(): Promise<MotionTemplate[]> {
    const cur = await this.curation();
    const seen = new Map<string, MotionTemplate>();
    for (const file of await this.templateJsonFiles()) {
      let data: unknown;
      try {
        data = JSON.parse(await fs.readFile(file, "utf8"));
      } catch {
        continue;
      }
      const items = Array.isArray(data) ? data : [data];
      for (const raw of items) {
        if (!raw || typeof raw !== "object") continue;
        const t = normalizeTemplate(this.paths, raw as Record<string, unknown>, file);
        if (t && !seen.has(t.id)) seen.set(t.id, { ...t, curation: cur[t.id]?.curation ?? "unmarked", note: cur[t.id]?.note });
      }
    }
    return [...seen.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  }

  async curate(id: string, patch: { curation?: MotionTemplate["curation"]; note?: string }): Promise<MotionTemplate | null> {
    const all = await this.templates();
    const t = all.find((x) => x.id === id || x.slug === id);
    if (!t) return null;
    const cur = await this.curation();
    cur[t.id] = { ...cur[t.id], ...patch };
    await fs.mkdir(path.dirname(this.curationFile()), { recursive: true });
    await fs.writeFile(this.curationFile(), JSON.stringify(cur, null, 2));
    return { ...t, ...cur[t.id] };
  }

  async styles(): Promise<StyleTokens[]> {
    const found = new Map<string, StyleTokens>();
    const files = [
      ...(await walkJson(path.join(this.paths.libraryDir, "styles"))),
      ...(await walkJson(this.paths.stylesDir, 1)),
    ];
    for (const file of files) {
      try {
        const parsed = styleTokens.safeParse(JSON.parse(await fs.readFile(file, "utf8")));
        if (parsed.success) found.set(parsed.data.id, parsed.data as StyleTokens);
      } catch {
        /* skip */
      }
    }
    return [...found.values()];
  }

  async getStyle(id: string): Promise<StyleTokens | null> {
    return (await this.styles()).find((s) => s.id === id) ?? null;
  }

  /** Lock a style: writes style-tokens.json and a portable SKILL.md any agent can load. */
  async saveStyle(style: StyleTokens): Promise<{ style: StyleTokens; folderPath: string }> {
    const folder = path.join(this.paths.stylesDir, style.id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "style-tokens.json"), JSON.stringify(style, null, 2));
    await fs.writeFile(path.join(folder, "SKILL.md"), skillMarkdown(style));
    return { style, folderPath: folder };
  }

  async exportSkill(id: string): Promise<{ skillMarkdown: string; tokensJson: string; folderPath: string } | null> {
    const style = await this.getStyle(id);
    if (!style) return null;
    const { folderPath } = await this.saveStyle(style);
    return { skillMarkdown: skillMarkdown(style), tokensJson: JSON.stringify(style, null, 2), folderPath };
  }
}

export function skillMarkdown(s: StyleTokens): string {
  const p = s.pacingRules;
  return `---
name: ${s.id}
description: Apply the "${s.name}" motion style (${s.mode} mode) to Vibe Edit motion beats, captions and graphics. Use when planning or rendering motion graphics that must match this locked style.
---

# ${s.name}

Locked style exported from Vibe Edit. Tokens live in \`style-tokens.json\` next to this file; treat them as the source of truth.

## Palette (${s.mode})

| Token | Value |
| --- | --- |
| bg | \`${s.palette.bg}\` |
| surface | \`${s.palette.surface}\` |
| ink | \`${s.palette.ink}\` |
| muted | \`${s.palette.muted}\` |
| accent | \`${s.palette.accent}\` |
| accentDeep | \`${s.palette.accentDeep}\` |

## Type

- Display: ${s.fonts.display}
- Body: ${s.fonts.body}
- Mono: ${s.fonts.mono}

## Surfaces

- Card style: ${s.cardStyle}
- Background texture: ${s.backgroundTexture}
- Face-cam slot reserved: ${s.faceCamSlot ? "yes" : "no"}

## Pacing

- At most ${p.maxConsecutiveAnimations} animated beats in a row, then return to the speaker.
- Hold every graphic at least ${p.minHoldSec}s after it settles.
- At most ${p.maxSfxPer30s} sound effects per 30 seconds, mixed ${p.sfxLevelLuUnderVoice[0]} to ${p.sfxLevelLuUnderVoice[1]} LU under the voice.

## Never

${s.neverList.length ? s.neverList.map((n) => `- ${n}`).join("\n") : "- (none listed)"}

## How to apply

1. Read \`style-tokens.json\` and map palette tokens to CSS variables or Remotion/HyperFrames props.
2. Plan beats against the pacing rules above before choosing templates.
3. Check each rendered beat against the Never list before approving it.
`;
}
