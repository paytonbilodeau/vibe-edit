import { z } from "zod";

/** "invalid request: checkTimes: use at most 8 check times", naming each field that failed (first three). */
export function invalidRequestMessage(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
  const parts = issues.slice(0, 3).map((i) => (i.path.length ? `${i.path.map(String).join(".")}: ${i.message}` : i.message));
  const more = issues.length > 3 ? ` (and ${issues.length - 3} more)` : "";
  return parts.length ? `invalid request: ${parts.join("; ")}${more}` : "invalid request";
}

export const micProfile = z.enum(["no_mic", "wireless", "dynamic", "shotgun", "podcast", "broadcast", "off"]);
export const cutLevel = z.enum(["conservative", "balanced", "tight"]);
export const colorGradeLevel = z.enum(["off", "light", "normal", "heavy", "custom"]);
export const colorPreset = z.enum([
  "clean_rec709", "warm_editorial", "crisp_studio", "film_matte", "teal_orange", "moody_dark", "high_contrast_mono",
]);
export const renderEngine = z.enum(["hyperframes", "remotion", "canvas", "threejs", "blender"]);
export const agentRuntimeId = z.enum(["claude", "codex", "antigravity", "cursor", "grok", "manual"]);

export const colorLook = z
  .object({
    exposure: z.number().min(-3).max(3),
    contrast: z.number().min(-1).max(1),
    warmth: z.number().min(-1).max(1),
    tint: z.number().min(-1).max(1),
    saturation: z.number().min(0).max(2.5),
    shadows: z.number().min(-1).max(1),
    highlights: z.number().min(-1).max(1),
    fade: z.number().min(0).max(0.25),
    shadowTint: z.tuple([z.number(), z.number(), z.number()]),
    highlightTint: z.tuple([z.number(), z.number(), z.number()]),
  })
  .partial();

