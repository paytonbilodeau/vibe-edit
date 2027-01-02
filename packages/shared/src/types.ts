export type MicProfile = "no_mic" | "wireless" | "dynamic" | "shotgun" | "podcast" | "broadcast" | "off";
export type CutLevel = "conservative" | "balanced" | "tight";
export type ColorGradeLevel = "off" | "light" | "normal" | "heavy" | "custom";
export type AspectRatio = "16:9" | "9:16" | "1:1" | "4:5";
export type RenderEngine = "hyperframes" | "remotion" | "canvas" | "threejs" | "blender";
export type AgentRuntimeId = "claude" | "codex" | "antigravity" | "cursor" | "grok" | "manual";

export interface WordTiming {
  word: string;
  start: number;
  end: number;
  confidence?: number;
  dismissedIssues?: Record<string, string>;
  /**
   * For silent_word and cut_edge_word: the kept source spans next to the word when the issue was
   * dismissed. The dismissal holds only while the cut keeps the same spans there.
   */
  dismissedCut?: Record<string, string>;
}

export interface TakeCandidate {
  takeIndex: number;
  start: number;
  end: number;
  wordCount: number;
  score: number;
  selected: boolean;
  reason?: string;
  text: string;
}

export interface TakeGroup {
  id: string;
  /** The take in the cut. Missing while the group is only proposed for review. */
  selectedIndex?: number;
  /** Same as selectedIndex; the engine writes both. */
  selectedTake?: number;
  /** The take the engine would pick. */
  recommendedTake?: number;
  /** True while every take is still in the cut, waiting for a person to pick one. */
  proposed?: boolean;
  /** True when a person said these are not takes of one line: every take stays in the cut. */
  rejected?: boolean;
  /** The opening words of the line, for titles. */
  phrase?: string;
  takes: TakeCandidate[];
}

export interface CutRange {
  id: string;
  srcStart: number;
  srcEnd: number;
  recStart: number;
  duration: number;
  kept: boolean;
  reason?: "speech" | "silence" | "breath" | "mistake" | "command" | "retake" | "filler" | "protected_media" | "trim";
  beforeText?: string;
  text?: string;
  afterText?: string;
  commandInstruction?: string;
  takeGroupId?: string;
  takeIndex?: number;
  takeCount?: number;
  takeScore?: number;
  takeReason?: string;
  /** Removed ranges that belong to one edit decision share this id (pauses and breaths next to a take). */
  decisionId?: string;
  /** Why that decision was made: the main reason of its ranges. */
  decisionReason?: string;
  /** A kept range the engine suggests cutting (a filler or a repeated take); one click cuts it. */
  proposed?: boolean;
  /** Plain words for that suggestion. */
  proposal?: string;
  /** A removed range a person should check before export. */
  reviewNote?: string;
}

export interface JoinMetrics {
  joins: number;
  medianSec: number;
  p90Sec: number;
  maxSec: number;
  over010Count: number;
  roomToneMedianDbfs: number;
  roomToneP99Dbfs: number;
  soundLineDbfs: number;
  tailContactsToFix: number;
  breathsFlagged: number;
  retakesDetected?: number;
  fillersRemoved?: number;
}

export interface AudioMetrics {
  /** Null when there is nothing to measure: a silent track or a clip shorter than the loudness window. */
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  /** Why loudness is null, in plain words. */
  unavailableReason?: string;
  sampleRate: number;
  channels: number;
  profile: MicProfile;
  denoiser: "deepfilternet3" | "rnnoise_arnndn" | "ffmpeg_afftdn" | "auphonic" | "bypass";
  humNotchHz?: number | null;
  noiseFloorDbfs?: number;
  postNoiseFloorDbfs?: number;
  postHissFloorDbfs?: number;
  snrDb?: number;
}

export interface ColorLook {
  exposure?: number;
  contrast?: number;
  warmth?: number;
  tint?: number;
  saturation?: number;
  shadows?: number;
  highlights?: number;
  fade?: number;
  shadowTint?: [number, number, number];
  highlightTint?: [number, number, number];
}

