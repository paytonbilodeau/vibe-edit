import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The managed Python environment for the engine. It lives in the same app-local folder the desktop
 * shell uses, so the CLI, the Studio server and the desktop app all run the same interpreter:
 *   macOS    ~/Library/Application Support/com.vibeeditors.vibeedit/python-env
 *   Windows  %LOCALAPPDATA%\com.vibeeditors.vibeedit\python-env
 *   Linux    ${XDG_DATA_HOME:-~/.local/share}/com.vibeeditors.vibeedit/python-env
 * VIBE_EDIT_APP_DATA moves the whole folder; VIBE_EDIT_PYTHON_ENV moves only the environment.
 */
export const APP_ID = "com.vibeeditors.vibeedit";

export function appDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()): string {
  if (env.VIBE_EDIT_APP_DATA) return path.resolve(env.VIBE_EDIT_APP_DATA);
  if (platform === "darwin") return path.join(home, "Library", "Application Support", APP_ID);
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), APP_ID);
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), APP_ID);
}

export function pythonEnvDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()): string {
  return env.VIBE_EDIT_PYTHON_ENV ? path.resolve(env.VIBE_EDIT_PYTHON_ENV) : path.join(appDataDir(env, platform, home), "python-env");
}

export function pythonEnvPython(envDir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.join(envDir, "Scripts", "python.exe") : path.join(envDir, "bin", "python3");
}

/** The managed environment's interpreter when it exists, else null. */
export function managedPython(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()): string | null {
  const py = pythonEnvPython(pythonEnvDir(env, platform, home), platform);
  return existsSync(py) ? py : null;
}

/** Engine interpreter: VIBE_EDIT_PYTHON, else the managed environment, else python3 (python on Windows). */
export function defaultPython(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  return env.VIBE_EDIT_PYTHON ?? managedPython(env, platform) ?? (platform === "win32" ? "python" : "python3");
}
