import { existsSync, readFileSync, realpathSync } from "node:fs";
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

const userFfmpeg = Boolean(process.env.VIBE_FFMPEG);
const userFfprobe = Boolean(process.env.VIBE_FFPROBE);

/**
 * Set VIBE_FFMPEG and VIBE_FFPROBE from the pinned toolchain when they are unset and the files still exist.
 * `afterInstall` also replaces a value Vibe Edit chose itself earlier in this process (never one the user set).
 */
export function pinMediaTools(env: NodeJS.ProcessEnv = process.env, opts: { afterInstall?: boolean } = {}): { ffmpeg?: string; ffprobe?: string } {
  const tc = readToolchain(env);
  const out: { ffmpeg?: string; ffprobe?: string } = {};
  if (!tc?.ffmpeg || !tc.ffprobe || !existsSync(tc.ffmpeg) || !existsSync(tc.ffprobe)) return out;
  const replace = (explicit: boolean) => opts.afterInstall && !(env === process.env && explicit);
  if (!env.VIBE_FFMPEG || replace(userFfmpeg)) env.VIBE_FFMPEG = out.ffmpeg = tc.ffmpeg;
  if (!env.VIBE_FFPROBE || replace(userFfprobe)) env.VIBE_FFPROBE = out.ffprobe = tc.ffprobe;
  // MLX Whisper launches "ffmpeg" by name. Only put our own private tools directory on
  // the child process PATH, never an arbitrary directory named in a user's pin.
  if (out.ffmpeg && process.platform === "darwin") {
    const dir = path.dirname(out.ffmpeg);
    const tools = path.join(appDataDir(env), "tools");
    if (path.basename(dir).startsWith("ffmpeg-") && existsSync(tools)
        && path.dirname(dir) === realpathSync(tools) && env.PATH?.split(path.delimiter)[0] !== dir) {
      env.PATH = [dir, env.PATH].filter(Boolean).join(path.delimiter);
    }
  }
  return out;
}

// Load the saved pair before any CLI, Studio or MCP probe. Python jobs inherit this choice.
pinMediaTools();

/** Match the engine's fallback on a first run, before setup has saved a pair. */
export function mediaTool(name: "ffmpeg" | "ffprobe"): string {
  const selected = process.env[`VIBE_${name.toUpperCase()}`];
  if (selected) return selected;
  for (const dir of ["/opt/homebrew/opt/ffmpeg-full/bin", "/usr/local/opt/ffmpeg-full/bin"]) {
    const file = path.join(dir, name);
    if (existsSync(file)) return file;
  }
  return name;
}