export interface ColorMetrics {
  detectedLog: string | null;
  detectedLogCurve?: string | null;
  detectedHdr?: "PQ" | "HLG" | null;
  hdrApplied?: boolean;
  level: ColorGradeLevel;
  preset?: string | null;
  look?: ColorLook | null;
  lutPath?: string | null;
  meanLumaDelta?: number;
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface FrameMark {
  id: string;
  kind: "freehand" | "circle" | "box" | "arrow" | "point";
  color: string;
  points: NormalizedPoint[];
  box?: { x: number; y: number; w: number; h: number };
}

export interface FeedbackNote {
  /** Locally derived from the original review before placement. Imported rules remain proposals. */
  importKey?: string;
  variant?: string;
  reviewedMedia?: import("./notesImport.js").NoteMedia;
  reviewedMixId?: string;
  /** Earlier version of the reviewed file when import already moved the marks to a newer cut. */
  reviewedVersionId?: string;
  sourceCut?: string;
  compare?: import("./notesImport.js").NoteMedia;
  markedAtSec?: number;
  frame?: number;
  frameImage?: string;
  rule?: Record<string, unknown>;
  author?: string;
  id: string;
  versionId: string;
  tab: "review" | "motion";
  timestampSec: number;
  endTimestampSec?: number;
  spokenQuote?: string;
  text: string;
  category: "cut" | "audio" | "color" | "motion" | "caption" | "pacing" | "style" | "other";
  bikeMethod?: {
    whatFailed: string;
    whyItHurts: string;
    invariantRule: string;
  };
  marks: FrameMark[];
  annotatedFramePath?: string;
  annotatedFrameUrl?: string;
  resolvedInVersion?: string;
  promotedToRule?: boolean;
  createdAt: string;
}

export interface StyleTokens {
  id: string;
  name: string;
  mode: "dark" | "light";
  palette: {
    bg: string;
    surface: string;
    ink: string;
    muted: string;
    accent: string;
    accentDeep: string;
  };
  fonts: {
    display: string;
    body: string;
    mono: string;
  };
  cardStyle: "none" | "flat" | "lifted" | "accent-line" | "lit-edge";
  backgroundTexture: "flat" | "centre-glow" | "floor-wash" | "grain";
  faceCamSlot: boolean;
  neverList: string[];
  pacingRules: {
    maxConsecutiveAnimations: number;
    minHoldSec: number;
    maxSfxPer30s: number;
    sfxLevelLuUnderVoice: [number, number];
  };
}

export interface MotionTemplate {
  id: string;
  slug: string;
  name: string;
  category: "hook" | "data" | "process" | "compare" | "ui" | "emphasis" | "captions" | "transition";
  aspects: AspectRatio[];
  whenToUse: string;
  defaultDurationSec: number;
  engine: RenderEngine;
  previewPath: string;
  propsSchema: Record<string, string>;
  curation?: "keep" | "cut" | "unmarked";
  note?: string;
}

export interface MotionBeat {
  id: string;
  startSec: number;
  endSec: number;
  spokenText: string;
  templateSlug: string | null;
  shotType: "a_roll" | "split" | "full_graphic" | "pip_loom" | "screen_zoom" | "text_behind";
  props: Record<string, unknown>;
  sfxCue?: string;
  status: "planned" | "rendered" | "flagged" | "approved";
  previewStillUrl?: string;
}

export interface QAReport {
  checked?: string[];
  skipped?: string[];
  passed: boolean;
  checkedAt: string;
  flashFrames: { timestampSec: number; durationSec: number; reason: string }[];
  lipSyncMaxDriftFrames: number;
  audioMetrics?: AudioMetrics;
  safeZonesChecked?: boolean;
  safeZoneViolations: string[];
  blankFirstFrames: string[];
  /** Why the file would ship blank: one flat colour, fully transparent, or silent when sound was expected. */
  blank?: string[];
  /** Short plain reasons the check failed, most serious first. Empty when it passed. */
  failures?: string[];
  notes: string[];
}

export interface CaptionTiming {
  checkedWords: number;
  onsetWords?: number;
  transcriptWords?: number;
  unmeasurableWords?: number;
  medianOffsetSec: number | null;
  over010Share: number | null;
  passed: boolean;
}

export interface VersionRecord {
  id: string; // e.g. "v1", "v2", "v3"
  parentId: string | null;
  /** Locked render underneath this version. A restore's parent is the previous playhead, not this base. */
  baseMasterId?: string;
  stage: "raw" | "first_cut" | "locked_master" | "motion_draft" | "final";
  title: string;
  prompt: string;
  videoPath: string;
  videoUrl: string;
  durationSec: number;
  fps: number;
  width: number;
  height: number;
  sha256: string;
  cutMap?: {
    removedSpans: { atOriginalSec: number; removedSec: number; outputSec: number }[];
  };
  resolvesNoteIds: string[];
  qa?: QAReport;
  /** Set when the version failed its QA check: the reasons, in plain words. The version is still saved. */
  needsFix?: string[];
  nextStep?: string;
  captionTiming?: CaptionTiming;
  createdAt: string;
}

export interface ProjectConfig {
  language?: string;
  micProfile: MicProfile;
  cutLevel: CutLevel;
  colorGrade: ColorGradeLevel;
  aspectRatio: AspectRatio;
  customLutPath?: string | null;
  colorPreset?: string | null;
  colorLook?: ColorLook | null;
  fromLog?: string | null;
  targetLufs?: number;
  autoRetakes?: boolean;
  removeFillers?: boolean;
  /** Never treat a repeated word or phrase as a stutter ("yes, yes, yes"). */
  keepRepeats?: boolean;
  joinFadeMs?: number;
  useAuphonicIfConfigured: boolean;
  preferredEngine: RenderEngine;
  /** `auto` asks the first signed-in AI app found on this computer. A named one is tried first. */
  preferredAgent: AgentRuntimeId | "auto";
  activeStyleId: string;
  spokenMarkers: string[];
}

export interface ProjectState {
  audioTrack?: number;
  audioSync?: { cameraPath: string; offsetSec: number; confidence: number; driftMs: number };
  language?: string;
  languageDetected?: boolean;
  schemaVersion?: number;
  ownedUpload?: string;
  sourceIdentity?: { size: number; mtimeMs: number };
  id: string;
  name: string;
  workspaceDir: string;
  sourceVideoPath: string;
  sourceVideoUrl: string;
  sourceDurationSec: number;
  sourceFps: number;
  sourceWidth: number;
  sourceHeight: number;
  config: ProjectConfig;
  currentTab: "submit" | "review" | "motion";
  cutLocked: boolean;
  cutsPending?: boolean;
  words: WordTiming[];
  cutRanges: CutRange[];
  takeGroups?: TakeGroup[];
  joinMetrics?: JoinMetrics;
  audioMetrics?: AudioMetrics;
  colorMetrics?: ColorMetrics;
  versions: VersionRecord[];
  activeVersionId: string | null;
  notes: FeedbackNote[];
  beats: MotionBeat[];
  rules: { id: string; date: string; rule: string; sourceNoteId?: string }[];
  createdAt: string;
  updatedAt: string;
  /** Media, references and files brought into the project. New entries are appended; ids never change. */
  assets?: Asset[];
  /** Imported caption tracks, timed to the source recording. */
  captionTracks?: CaptionTrack[];
  /** Folder whose new media is added to this project automatically while the server runs. */
  watchFolder?: WatchFolderConfig | null;
  /** Output mixes, each with its own edit plan. A "main" mix exists once any plan tool runs. */
  mixes?: Mix[];
  /** Review items a person checked and dismissed with a reason. */
  reviewDismissals?: ReviewDismissal[];
}

/**
 * A dismissed review item. A join entry names the join by the source times where the cut leaves
 * and re-enters the recording, so it applies only while that exact join is in the cut: a new cut
 * there clears it. A repeat entry names the phrase and the source starts of both sayings.
 */
export interface ReviewDismissal {
  kind: "join" | "repeat";
  srcOutSec?: number;
  srcInSec?: number;
  phrase?: string;
  firstSrcStart?: number;
  secondSrcStart?: number;
  reason: string;
  at: string;
}

export type AssetKind = "video" | "audio" | "image" | "lut" | "font" | "doc";
export type AssetSource = "local" | "url" | "web" | "commons" | "brand-icon" | "clip" | "narration" | "generated";

export interface Asset {
  id: string;
  kind: AssetKind;
  /** Absolute path. Copies and links live inside the project folder (assets/<kind>/). */
  path: string;
  name: string;
  source: AssetSource;
  license?: string;
  attribution?: string;
  sourceUrl?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  /** Rights or content still need a human check before publishing. */
  needsReview?: boolean;
  addedAt: string;
  bytes?: number;
  /** copy: bytes copied into the project. link: a link in the project points at the original. reference: original path only. */
  storage?: "copy" | "link" | "reference";
  originalPath?: string;
  hasAudio?: boolean;
  note?: string;
  meta?: Record<string, unknown>;
}

export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}

