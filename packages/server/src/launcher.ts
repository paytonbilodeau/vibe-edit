import { existsSync, lstatSync, promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import type { Paths } from "./paths.js";
import { tempName, writeNew } from "./setup-files.js";
import { checkCancelled } from "./skills-install.js";

/**
 * The stable launcher every AI client runs: <Vibe Edit home>/bin/vibe-edit (vibe-edit.cmd on Windows).
 *
 * A client entry that names a Node binary breaks when a package manager moves that binary (a Homebrew upgrade
 * removes the old Cellar folder, nvm switches versions). The launcher looks for Node 22.6 or newer each time it
 * starts, in stable places first, then runs the installed Vibe Edit CLI with the same arguments. Setup rewrites
 * it whenever Vibe Edit moves, so client configs never need to change.
 */

export const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 6;
const MIN_NODE = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`;
const CHECK_NODE = `const [major, minor] = process.versions.node.split(/\\./).map(Number); process.exit(major > ${MIN_NODE_MAJOR} || (major === ${MIN_NODE_MAJOR} && minor >= ${MIN_NODE_MINOR}) ? 0 : 1)`;

export function launcherPath(paths: Pick<Paths, "home">, platform: NodeJS.Platform = process.platform): string {
  return path.join(paths.home, "bin", platform === "win32" ? "vibe-edit.cmd" : "vibe-edit");
}

/** The MCP entry for a client: the launcher in MCP mode. Windows runs .cmd files through cmd.exe. */
export function launcherEntry(paths: Pick<Paths, "home">, platform: NodeJS.Platform = process.platform): { command: string; args: string[] } {
  const file = launcherPath(paths, platform);
  return platform === "win32" ? { command: "cmd", args: ["/d", "/c", file, "mcp"] } : { command: file, args: ["mcp"] };
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export interface LauncherOptions {
  /** The Vibe Edit library this launcher belongs to. AI apps then open the same library setup used. */
  home?: string;
  node?: string;
  toolDirs?: string[];
  /** Prefix for the fixed system locations (/opt/homebrew/bin/node and so on). Tests point it at a fake tree. */
  root?: string;
}

/** POSIX launcher. Candidates go stable links first, then PATH, then version managers. */
export function posixLauncher(cliPath: string, opts: LauncherOptions = {}): string {
  const r = opts.root ?? "";
  const sys = (p: string) => shQuote(r + p);
  const home = opts.home
    ? `if [ -z "\${VIBE_EDIT_HOME:-}" ]; then VIBE_EDIT_HOME=${shQuote(opts.home)}; export VIBE_EDIT_HOME; fi\n`
    : "";
  return `#!/bin/sh
# Vibe Edit launcher. AI apps run this file, so their connection keeps working after Node or Vibe Edit updates.
# It finds Node ${MIN_NODE} or newer each time it starts, then runs the Vibe Edit CLI with the same arguments.
# Written by vibe-edit setup. Repair it with: vibe-edit setup-mcp --repair
export PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1
CLI=${shQuote(cliPath)}
${home}${opts.toolDirs?.length ? `PATH=${shQuote(opts.toolDirs.join(":"))}:"$PATH"; export PATH\n` : ""}if [ ! -f "$CLI" ]; then
  echo "Vibe Edit is not installed at $CLI. Install it again, then run: vibe-edit setup-mcp --repair" >&2
  exit 1
fi
good() {
  [ -n "$1" ] && [ -x "$1" ] && [ ! -d "$1" ] &&
    "$1" -e '${CHECK_NODE}' >/dev/null 2>&1
}
pick() {
  for n in "$@"; do
    if good "$n"; then NODE=$n; return 0; fi
  done
  return 1
}
NODE=
pick "\${VIBE_EDIT_NODE:-}" ${shQuote(opts.node ?? "")} ${sys("/opt/homebrew/bin/node")} ${sys("/usr/local/bin/node")} ||
  pick "$(command -v node 2>/dev/null)" ||
  pick "\${VOLTA_HOME:-$HOME/.volta}/bin/node" ||
  pick "\${ASDF_DATA_DIR:-$HOME/.asdf}/shims/node" "$HOME/.local/share/mise/shims/node" ||
  pick "\${FNM_DIR:-$HOME/.local/share/fnm}/aliases/default/bin/node" \\
    "$HOME/Library/Application Support/fnm/aliases/default/bin/node" ||
  pick "\${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin/node ||
  pick "\${FNM_DIR:-$HOME/.local/share/fnm}"/node-versions/v*/installation/bin/node \\
    "$HOME/Library/Application Support/fnm/node-versions"/v*/installation/bin/node ||
  pick ${sys("/usr/bin/node")} ${sys("/snap/bin/node")}
if [ -z "$NODE" ]; then
  echo "Vibe Edit needs Node.js ${MIN_NODE} or newer. Install Node.js 22 LTS from https://nodejs.org/dist/latest-v22.x/ and restart your AI app." >&2
  exit 1
fi
case "$NODE" in /*) PATH="\${NODE%/*}:$PATH"; export PATH ;; esac
exec "$NODE" "$CLI" "$@"
`;
}

/** Windows launcher (cmd.exe). Same idea: stable install folders first, then version managers, then PATH. */
export function windowsLauncher(cliPath: string, opts: LauncherOptions = {}): string {
  const lines = [
    "@echo off",
    "rem Vibe Edit launcher. AI apps run this file, so their connection keeps working after Node or Vibe Edit updates.",
    `rem It finds Node ${MIN_NODE} or newer each time it starts, then runs the Vibe Edit CLI with the same arguments.`,
    "rem Written by vibe-edit setup. Repair it with: vibe-edit setup-mcp --repair",
    "setlocal DisableDelayedExpansion",
    'set "PYTHONDONTWRITEBYTECODE=1"',
    'set "PYTHONNOUSERSITE=1"',
    ...(opts.toolDirs?.length ? [`set "PATH=${opts.toolDirs.join(";").replaceAll("%", "%%")};%PATH%"`] : []),
    `set "CLI=${cliPath}"`,
    ...(opts.home ? [`if not defined VIBE_EDIT_HOME set "VIBE_EDIT_HOME=${opts.home}"`] : []),
    "if not exist \"%CLI%\" goto nocli",
    "set \"NODE=\"",
    "call :check \"%VIBE_EDIT_NODE%\"",
    ...(opts.node ? [`if not defined NODE call :check "${opts.node.replaceAll("%", "%%")}"`] : []),
    "if not defined NODE call :check \"%ProgramFiles%\\nodejs\\node.exe\"",
    "if not defined NODE call :check \"%NVM_SYMLINK%\\node.exe\"",
    "if not defined NODE call :check \"%VOLTA_HOME%\\bin\\node.exe\"",
    "if not defined NODE call :check \"%LOCALAPPDATA%\\Volta\\bin\\node.exe\"",
    "if not defined NODE call :check \"%LOCALAPPDATA%\\Programs\\nodejs\\node.exe\"",
    "if not defined NODE for /f \"delims=\" %%N in ('where node 2^>nul') do if not defined NODE call :check \"%%N\"",
    "if not defined NODE goto nonode",
    'for %%N in ("%NODE%") do set "PATH=%%~dpN;%PATH%"',
    "\"%NODE%\" \"%CLI%\" %*",
    "exit /b %errorlevel%",
    ":check",
    "if \"%~1\"==\"\" goto :eof",
    "if not exist \"%~1\" goto :eof",
    `"%~1" -e "${CHECK_NODE}" >nul 2>&1 && set "NODE=%~1"`,
    "goto :eof",
    ":nocli",
    "echo Vibe Edit is not installed at %CLI%. Install it again, then run: vibe-edit setup-mcp --repair 1>&2",
    "exit /b 1",
    ":nonode",
    `echo Vibe Edit needs Node.js ${MIN_NODE} or newer. Install Node.js 22 LTS from https://nodejs.org/dist/latest-v22.x/ and restart your AI app. 1>&2`,
    "exit /b 1",
  ];
  return lines.join("\r\n") + "\r\n";
}

/** A GUI host can start with no user PATH at all. Reuse only the release's verified private tools. */
function bundledTools(cliPath: string): LauncherOptions {
  const repo = path.resolve(path.dirname(cliPath), "../../..");
  if (!existsSync(path.join(repo, "manifest.json"))) return {};
  const spec = JSON.parse(readFileSync(path.join(repo, "scripts/prerequisites.json"), "utf8"));
  const pins = spec[process.platform + "-" + process.arch] ?? {};
  const toolDirs: string[] = [];
  for (const name of ["python", "ffmpeg"]) {
    const hash = pins[name]?.sha256;
    if (!/^[a-f0-9]{64}$/.test(hash)) continue;
    const tool = path.resolve(repo, "../../tools", name + "-" + hash.slice(0, 16));
    const bin = process.platform === "win32" && name === "python" ? tool : path.join(tool, "bin");
    if (existsSync(bin) && lstatSync(tool).isDirectory() && lstatSync(bin).isDirectory()) toolDirs.push(bin);
  }
  return { node: process.execPath, toolDirs };
}

export function launcherScript(cliPath: string, platform: NodeJS.Platform = process.platform, opts: LauncherOptions = {}): string {
  const launch = { ...bundledTools(cliPath), ...opts };
  return platform === "win32" ? windowsLauncher(cliPath, launch) : posixLauncher(cliPath, launch);
}

export interface LauncherResult {
  path: string;
  cliPath: string;
  changed: boolean;
  dryRun: boolean;
}

/**
 * Write or refresh the launcher. Idempotent; points at this install's CLI. The new launcher is written under a
 * hidden name first. With a signal, a cancel before the swap leaves the old launcher (or none) and throws
 * SetupCancelled; once swapped, the change is reported by the caller.
 */
export async function ensureLauncher(
  paths: Pick<Paths, "home" | "cliPath">,
  opts: { dryRun?: boolean; platform?: NodeJS.Platform; signal?: AbortSignal } = {},
): Promise<LauncherResult> {
  const platform = opts.platform ?? process.platform;
  const file = launcherPath(paths, platform);
  const text = launcherScript(paths.cliPath, platform, { home: paths.home });
  let current: string | null = null;
  try {
    current = await fs.readFile(file, "utf8");
  } catch {
    current = null;
  }
  const changed = current !== text;
  if (changed && !opts.dryRun) {
    checkCancelled(opts.signal);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = tempName(file, "new");
    await writeNew(tmp, text, 0o755);
    try {
      checkCancelled(opts.signal);
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }
  if (!opts.dryRun && platform !== "win32" && existsSync(file)) await fs.chmod(file, 0o755);
  return { path: file, cliPath: paths.cliPath, changed, dryRun: Boolean(opts.dryRun) };
}

/** The CLI path a launcher file runs, or null when the file is missing or not ours. */
export async function launcherTarget(file: string): Promise<string | null> {
  try {
    const text = await fs.readFile(file, "utf8");
    const sh = /^CLI='((?:[^']|'\\'')*)'$/m.exec(text);
    if (sh) return sh[1].replace(/'\\''/g, "'");
    const cmd = /^set "CLI=(.*)"\r?$/m.exec(text);
    return cmd ? cmd[1] : null;
  } catch {
    return null;
  }
}

/** A Vibe Edit install a CLI path belongs to: its folder and version, or null when it is not one. */
export function vibeEditCopy(cliPath: string): { root: string; version: string } | null {
  if (!existsSync(cliPath)) return null;
  const root = path.resolve(path.dirname(cliPath), "..", "..", "..");
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { name?: string; version?: string };
    if (pkg.name !== "vibe-edit" || typeof pkg.version !== "string") return null;
    if (!existsSync(path.join(root, "engine", "cut_engine.py"))) return null;
    return { root, version: pkg.version };
  } catch {
    return null;
  }
}

/** Compare two Vibe Edit versions such as 3.2.0, 3.2.1 and 3.2.1-edge.4. A release sorts after its edge builds. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ""] = v.trim().replace(/^v/, "").split("-", 2);
    const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    const run = /(\d+)$/.exec(pre);
    return { nums: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0], pre, run: run ? Number(run[1]) : 0 };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (!x.pre !== !y.pre) return x.pre ? -1 : 1;
  return x.run === y.run ? 0 : x.run < y.run ? -1 : 1;
}
