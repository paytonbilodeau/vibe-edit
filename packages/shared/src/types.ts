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
  selectedIndex: number;
  takes: TakeCandidate[];
}

export interface CutRange {
  id: string;
  srcStart: number;
  srcEnd: number;
  recStart: number;
  duration: number;
  kept: boolean;
  reason?: "speech" | "silence" | "breath" | "mistake" | "command" | "retake" | "filler" | "protected_media";
  beforeText?: string;
  text?: string;
  afterText?: string;
  commandInstruction?: string;
  takeGroupId?: string;
  takeIndex?: number;
  takeCount?: number;
  takeScore?: number;
  takeReason?: string;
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
  integratedLufs: number;
  truePeakDbtp: number;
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
  passed: boolean;
  checkedAt: string;
  flashFrames: { timestampSec: number; durationSec: number; reason: string }[];
  lipSyncMaxDriftFrames: number;
  audioMetrics?: AudioMetrics;
  safeZonesChecked?: boolean;
  safeZoneViolations: string[];
  blankFirstFrames: string[];
  notes: string[];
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
  createdAt: string;
}

export interface ProjectConfig {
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
  joinFadeMs?: number;
  useAuphonicIfConfigured: boolean;
  preferredEngine: RenderEngine;
  preferredAgent: AgentRuntimeId;
  activeStyleId: string;
  spokenMarkers: string[];
}

export interface ProjectState {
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
    | "analysis";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progressPct: number;
  stageLabel: string;
  logs: string[];
  result?: unknown;
  exportWarning?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}