export interface CaptionTrack {
  id: string;
  name: string;
  format: "srt" | "vtt";
  /** Cues are always stored in source time; exports map them onto the current cut. */
  timebase: "source";
  language?: string;
  assetId?: string;
  cues: CaptionCue[];
  addedAt: string;
}

export interface WatchFolderConfig {
  path: string;
  mode: "copy" | "reference";
  importExisting: boolean;
  setAt: string;
}

export interface ToolCheckResult {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
  required: boolean;
  installHint: string;
  license: string;
  /** Setup report fields (vibe-edit doctor). */
  group?: string;
  status?: ToolStatus;
  detail?: string;
  recommended?: boolean;
  unlocks?: string;
  docsUrl?: string;
  usedBy?: string[];
  large?: boolean;
  action?: "none" | "install" | "repair";
  install?: ToolInstallPlan | null;
  packageManagerInstall?: ToolInstallPlan | null;
  extras?: string[];
  verify?: string | null;
}

export type ToolStatus = "ok" | "missing" | "outdated" | "broken" | "inactive" | "not_applicable";

/** Dry-run install plan for this computer. Nothing runs until it is confirmed. */
export interface ToolInstallPlan {
  method: string;
  manager?: string | null;
  available?: boolean;
  needsSudo?: boolean;
  downloadUrl?: string;
  notes: string[];
  commandLines: string[];
  steps?: Array<{ label: string; command: string; sudo?: boolean }>;
}

