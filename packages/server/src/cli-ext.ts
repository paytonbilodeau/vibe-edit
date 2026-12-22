import { SPEECH_COMMANDS } from "./cli-speech.js";
import { DIALOGUE_COMMANDS } from "./cli-dialogue.js";
import type { JobStatus } from "@vibe-edit/shared";
import { PLAN_COMMANDS } from "./cli-plan.js";
import type { Paths } from "./paths.js";
import { OPS_COMMANDS } from "./cli-ops.js";
import { AUDIO_COMMANDS } from "./cli-audio.js";
import { SOURCES_COMMANDS } from "./cli-sources.js";
import { SETUP_COMMANDS } from "./cli-setup.js";
import { MAKE_COMMANDS } from "./cli-make.js";
import { BENCH_COMMANDS } from "./cli-bench.js";
import { SCHEDULE_COMMANDS } from "./cli-schedule.js";
import { UPDATE_COMMANDS } from "./cli-update.js";
import { WATCH_COMMANDS } from "./cli-watch.js";
import type { Connection } from "./live.js";

export interface CliApi {
  request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T>;
  /** Present when no server is running and jobs run in this process. */
  waitForJob?: (jobId: string) => Promise<JobStatus>;
  /** Where requests go. `live: true` starts a background server when none runs (for Studio links). */
  connection?: (opts?: { live?: boolean }) => Promise<Connection>;
}

export interface CliContext {
  paths: Paths;
  logger?: (line: string, p?: { pct: number; label: string }) => void;
  asJson: boolean;
  /** Talks to the running Studio when one answers, otherwise to an in-process server. */
  api: () => Promise<CliApi>;
}

export interface CliCommand {
  usage: string;
  run: (rest: string[], ctx: CliContext) => Promise<void>;
}

export function flag(args: string[], name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
}

export function positionals(args: string[], valueFlags: string[]): string[] {
  const vf = new Set(valueFlags.map((f) => `--${f}`));
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (vf.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

export function outJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

/** Feature modules add commands here (one import and one spread per module). */
export const EXTENSION_COMMANDS: Record<string, CliCommand> = {
  ...DIALOGUE_COMMANDS,
  ...OPS_COMMANDS,
  ...AUDIO_COMMANDS,
  ...SOURCES_COMMANDS,
  ...PLAN_COMMANDS,
  ...SETUP_COMMANDS,
  ...MAKE_COMMANDS,
  ...BENCH_COMMANDS,
  ...WATCH_COMMANDS,
  ...SCHEDULE_COMMANDS,
  ...UPDATE_COMMANDS,
  ...SPEECH_COMMANDS,
};

export function extensionHelp(): string {
  const names = Object.keys(EXTENSION_COMMANDS).sort();
  if (!names.length) return "";
  return "\nMore commands:\n" + names.map((n) => `  vibe-edit ${EXTENSION_COMMANDS[n].usage}`).join("\n") + "\n";
}
