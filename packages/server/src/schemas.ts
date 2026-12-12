import { z } from "zod";

export const micProfile = z.enum(["no_mic", "wireless", "dynamic", "shotgun", "off"]);
export const cutLevel = z.enum(["conservative", "balanced", "tight"]);
export const colorGradeLevel = z.enum(["off", "light", "normal", "heavy"]);
export const renderEngine = z.enum(["hyperframes", "remotion", "canvas"]);
export const agentRuntimeId = z.enum(["claude", "codex", "antigravity", "cursor", "grok", "manual"]);

export const projectConfigPatch = z
  .object({
    micProfile,
    cutLevel,
    colorGrade: colorGradeLevel,
    aspectRatio: z.enum(["16:9", "9:16", "1:1"]),
    customLutPath: z.string().nullable(),
    useAuphonicIfConfigured: z.boolean(),
    preferredEngine: renderEngine,
    preferredAgent: agentRuntimeId,
    activeStyleId: z.string(),
    spokenMarkers: z.array(z.string()),
  })
  .partial()
  .strict();

export const createProjectJson = z.object({
  name: z.string().min(1).max(120),
  sourceVideoPath: z.string().min(1),
  config: projectConfigPatch.optional(),
});

export const uploadMeta = z.object({
  filename: z.string().min(1).max(512),
  size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  name: createProjectJson.shape.name,
  config: projectConfigPatch.optional(),
}).strict();

export const cutPatch = z
  .object({ kept: z.boolean().optional(), srcStart: z.number().min(0).optional(), srcEnd: z.number().min(0).optional() })
  .strict();

const point = z.object({ x: z.number(), y: z.number() });
export const frameMark = z.object({
  id: z.string(),
  kind: z.enum(["freehand", "circle", "box", "arrow", "point"]),
  color: z.string(),
  points: z.array(point),
  box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional(),
});

export const noteCategory = z.enum(["cut", "audio", "color", "motion", "caption", "pacing", "style", "other"]);

export const createNote = z.object({
  versionId: z.string(),
  tab: z.enum(["review", "motion"]),
  timestampSec: z.number().min(0),
  endTimestampSec: z.number().min(0).optional(),
  spokenQuote: z.string().optional(),
  text: z.string().min(1),
  category: noteCategory,
  bikeMethod: z.object({ whatFailed: z.string(), whyItHurts: z.string(), invariantRule: z.string() }).optional(),
  marks: z.array(frameMark).default([]),
  annotatedPngDataUrl: z.string().optional(),
});

export const patchNote = z
  .object({ resolvedInVersion: z.string().optional(), promotedToRule: z.boolean().optional(), text: z.string().optional() })
  .strict();

export const styleTokens = z.object({
  id: z.string().regex(/^[\w-]+$/),
  name: z.string().min(1),
  mode: z.enum(["dark", "light"]),
  palette: z.object({
    bg: z.string(),
    surface: z.string(),
    ink: z.string(),
    muted: z.string(),
    accent: z.string(),
    accentDeep: z.string(),
  }),
  fonts: z.object({ display: z.string(), body: z.string(), mono: z.string() }),
  cardStyle: z.enum(["none", "flat", "lifted", "accent-line", "lit-edge"]),
  backgroundTexture: z.enum(["flat", "centre-glow", "floor-wash", "grain"]),
  faceCamSlot: z.boolean(),
  neverList: z.array(z.string()),
  pacingRules: z.object({
    maxConsecutiveAnimations: z.number().int().min(1),
    minHoldSec: z.number().min(0),
    maxSfxPer30s: z.number().min(0),
    sfxLevelLuUnderVoice: z.tuple([z.number(), z.number()]),
  }),
});

export const motionBeatPatch = z
  .object({
    startSec: z.number().min(0),
    endSec: z.number().min(0),
    spokenText: z.string(),
    templateSlug: z.string().nullable(),
    shotType: z.enum(["a_roll", "split", "full_graphic", "pip_loom", "screen_zoom", "text_behind"]),
    props: z.record(z.string(), z.unknown()),
    sfxCue: z.string().optional(),
    status: z.enum(["planned", "rendered", "flagged", "approved"]),
  })
  .partial();

export const lockCut = z
  .object({ micProfile: micProfile.optional(), colorGrade: colorGradeLevel.optional(), customLutPath: z.string().optional() })
  .default({});

export const exportBody = z.object({ format: z.enum(["mp4", "prores_alpha_plates", "fcpxml", "otio", "srt", "vtt", "wav_stem"]) });

export const vibeKitImport = z.object({
  format: z.literal("vibe-kit").optional(),
  version: z.string().optional(),
  style: styleTokens,
  templateCuration: z.record(z.string(), z.object({
    curation: z.enum(["keep", "cut", "unmarked"]).optional(),
    note: z.string().optional(),
  })).optional(),
  rules: z.array(z.string()).optional(),
});