export interface EncoderFamily {
  id: string;
  name: string;
  compiled: string[];
  usable: boolean;
  usedByEngine?: boolean;
  detail?: string;
}

/** An AI app that can load the Vibe Edit MCP server. */
export interface AiClientStatus {
  id: string;
  name: string;
  detected: boolean;
  evidence: string[];
  configPath: string;
  configExists: boolean;
  format: "json" | "jsonc" | "toml";
  configured: boolean;
  current: boolean;
  configError?: string;
  skillsDir: string | null;
  skillsInstalled: boolean;
  docsUrl: string;
  restart: string;
}

export interface SetupReport {
  platform: Record<string, unknown>;
  tools: ToolCheckResult[];
  groups: ToolCategory[];
  categories: ToolCategory[];
  encoders: EncoderFamily[];
  folders: Record<string, unknown>;
  recommended: { ids: string[]; missing: string[] };
  summary: { ready: boolean; requiredMissing: string[]; ok: number; missing: number; needsAttention: string[] };
  aiPrompts: Record<string, string>;
  computeTips: Record<string, string>;
  clients: AiClientStatus[];
  setupPrompt: string;
  python: string;
  error?: string;
}

export interface ToolCategory {
  id: string;
  title: string;
  description: string;
  tools: string[];
}

export interface SkillSummary {
  name: string;
  description: string;
  filePath: string;
}

export interface AgentConnectionStatus {
  id: AgentRuntimeId;
  name: string;
  detected: boolean;
  cliPath: string | null;
  mcpConfigured: boolean;
  subscriptionReady: boolean;
  notes: string;
}

