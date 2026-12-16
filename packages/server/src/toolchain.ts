import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { appDataDir } from "./python-env.js";

/**
 * One FFmpeg for every surface. `vibe-edit setup` records the FFmpeg it verified (one with the caption and title
 * filters) in <app data>/toolchain.json. The CLI, the Studio server, the MCP server and the desktop app read it at
 * start, so doctor and every job run the same binary even when a GUI app sees a different PATH than a terminal.
 * An explicit VIBE_FFMPEG / VIBE_FFPROBE always wins.
 */

export const TOOLCHAIN_FILE = "toolchain.json";

export interface Toolchain {
  ffmpeg?: string;
  ffprobe?: string;
  updatedAt?: string;
}

export function toolchainPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(appDataDir(env), TOOLCHAIN_FILE);
}

export function readToolchain(env: NodeJS.ProcessEnv = process.env): Toolchain | null {
  try {
    const data = JSON.parse(readFileSync(toolchainPath(env), "utf8")) as Toolchain;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/** True when the user set VIBE_FFMPEG themselves before Vibe Edit started; setup never overrides that. */
const userPinned = Boolean(process.env.VIBE_FFMPEG);

/**
 * Set VIBE_FFMPEG and VIBE_FFPROBE from the pinned toolchain when they are unset and the files still exist.
 * `afterInstall` also replaces a value Vibe Edit chose itself earlier in this process (never one the user set).
 */
export function pinMediaTools(env: NodeJS.ProcessEnv = process.env, opts: { afterInstall?: boolean } = {}): { ffmpeg?: string; ffprobe?: string } {
  const tc = readToolchain(env);
  const out: { ffmpeg?: string; ffprobe?: string } = {};
  if (!tc?.ffmpeg || !tc.ffprobe || !existsSync(tc.ffmpeg) || !existsSync(tc.ffprobe)) return out;
  const replace = opts.afterInstall && !(env === process.env && userPinned);
  if (replace || !env.VIBE_FFMPEG) env.VIBE_FFMPEG = out.ffmpeg = tc.ffmpeg;
  if (replace || !env.VIBE_FFPROBE) env.VIBE_FFPROBE = out.ffprobe = tc.ffprobe;
  return out;
}
