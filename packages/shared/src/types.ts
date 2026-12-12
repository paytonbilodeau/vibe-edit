export type MicProfile = "no_mic" | "wireless" | "dynamic" | "shotgun" | "off";
export type CutLevel = "conservative" | "balanced" | "tight";
export type ColorGradeLevel = "off" | "light" | "normal" | "heavy";
export type AspectRatio = "16:9" | "9:16" | "1:1";
export type RenderEngine = "hyperframes" | "remotion" | "canvas";
export type AgentRuntimeId = "claude" | "codex" | "antigravity" | "cursor" | "grok" | "manual";

export interface WordTiming {
  word: string;
  start: number;
  end: number;
  confidence?: number;
}

export interface CutRange {
  id: string;
  srcStart: number;
  srcEnd: number;
  recStart: number;
  duration: number;
  kept: boolean;
  reason?: "speech" | "silence" | "breath" | "mistake" | "command" | "retake" | "protected_media";
  beforeText?: string;
  text?: string;
  afterText?: string;
  commandInstruction?: string;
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
}

export interface AudioMetrics {
  integratedLufs: number;
  truePeakDbtp: number;
  sampleRate: number;
  channels: number;
  profile: MicProfile;
  denoiser: "deepfilternet3" | "rnnoise_arnndn" | "ffmpeg_afftdn" | "auphonic" | "bypass";
  noiseFloorDbfs?: number;
  postNoiseFloorDbfs?: number;
  postHissFloorDbfs?: number;
  snrDb?: number;
}

export interface ColorMetrics {
  detectedLog: string | null;
  detectedHdr?: "PQ" | "HLG" | null;
  hdrApplied?: boolean;
  level: ColorGradeLevel;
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
  kind: "first_cut" | "apply_cut_feedback" | "master_audio_color" | "plan_beats" | "render_motion" | "export_nle" | "setup_tool" | "agent_run";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progressPct: number;
  stageLabel: string;
  logs: string[];
  exportWarning?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}
