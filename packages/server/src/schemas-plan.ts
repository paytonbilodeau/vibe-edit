import { z } from "zod";
import type { PlanEditKind } from "@vibe-edit/shared";
import { colorLook, colorPreset, requestObject } from "./schemas.js";

export const PLAN_KINDS = [
  "zoom", "overlay", "graphic", "captions", "title", "transition", "speed", "freeze", "music", "sfx", "move", "grade", "audio_fx",
] as const satisfies readonly PlanEditKind[];

/** Kinds that need an end time: they act on a span of the recording. */
export const SPAN_KINDS: readonly PlanEditKind[] = ["speed", "move", "audio_fx"];

const unit = z.number().min(0).max(1);
const point = requestObject({ x: unit, y: unit });
const ease = z.enum(["linear", "ease_in", "ease_out", "ease_in_out", "hold"]);
const hex = z.string().regex(/^#?[0-9a-fA-F]{6}$/, "use a hex color like #FFFFFF");
const filePath = z.string().min(1).max(4096);
const seconds = z.number().min(0).max(24 * 3600);
const gainDb = z.number().min(-60).max(24);

export const positions = ["corner_br", "corner_bl", "corner_tr", "corner_tl", "center", "left", "right", "custom"] as const;
export const transitionTypes = ["dissolve", "dip_black", "dip_white", "push", "slide", "wipe", "zoom", "whip", "j_cut", "l_cut"] as const;
/** Caption safe zones. "all" fits one vertical file posted to every app and is the vertical default. */
export const platforms = ["generic", "youtube", "all", "shorts", "tiktok", "reels"] as const;

const placement = {
  mode: z.enum(["full", "pip"]),
  position: z.enum(positions),
  x: unit,
  y: unit,
  centered: z.boolean(),
  scale: z.number().min(0.05).max(1),
  margin: z.number().min(0).max(0.3),
  radius: z.number().min(0).max(2000),
  fit: z.enum(["cover", "contain"]),
  fadeSec: z.number().min(0).max(5),
  durationSec: z.number().min(0.04).max(3600),
};

export const zoomParams = requestObject({
  scale: z.number().min(1).max(4),
  from: z.number().min(1).max(4),
  to: z.number().min(1).max(4),
  rampSec: z.number().min(0).max(60),
  anchor: point,
  panTo: point,
  face: z.boolean(),
  easing: ease,
  keyframes: z.array(requestObject({
    at: seconds, scale: z.number().min(1).max(4), x: unit.optional(), y: unit.optional(), ease: ease.optional(),
  })).min(1).max(64),
}).partial();

/** Keep the speaker on screen as a rounded inset over full-frame B-roll. The whole frame shrinks; nothing is cropped. */
export const speakerInset = requestObject({
  position: z.enum(["corner_br", "corner_bl", "corner_tr", "corner_tl"]),
  scale: z.number().min(0.1).max(0.6),
  margin: z.number().min(0).max(0.3),
  radius: z.number().min(0).max(1000),
}).partial();

export const overlayParams = requestObject({
  path: filePath,
  ...placement,
  mode: z.enum(["full", "pip", "split_lr", "split_tb"]),
  inSec: seconds,
  audio: z.enum(["mute", "mix", "replace"]),
  gainDb,
  hold: z.boolean(),
  speakerInset: z.union([z.boolean(), speakerInset]),
}).partial().required({ path: true })
  .refine((p) => !p.mode?.startsWith("split_") || !(p.speakerInset || p.radius || p.fadeSec || p.hold === false),
    { message: "Split panels use straight edges and hold the last frame. Omit speakerInset, radius, fadeSec and hold." });

export const graphicParams = requestObject({
  path: filePath,
  htmlPath: filePath,
  text: z.string().min(1).max(200),
  subtext: z.string().max(200),
  style: z.record(z.string(), z.unknown()),
  renderer: z.enum(["plate", "html", "canvas", "threejs", "blender", "hyperframes", "remotion"]),
  ...placement,
}).partial()
  .refine((p) => Boolean(p.path || p.htmlPath || p.text), { message: "a graphic needs path, htmlPath or text" });

export const captionsParams = requestObject({
  font: z.string().min(1).max(80),
  /** Pixels of a 1080p frame (1080 wide for vertical, 1080 tall for landscape), scaled to the mix and previews. */
  size: z.number().int().min(8).max(240),
  weight: z.enum(["regular", "bold"]),
  color: hex,
  highlightColor: hex,
  outlineColor: hex,
  /** Same pixels as size. */
  outline: z.number().min(0).max(12),
  shadow: z.number().min(0).max(12),
  box: z.boolean(),
  boxColor: hex,
  position: z.enum(["bottom", "middle", "top"]),
  maxChars: z.number().int().min(8).max(80),
  maxLines: z.number().int().min(1).max(4),
  highlightWords: z.boolean(),
  uppercase: z.boolean(),
  platform: z.enum(platforms),
  /** Delay every word highlight by this many seconds (Whisper starts run early; 0.08 to 0.12 suits most speech). */
  offsetSec: z.number().min(-0.5).max(0.5),
  /** Most words in one caption. Portrait defaults to 4, landscape to 12. */
  maxWords: z.number().int().min(1).max(20),
  /** Move the caption lane left (-) or right (+) as a share of the width; 0 keeps it centered. */
  offsetX: z.number().min(-0.3).max(0.3),
  /** Shift from the chosen position by a fraction of the height. Positive moves down within the safe zone. */
  offsetY: z.number().min(-1).max(1),
  /** Show only the opening cue early. Word timings and later cues stay in place. */
  firstCueAtZero: z.boolean(),
  /** Space kept clear on each side as a share of the width; the safe zone sets it when left out. */
  sideMargin: z.number().min(0).max(0.4),
  /** Start each word on its measured sound instead of the transcript time. On by default. */
  snapOnsets: z.boolean(),
  /** How long a caption may stay after its last word, in seconds, when nothing follows (never past a cut). */
  holdSec: z.number().min(0).max(1),
  /** Soft edge on the outline, in pixels. */
  blur: z.number().min(0).max(8),
}).partial();

export const titleParams = requestObject({
  text: z.string().min(1).max(200),
  subtext: z.string().max(200),
  style: z.enum(["lower_third", "card"]),
  position: z.enum(["left", "center", "right"]),
  color: hex,
  accent: hex,
  bg: hex,
  fontSize: z.number().int().min(8).max(400),
  fadeSec: z.number().min(0).max(5),
  durationSec: z.number().min(0.2).max(600),
}).partial().required({ text: true });

export const transitionParams = requestObject({
  type: z.enum(transitionTypes),
  durationSec: z.number().min(0.04).max(5),
  offsetSec: z.number().positive().max(5),
  direction: z.enum(["left", "right", "up", "down"]),
  toleranceSec: z.number().min(0.05).max(5),
}).partial().refine((p) => p.type === "j_cut" || p.type === "l_cut"
  ? p.durationSec === undefined && p.direction === undefined
  : p.offsetSec === undefined,
  { message: "Use offsetSec for j_cut or l_cut. Use durationSec and direction for picture transitions." });

export const speedParams = requestObject({
  speed: z.number().min(0.1).max(16),
  audio: z.enum(["pitch", "mute"]),
  rampSec: z.number().min(0).max(60),
}).partial();

export const freezeParams = requestObject({
  durationSec: z.number().positive().max(3600),
  audio: z.enum(["continue", "silence"]).optional(),
});

/** Level of a music or effect layer under the voice, in LU; used when gainDb is left out (engine default 27). */
const luUnderVoice = z.number().min(6).max(40);

export const musicParams = requestObject({
  path: filePath,
  gainDb,
  luUnderVoice,
  fadeInSec: z.number().min(0).max(30),
  fadeOutSec: z.number().min(0).max(30),
  duck: z.enum(["words", "sidechain", "none"]),
  duckDb: z.number().min(-40).max(0),
  attackSec: z.number().min(0.01).max(5),
  releaseSec: z.number().min(0.01).max(10),
  minGapSec: z.number().min(0.05).max(15),
  ratio: z.number().min(1.5).max(20),
  loop: z.boolean(),
  inSec: seconds,
}).partial().required({ path: true })
  .refine((p) => p.gainDb === undefined || p.luUnderVoice === undefined, { message: "Set either luUnderVoice or gainDb, not both." });

export const sfxParams = requestObject({
  path: filePath,
  gainDb,
  luUnderVoice,
  durationSec: z.number().min(0.02).max(600),
}).partial().required({ path: true })
  .refine((p) => p.gainDb === undefined || p.luUnderVoice === undefined, { message: "Set either luUnderVoice or gainDb, not both." });

export const moveParams = requestObject({
  mode: z.enum(["move", "copy"]),
  to: z.enum(["start", "end", "before"]),
  toSrc: seconds,
}).partial()
  .refine((p) => p.to !== "before" || p.toSrc !== undefined, { message: "to: before needs toSrc" });

export const gradeParams = requestObject({
  preset: colorPreset,
  look: colorLook,
  lutPath: filePath,
  level: z.enum(["light", "normal", "heavy"]),
}).partial()
  .refine((p) => Boolean(p.preset || p.look || p.lutPath || p.level), { message: "a grade needs preset, look, lutPath or level" });

export const audioFxParams = requestObject({
  gainDb,
  mute: z.boolean(),
  rampSec: z.number().min(0.005).max(2),
}).partial();

export const PARAMS_BY_KIND: Record<PlanEditKind, z.ZodType> = {
  zoom: zoomParams,
  overlay: overlayParams,
  graphic: graphicParams,
  captions: captionsParams,
  title: titleParams,
  transition: transitionParams,
  speed: speedParams,
  freeze: freezeParams,
  music: musicParams,
  sfx: sfxParams,
  move: moveParams,
  grade: gradeParams,
  audio_fx: audioFxParams,
};

const editId = z.string().regex(/^[\w-]{1,64}$/, "ids use letters, digits, - and _");
const status = z.enum(["proposed", "kept", "rejected"]);

/** Place an edit directly on spoken words from the transcript instead of typing source seconds. */
export const wordAnchor = requestObject({
  phrase: z.string().min(1).max(400).optional(),
  occurrence: z.number().int().min(1).optional(),
  nearSec: seconds.optional(),
  startWord: z.number().int().min(0).optional(),
  endWord: z.number().int().min(0).optional(),
  /** True to set srcEnd to the end of the matched words as well as srcStart to their start. */
  span: z.boolean().optional(),
}).refine((w) => w.phrase !== undefined || w.startWord !== undefined, {
  message: "Give a spoken phrase or startWord (and optional endWord) from the transcript.",
});

export const planEditInput = requestObject({
  id: editId.optional(),
  kind: z.enum(PLAN_KINDS),
  label: z.string().max(120).optional(),
  reason: z.string().max(2000).optional(),
  srcStart: seconds.optional(),
  srcEnd: seconds.optional(),
  atWord: wordAnchor.optional(),
  params: z.record(z.string(), z.unknown()).default({}),
  status: status.optional(),
  linkedTo: z.array(editId).max(50).optional(),
  needsReview: z.boolean().optional(),
  reviewNote: z.string().max(2000).optional(),
  createdBy: z.enum(["engine", "agent", "user"]).optional(),
}).refine((e) => (e.srcStart !== undefined) !== (e.atWord !== undefined), {
  message: "Give either srcStart or atWord, not both.",
});

const timeBase = z.enum(["source", "output"]).default("source")
  .describe("source: seconds of the original recording. output: seconds of the current cut (kept ranges).");

export const addEditsBody = requestObject({
  mixId: editId.optional(),
  timeBase,
  link: z.boolean().default(false),
  edits: z.array(planEditInput).min(1).max(200),
});

export const updateEditBody = requestObject({
  mixId: editId.optional(),
  timeBase,
  label: z.string().max(120).optional(),
  reason: z.string().max(2000).optional(),
  srcStart: seconds.optional(),
  srcEnd: seconds.nullable().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  replaceParams: z.boolean().default(false),
  status: status.optional(),
  linkedTo: z.array(editId).max(50).optional(),
  needsReview: z.boolean().optional(),
  reviewNote: z.string().max(2000).nullable().optional(),
});

export const reviewBody = requestObject({
  mixId: editId.optional(),
  editIds: z.array(editId).min(1).max(500),
  decision: z.enum(["keep", "reject", "reopen"]),
  note: z.string().max(2000).optional(),
});

export const editFilter = z.enum(["all", "needs_review", "proposed", "kept", "rejected"]).default("all");

const range = z.union([
  z.string().regex(/^\s*\d+(\.\d+)?\s*-\s*\d+(\.\d+)?\s*$/, "range looks like 12.5-20"),
  requestObject({ startSec: seconds, endSec: seconds }),
]);

export const renderPlanBody = requestObject({
  mixId: editId.optional(),
  mode: z.enum(["preview", "final"]).default("preview"),
  range: range.optional(),
  includeProposed: z.boolean().optional(),
  previewHeight: z.union([z.literal(360), z.literal(540), z.literal(720)]).default(540),
  saveVersion: z.boolean().optional(),
  channels: z.enum(["mono", "stereo"]).optional(),
});

export const previewEditBody = requestObject({
  mixId: editId.optional(),
  padSec: z.number().min(0).max(5).default(1),
  previewHeight: z.union([z.literal(360), z.literal(540), z.literal(720)]).default(540),
});

export const mixAspect = z.enum(["16:9", "9:16", "1:1", "4:5", "custom"]);
const dim = z.number().int().min(64).max(8192);

export const mixCreateBody = requestObject({
  name: z.string().min(1).max(80),
  aspect: mixAspect,
  width: dim.optional(),
  height: dim.optional(),
  fromMixId: editId.default("main"),
  copyEdits: z.boolean().default(true),
  reframe: z.enum(["face", "center", "fit"]).optional(),
  platform: z.enum(platforms).optional(),
});

export const mixUpdateBody = requestObject({
  name: z.string().min(1).max(80).optional(),
  aspect: mixAspect.optional(),
  width: dim.optional(),
  height: dim.optional(),
  reframe: z.enum(["face", "center", "fit"]).optional(),
  platform: z.enum(platforms).optional(),
});

export const mixIdBody = requestObject({ mixId: editId.optional() });