export interface JobStatus {
  id: string;
  projectId: string;
  kind:
    | "first_cut"
    | "apply_cut_feedback"
    | "master_audio_color"
    | "plan_beats"
    | "render_motion"
    | "export_nle"
    | "setup_tool"
    | "agent_run"
    | "video_op"
    | "color_op"
    | "audio_op"
    | "inspect"
    | "render_plan"
    | "import_media"
    | "generate_media"
    | "analysis"
    | "make";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progressPct: number;
  stageLabel: string;
  logs: string[];
  result?: unknown;
  exportWarning?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  /** True when Vibe Edit stopped or restarted while this job was queued or running. The job is failed and nothing was saved from it. */
  interrupted?: boolean;
  /** While a job waits for other heavy jobs: how many must finish before it starts (1 is next). Absent once it runs. */
  queuePosition?: number;
  /** Set on a job read after a restart when a file named in its result is no longer on disk. That path is left out of `result`. */
  outputMissing?: string;
  /** True on a job read after a restart when its result was too large to keep whole and only its short fields were kept. */
  resultTrimmed?: boolean;
}

// ---------------------------------------------------------------------------- edit plan (one timeline of reviewable edits)

export type PlanEditKind =
  | "zoom"
  | "overlay"
  | "graphic"
  | "captions"
  | "title"
  | "transition"
  | "speed"
  | "freeze"
  | "music"
  | "sfx"
  | "move"
  | "grade"
  | "audio_fx";

export type PlanEditStatus = "proposed" | "kept" | "rejected";

/**
 * One reviewable change. Times are SOURCE seconds of the main recording, so an edit
 * survives cut changes; the renderer maps them to output time through the kept ranges.
 */
export interface PlanEdit {
  id: string;
  kind: PlanEditKind;
  status: PlanEditStatus;
  label: string;
  reason?: string;
  srcStart: number;
  srcEnd?: number;
  params: Record<string, unknown>;
  /** Edits that are reviewed together (keep, reject and reopen move as one). */
  linkedTo?: string[];
  needsReview?: boolean;
  reviewNote?: string;
  /** Problems found by plan validation or the last render (missing file, removed by the cut, overlap). */
  issues?: string[];
  createdBy: "engine" | "agent" | "user";
  createdAt: string;
  updatedAt: string;
  /** Latest before and after clips for this edit, when rendered. */
  preview?: { beforeUrl: string; afterUrl: string; renderedAt: string };
}

export interface EditPlan {
  edits: PlanEdit[];
}

export type MixAspect = "16:9" | "9:16" | "1:1" | "4:5" | "custom";

export interface RenderPiece {
  srcStart: number;
  srcEnd: number;
  outStart: number;
  outEnd: number;
  speed: number;
  rampSec?: number;
}

export interface Mix {
  id: string;
  name: string;
  aspect: MixAspect;
  width: number;
  height: number;
  /** How the main picture fills a different aspect: follow the face, centre crop, or fit with bars. */
  reframe: "face" | "center" | "fit";
  /** Caption safe-zone profile for this mix. "all" fits every vertical app and is the vertical default. */
  platform?: "generic" | "youtube" | "all" | "shorts" | "tiktok" | "reels";
  plan: EditPlan;
  /** Keep the full final available when a preview or range is rendered later. */
  lastFinal?: Mix["lastRender"];
  /** Latest render shown in the player. */
  lastRender?: {
    versionId?: string;
    partial?: boolean;
    downloadName?: string;
    sha256?: string;
    revision?: string;
    includeProposed?: boolean;
    problems?: string[];
    url: string;
    path: string;
    mode: "preview" | "final";
    renderedAt: string;
    edits: number;
    /** Second in this file where each rendered edit starts, by edit id. */
    editsAt?: Record<string, number>;
    /** Source and output times for a full retimed mix, even after its plan changes. */
    timeline?: { fps: number; pieces: RenderPiece[] };
    /** QA result for final renders, checked against the project targets. */
    qa?: QAReport;
    nextStep?: string;
    captionTiming?: CaptionTiming;
  };
  createdAt: string;
  updatedAt: string;
}