export const projectConfigPatch = z
  .object({
    micProfile,
    cutLevel,
    colorGrade: colorGradeLevel,
    aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:5"]),
    customLutPath: z.string().nullable(),
    colorPreset: colorPreset.nullable(),
    colorLook: colorLook.nullable(),
    fromLog: z.string().nullable(),
    targetLufs: z.number().min(-30).max(-6),
    autoRetakes: z.boolean(),
    removeFillers: z.boolean(),
    keepRepeats: z.boolean(),
    joinFadeMs: z.number().min(1).max(25),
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
  .object({
    micProfile: micProfile.optional(),
    colorGrade: colorGradeLevel.optional(),
    customLutPath: z.string().optional(),
    colorPreset: colorPreset.nullable().optional(),
    colorLook: colorLook.nullable().optional(),
    fromLog: z.string().nullable().optional(),
    targetLufs: z.number().min(-30).max(-6).optional(),
    declick: z.boolean().optional(),
    dereverb: z.boolean().optional(),
  })
  .default({});

export const exportBody = z.object({
  format: z.enum(["mp4", "prores_alpha_plates", "fcpxml", "otio", "edl", "srt", "vtt", "wav_stem"]),
  /** Audio channels for MP4 and WAV exports. Leave out to keep the version's own (mono for single-mic speech). */
  channels: z.enum(["mono", "stereo"]).optional(),
});

export const cutSpan = z
  .object({
    srcStart: z.number().min(0),
    srcEnd: z.number().min(0),
    kept: z.boolean(),
    /** "words" moves an edge that falls inside a word to the quiet next to it. */
    snap: z.enum(["none", "words"]).optional(),
  })
  .strict();

/** Cut or keep a phrase inside a range, by its words. Word numbers are those of vibe_get_transcript. */
export const cutWords = z
  .object({
    phrase: z.string().min(1).max(400).optional(),
    occurrence: z.number().int().min(1).optional(),
    nearSec: z.number().min(0).optional(),
    startWord: z.number().int().min(0).optional(),
    endWord: z.number().int().min(0).optional(),
    keep: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.phrase !== undefined || b.startWord !== undefined, {
    message: "Give the phrase to cut, or startWord (and endWord) from the transcript.",
  });

export const batchCutEdits = z.object({
  edits: z.array(
    z.object({
      rangeId: z.string().min(1),
      kept: z.boolean().optional(),
      srcStart: z.number().min(0).optional(),
      srcEnd: z.number().min(0).optional(),
    }),
  ).min(1),
});

export const selectTakeBody = z.object({
  takeIndex: z.number().int().min(1),
});

export const transcriptEdit = z.object({
  /** replace (default), delete, insert, merge or split. An empty replace deletes; a replace with spaces splits. */
  op: z.enum(["replace", "delete", "insert", "merge", "split"]).optional(),
  index: z.number().int().min(0).optional(),
  find: z.string().min(1).optional(),
  replace: z.string().optional(),
  replacement: z.string().optional(),
  text: z.string().min(1).max(200).optional(),
  position: z.enum(["before", "after"]).optional(),
  count: z.number().int().min(1).max(50).optional(),
  startSec: z.number().min(0).optional(),
  endSec: z.number().min(0).optional(),
}).refine(e => !e.find || e.replace !== undefined || e.replacement !== undefined, {
  message: "Find needs replacement text. Use an empty string to delete matches.",
});

export const transcriptFixBody = z.object({
  replacements: z.array(transcriptEdit).max(500).optional(),
  /** Same as replacements; either name works. */
  edits: z.array(transcriptEdit).max(500).optional(),
}).refine((b) => (b.replacements?.length ?? 0) + (b.edits?.length ?? 0) > 0, { message: "send at least one edit" });

export const colorAnalyzeBody = z.object({
  atSec: z.number().min(0).optional(),
  versionId: z.string().optional(),
  sourcePath: z.string().optional(),
  area: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  scopes: z.boolean().default(true),
  skin: z.boolean().default(true),
});

export const colorMatchBody = z.object({
  referencePath: z.string().min(1),
  atSec: z.number().min(0).optional(),
  refAtSec: z.number().min(0).optional(),
  versionId: z.string().optional(),
  saveLut: z.boolean().default(true),
});

export const createLutBody = z.object({
  name: z.string().min(1).max(80).default("Vibe Edit Look"),
  preset: colorPreset.optional(),
  look: colorLook.optional(),
  fromLog: z.string().optional(),
  filename: z.string().optional(),
});

export const applyGradeBody = z.object({
  level: colorGradeLevel.default("normal"),
  preset: colorPreset.optional(),
  look: colorLook.optional(),
  lutPath: z.string().optional(),
  fromLog: z.string().optional(),
  versionId: z.string().optional(),
});

export const audioSyncBody = z.object({
  secondaryPath: z.string().min(1),
  referencePath: z.string().optional(),
});

export const duckMusicBody = z.object({
  musicPath: z.string().min(1),
  depthDb: z.number().min(-40).max(0).default(-18),
  fadeDownSec: z.number().min(0.05).max(3).default(0.3),
  fadeUpSec: z.number().min(0.05).max(5).default(0.8),
  minGapSec: z.number().min(0.2).max(15).default(2.0),
  musicGainDb: z.number().min(-40).max(6).default(-14),
  versionId: z.string().optional(),
});

export const audioBeatsBody = z.object({
  audioPath: z.string().optional(),
  minBpm: z.number().min(40).max(200).default(70),
  maxBpm: z.number().min(60).max(240).default(175),
});

export const audioClipBody = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  versionId: z.string().optional(),
});

export const inspectSheetBody = z.object({
  startSec: z.number().min(0).default(0),
  endSec: z.number().min(0).optional(),
  count: z.number().int().min(1).max(24).default(9),
  mode: z.enum(["uniform", "scene", "activity"]).default("uniform"),
  focusSec: z.number().min(0).optional(),
  columns: z.number().int().min(1).max(6).default(3),
  versionId: z.string().optional(),
  includeBase64: z.boolean().default(false),
});

export const inspectFrameBody = z.object({
  atSec: z.number().min(0),
  crop: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  maxWidth: z.number().int().min(160).max(3840).default(1280),
  versionId: z.string().optional(),
  includeBase64: z.boolean().default(false),
});

export const inspectSoundPictureBody = z.object({
  atSec: z.number().min(0),
  windowSec: z.number().min(0.4).max(10).default(2.0),
  count: z.number().int().min(2).max(12).default(6),
  versionId: z.string().optional(),
});

export const punchInBody = z.object({
  aspect: z.string().optional(),
  /** Leave out for 1.05 on a close frame and 1.12 on a wider one. */
  zoom: z.number().min(1.0).max(3.5).optional(),
  startSec: z.number().min(0).optional(),
  endSec: z.number().min(0).optional(),
  anchorX: z.number().min(0).max(1).optional(),
  anchorY: z.number().min(0).max(1).optional(),
  autoFace: z.boolean().default(true),
  versionId: z.string().optional(),
});

export const pipBody = z.object({
  overlayPath: z.string().min(1),
  layout: z.enum(["corner_br", "corner_bl", "corner_tr", "corner_tl", "split_lr", "split_tb"]).default("corner_br"),
  scalePct: z.number().min(0.1).max(0.8).default(0.28),
  marginPct: z.number().min(0).max(0.2).default(0.04),
  startSec: z.number().min(0).default(0),
  endSec: z.number().min(0).optional(),
  audio: z.enum(["main", "overlay", "both"]).default("main"),
  versionId: z.string().optional(),
});

export const transitionBody = z.object({
  secondClipPath: z.string().min(1),
  kind: z.enum(["dissolve", "dip", "slide", "push", "wipe", "whip", "blur", "zoom"]).default("dissolve"),
  durationSec: z.number().min(0.1).max(3.0).default(0.45),
  direction: z.enum(["left", "right", "up", "down"]).default("left"),
  versionId: z.string().optional(),
});

export const speedRampBody = z.object({
  startSec: z.number().min(0),
  endSec: z.number().min(0),
  speed: z.number().min(0.25).max(16).default(4.0),
  keepAudio: z.boolean().default(false),
  versionId: z.string().optional(),
});

export const splitEditBody = z.object({
  secondClipPath: z.string().min(1),
  mode: z.enum(["j_cut", "l_cut"]).default("j_cut"),
  offsetSec: z.number().min(0.1).max(5.0).default(0.6),
  versionId: z.string().optional(),
});

export const multicamBody = z.object({
  cameraPaths: z.array(z.string().min(1)).min(1),
  switchMinSec: z.number().min(1).max(30).default(3.0),
  masterIndex: z.number().int().min(0).default(0),
  autoSync: z.boolean().default(true),
});

export const burnCaptionsBody = z.object({
  srtPath: z.string().optional(),
  style: z.enum(["clean", "bold_pop", "minimal", "highlight"]).default("clean"),
  safeZone: z.boolean().default(true),
  fontSize: z.number().int().min(16).max(160).optional(),
  primaryColor: z.string().default("#FFFFFF"),
  accentColor: z.string().default("#72DFA5"),
  versionId: z.string().optional(),
});

export const extractClipsBody = z.object({
  count: z.number().int().min(1).max(10).default(3),
  minSec: z.number().min(2).max(180).default(15),
  maxSec: z.number().min(5).max(240).default(60),
  aspect: z.string().default("9:16"),
  burnSubs: z.boolean().default(false),
  versionId: z.string().optional(),
});

export const renderHtmlGraphicBody = z.object({
  htmlPath: z.string().min(1),
  width: z.number().int().min(128).max(3840).default(1920),
  height: z.number().int().min(128).max(3840).default(1080),
  fps: z.number().min(12).max(120).default(30),
  durationSec: z.number().min(0.2).max(120).default(3.0),
  alpha: z.boolean().default(true),
  previewOnly: z.boolean().default(false),
  checkTimes: z.array(z.number().min(0).max(120)).min(1).max(8, "use at most 8 check times").optional(),
  overSec: z.number().min(0).optional(),
  versionId: z.string().optional(),
});

export const renderBlenderBody = z.object({
  blendPath: z.string().optional(),
  scriptPath: z.string().optional(),
  startFrame: z.number().int().min(1).default(1),
  endFrame: z.number().int().min(1).default(90),
  fps: z.number().min(12).max(120).default(30),
  alpha: z.boolean().default(true),
});

export const scaffoldBody = z.object({
  template: z.enum(["html", "threejs", "blender", "hyperframes", "remotion"]),
  outDir: z.string().optional(),
});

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

const timeoutMs = z.number().int().min(1).max(2_147_483_647).optional();
export const cutFeedback = z.strictObject({
  noteIds: z.array(z.string()).optional(), prompt: z.string().optional(), timeoutMs,
});
export const motionFeedback = cutFeedback.extend({ agent: agentRuntimeId.optional() });
export const planBeats = z.strictObject({
  styleId: z.string().optional(), prompt: z.string().optional(), sixtySecondTest: z.boolean().optional(), timeoutMs,
});
