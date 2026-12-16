import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, promises as fs, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureLauncher, launcherEntry, launcherPath, launcherTarget, type LauncherResult } from "./launcher.js";
import type { Paths } from "./paths.js";
import { getPath, hasInlineTomlEntry, readJsonc, readTomlEntry, upsertJsonc, upsertTomlTable } from "./setup-config-edit.js";
import {
  checkCancelled, CORE_SKILLS, describeSkillDir, installSkillSet, SetupCancelled, type SkillDirResult, type SkillSet,
} from "./skills-install.js";

/**
 * AI clients that can run Vibe Edit's MCP server, each in the config location and format its own documentation
 * gives today. Every entry runs the Vibe Edit launcher (<Vibe Edit home>/bin/vibe-edit mcp), never a versioned
 * Node path, so it keeps working after Node or Vibe Edit updates. Connecting is idempotent and never touches other
 * servers. A write backs up the exact bytes it read, runs one at a time per file, and stops if another program
 * changed the file in the meantime. Only a missing file counts as empty; any other read error stops the change.
 */

export const SERVER_NAME = "vibe-edit";

export type ClientId =
  | "claude" | "claude-desktop" | "codex" | "antigravity" | "gemini" | "cursor" | "opencode" | "grok" | "vscode"
  | "windsurf" | "zed";

export type ConfigFormat = "json" | "jsonc" | "toml";

export interface ClientEnv {
  home: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  envPath: string;
}

type Cmd = { command: string; args: string[] };

/** A config file that can hold our entry. */
interface ConfigTarget {
  file: string;
  format: ConfigFormat;
  /** Key path of our entry inside the JSON document (TOML uses [mcp_servers.vibe-edit]). */
  keyPath?: (doc: unknown) => string[];
  entry: (cmd: string, args: string[], doc: unknown) => unknown;
}

interface ClientDef {
  id: ClientId;
  name: string;
  format: ConfigFormat;
  docsUrl: string;
  configPath: (e: ClientEnv) => string;
  keyPath?: (doc: unknown) => string[];
  entry: (cmd: string, args: string[], doc: unknown) => unknown;
  /** Older locations this client still reads. Updated only when they already hold a vibe-edit entry. */
  legacy?: (e: ClientEnv) => ConfigTarget[];
  skillsDir: ((e: ClientEnv) => string) | null;
  bins: string[];
  apps: (e: ClientEnv) => string[];
  dirs: (e: ClientEnv) => string[];
  restart: string;
  /** Extra manual step shown with the result, when the documentation leaves a choice to the user. */
  note?: (e: ClientEnv, cmd: Cmd) => string;
}

const cfgHome = (e: ClientEnv) => e.env.XDG_CONFIG_HOME || path.join(e.home, ".config");
const appData = (e: ClientEnv) => e.env.APPDATA || path.join(e.home, "AppData", "Roaming");
const localAppData = (e: ClientEnv) => e.env.LOCALAPPDATA || path.join(e.home, "AppData", "Local");
const macApp = (e: ClientEnv, name: string) =>
  e.platform === "darwin" ? [path.join("/Applications", `${name}.app`), path.join(e.home, "Applications", `${name}.app`)] : [];
const codexHome = (e: ClientEnv) => e.env.CODEX_HOME || path.join(e.home, ".codex");
const grokHome = (e: ClientEnv) => e.env.GROK_HOME || path.join(e.home, ".grok");
const copilotHome = (e: ClientEnv) => e.env.COPILOT_HOME || path.join(e.home, ".copilot");
const claudeDir = (e: ClientEnv) => e.env.CLAUDE_CONFIG_DIR || null;
const devinDir = (e: ClientEnv) => (e.platform === "win32" ? path.join(appData(e), "devin") : path.join(e.home, ".config", "devin"));
const windsurfDir = (e: ClientEnv) => path.join(e.home, ".codeium", "windsurf");

function vscodeUserDir(e: ClientEnv): string {
  if (e.platform === "darwin") return path.join(e.home, "Library", "Application Support", "Code", "User");
  if (e.platform === "win32") return path.join(appData(e), "Code", "User");
  return path.join(cfgHome(e), "Code", "User");
}

function claudeDesktopDir(e: ClientEnv): string {
  if (e.platform === "darwin") return path.join(e.home, "Library", "Application Support", "Claude");
  if (e.platform === "win32") {
    // The Microsoft Store build keeps its config in a virtualized folder.
    const msix = path.join(localAppData(e), "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude");
    return existsSync(msix) ? msix : path.join(appData(e), "Claude");
  }
  return path.join(cfgHome(e), "Claude");
}

const mcpServers = (cmd: string, args: string[]) => ({ command: cmd, args });
const mcpKey = () => ["mcpServers", SERVER_NAME];

const CLIENTS: ClientDef[] = [
  {
    id: "claude", name: "Claude Code", format: "json", docsUrl: "https://code.claude.com/docs/en/mcp",
    configPath: (e) => (claudeDir(e) ? path.join(claudeDir(e)!, ".claude.json") : path.join(e.home, ".claude.json")),
    keyPath: mcpKey,
    entry: (cmd, args) => ({ type: "stdio", command: cmd, args, env: {} }),
    skillsDir: (e) => path.join(claudeDir(e) ?? path.join(e.home, ".claude"), "skills"),
    bins: ["claude"], apps: () => [], dirs: (e) => [path.join(e.home, ".claude")],
    restart: "Start a new Claude Code session, then run /mcp to see vibe-edit.",
  },
  {
    id: "claude-desktop", name: "Claude Desktop", format: "json",
    docsUrl: "https://modelcontextprotocol.io/docs/develop/connect-local-servers",
    configPath: (e) => path.join(claudeDesktopDir(e), "claude_desktop_config.json"),
    keyPath: mcpKey,
    entry: mcpServers, skillsDir: null,
    bins: [], apps: (e) => [...macApp(e, "Claude"), ...(e.platform === "win32" ? [path.join(localAppData(e), "AnthropicClaude")] : [])],
    dirs: (e) => [claudeDesktopDir(e)],
    restart: "Quit Claude Desktop fully and open it again.",
    note: () => "Claude Desktop loads skills as uploads: zip a skill folder from the repo's skills/ folder and add it in Customize > Skills.",
  },
  {
    id: "codex", name: "Codex", format: "toml", docsUrl: "https://developers.openai.com/codex/mcp",
    configPath: (e) => path.join(codexHome(e), "config.toml"),
    entry: mcpServers,
    skillsDir: (e) => path.join(e.home, ".agents", "skills"),
    bins: ["codex"], apps: (e) => macApp(e, "Codex"), dirs: (e) => [codexHome(e)],
    restart: "Start a new Codex session, then run /mcp to see vibe-edit.",
  },
  {
    id: "antigravity", name: "Antigravity", format: "json",
    docsUrl: "https://antigravity.google/docs/mcp",
    configPath: (e) => path.join(e.home, ".gemini", "config", "mcp_config.json"),
    keyPath: mcpKey,
    entry: mcpServers,
    skillsDir: (e) => path.join(e.home, ".gemini", "config", "skills"),
    bins: ["agy", "antigravity"], apps: (e) => macApp(e, "Antigravity"),
    dirs: (e) => [path.join(e.home, ".gemini", "antigravity"), path.join(e.home, ".gemini", "config")],
    restart: "Open the MCP servers panel in Antigravity and refresh, or restart the app.",
  },
  {
    id: "gemini", name: "Gemini CLI", format: "jsonc",
    docsUrl: "https://geminicli.com/docs/tools/mcp-server/",
    configPath: (e) => path.join(e.home, ".gemini", "settings.json"),
    keyPath: mcpKey,
    entry: mcpServers,
    skillsDir: (e) => path.join(e.home, ".gemini", "skills"),
    bins: ["gemini"], apps: () => [], dirs: () => [],
    restart: "Start a new Gemini CLI session, then run /mcp to see vibe-edit.",
  },
  {
    id: "cursor", name: "Cursor", format: "json", docsUrl: "https://cursor.com/docs/context/mcp",
    configPath: (e) => path.join(e.home, ".cursor", "mcp.json"),
    keyPath: mcpKey,
    entry: (cmd, args) => ({ type: "stdio", command: cmd, args }),
    skillsDir: (e) => path.join(e.home, ".cursor", "skills"),
    bins: ["cursor", "cursor-agent"], apps: (e) => [...macApp(e, "Cursor"), ...macApp(e, "Cursor Pro")],
    dirs: (e) => [path.join(e.home, ".cursor")],
    restart: "Open Cursor Settings, MCP, and switch vibe-edit on if it is off.",
  },
  {
    id: "opencode", name: "OpenCode", format: "jsonc", docsUrl: "https://opencode.ai/docs/mcp-servers/",
    configPath: (e) => {
      const dir = path.join(cfgHome(e), "opencode");
      const json = path.join(dir, "opencode.json");
      const jsonc = path.join(dir, "opencode.jsonc");
      return !existsSync(json) && existsSync(jsonc) ? jsonc : json;
    },
    keyPath: (doc) => (getPath(doc, ["mcp", "servers"]) && typeof getPath(doc, ["mcp", "servers"]) === "object"
      ? ["mcp", "servers", SERVER_NAME] : ["mcp", SERVER_NAME]),
    entry: (cmd, args) => ({ type: "local", command: [cmd, ...args], enabled: true }),
    skillsDir: (e) => path.join(cfgHome(e), "opencode", "skills"),
    bins: ["opencode"], apps: () => [], dirs: (e) => [path.join(cfgHome(e), "opencode")],
    restart: "Start a new OpenCode session.",
  },
  {
    id: "grok", name: "Grok Build", format: "toml", docsUrl: "https://docs.grok.com/build/features/mcp-servers",
    configPath: (e) => path.join(grokHome(e), "config.toml"),
    entry: mcpServers,
    skillsDir: (e) => path.join(grokHome(e), "skills"),
    bins: ["grok"], apps: (e) => macApp(e, "Grok Build"), dirs: (e) => [grokHome(e)],
    restart: "Start a new Grok Build session, then run /mcps to see vibe-edit.",
  },
  {
    id: "vscode", name: "VS Code (Copilot)", format: "json",
    docsUrl: "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
    configPath: (e) => path.join(copilotHome(e), "mcp-config.json"),
    keyPath: mcpKey,
    entry: mcpServers,
    legacy: (e) => [{
      file: path.join(vscodeUserDir(e), "mcp.json"), format: "jsonc",
      keyPath: () => ["servers", SERVER_NAME], entry: (cmd, args) => ({ type: "stdio", command: cmd, args }),
    }],
    skillsDir: (e) => path.join(copilotHome(e), "skills"),
    bins: ["code"], apps: (e) => macApp(e, "Visual Studio Code"), dirs: (e) => [copilotHome(e), vscodeUserDir(e)],
    restart: "Run MCP: List Servers in VS Code and start vibe-edit.",
    note: (e, cmd) => `If your VS Code still reads the editor file, run MCP: Open User Configuration and add under "servers": "${SERVER_NAME}": ${JSON.stringify({ type: "stdio", ...cmd })}. File: ${path.join(vscodeUserDir(e), "mcp.json")}`,
  },
  {
    id: "windsurf", name: "Devin Desktop (formerly Windsurf)", format: "json", docsUrl: "https://docs.devin.ai/desktop/cascade/mcp",
    configPath: (e) => path.join(devinDir(e), "mcp_config.json"),
    keyPath: mcpKey,
    entry: mcpServers,
    legacy: (e) => [{ file: path.join(windsurfDir(e), "mcp_config.json"), format: "json", keyPath: mcpKey, entry: mcpServers }],
    skillsDir: (e) => path.join(devinDir(e), "skills"),
    bins: ["devin", "windsurf"], apps: (e) => [...macApp(e, "Devin"), ...macApp(e, "Windsurf")],
    dirs: (e) => [devinDir(e), windsurfDir(e)],
    restart: "Refresh the MCP list in the Cascade settings, or restart the app.",
    note: (e) => `Older Windsurf builds read ${path.join(windsurfDir(e), "mcp_config.json")}. If vibe-edit does not appear, add the same entry there.`,
  },
  {
    id: "zed", name: "Zed", format: "jsonc", docsUrl: "https://zed.dev/docs/ai/mcp",
    configPath: (e) => (e.platform === "win32" ? path.join(appData(e), "Zed", "settings.json") : path.join(cfgHome(e), "zed", "settings.json")),
    keyPath: () => ["context_servers", SERVER_NAME],
    entry: (cmd, args) => ({ command: cmd, args, env: {} }),
    skillsDir: null,
    bins: ["zed", "zeditor"], apps: (e) => macApp(e, "Zed"),
    dirs: (e) => [e.platform === "win32" ? path.join(appData(e), "Zed") : path.join(cfgHome(e), "zed")],
    restart: "Zed loads it right away; check the Agent panel settings.",
  },
];

export const CLIENT_IDS: ClientId[] = CLIENTS.map((c) => c.id);
const ALIASES: Record<string, ClientId> = {
  "claude-code": "claude", copilot: "vscode", "vs-code": "vscode", devin: "windsurf", "devin-desktop": "windsurf",
  "grok-build": "grok",
};

export function resolveClientId(id: string): ClientId | null {
  const k = id.toLowerCase();
  const v = ALIASES[k] ?? k;
  return (CLIENT_IDS as string[]).includes(v) ? (v as ClientId) : null;
}

/**
 * Environment for config lookups. When the user home is overridden (tests, sandboxes), redirect
 * variables like CODEX_HOME or APPDATA are ignored so nothing outside that home is touched.
 */
export function clientEnv(paths: Paths, overrides: Partial<ClientEnv> = {}): ClientEnv {
  const realHome = paths.userHome === os.homedir();
  const keep = ["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "CODEX_HOME", "GROK_HOME", "CLAUDE_CONFIG_DIR", "COPILOT_HOME"];
  const env: NodeJS.ProcessEnv = {};
  if (realHome) for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return { home: paths.userHome, platform: process.platform, env, envPath: process.env.PATH ?? "", ...overrides };
}

function whichIn(bin: string, e: ClientEnv): string | null {
  const exts = e.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of e.envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try {
        accessSync(p, constants.X_OK);
        if (statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * A Node path that survives upgrades: the first PATH entry that resolves to this same binary, instead of the
 * versioned folder (a Homebrew Cellar path, for example) it really lives in. Client entries use the launcher;
 * this stays for callers that still need a Node path.
 */
export function stableNodePath(execPath = process.execPath, envPath = process.env.PATH ?? "", platform = process.platform): string {
  let real: string;
  try {
    real = realpathSync(execPath);
  } catch {
    return execPath;
  }
  const names = platform === "win32" ? ["node.exe", "node"] : ["node"];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        if (realpathSync(p) === real) return p;
      } catch {
        /* not here */
      }
    }
  }
  return execPath;
}

/** The command every client runs: the Vibe Edit launcher in MCP mode. */
export function mcpCommand(paths: Pick<Paths, "home">, platform: NodeJS.Platform = process.platform): Cmd {
  return launcherEntry(paths, platform);
}

/** A generic entry for any MCP client that is not listed. */
export function genericEntry(paths: Pick<Paths, "home">, platform: NodeJS.Platform = process.platform): string {
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: mcpCommand(paths, platform) } }, null, 2);
}

export interface LauncherStatus {
  path: string;
  exists: boolean;
  /** The CLI the launcher runs, when it is ours. */
  target: string | null;
  current: boolean;
}

export async function launcherStatus(paths: Pick<Paths, "home" | "cliPath">, platform: NodeJS.Platform = process.platform): Promise<LauncherStatus> {
  const file = launcherPath(paths, platform);
  const target = await launcherTarget(file);
  return { path: file, exists: existsSync(file), target, current: target === paths.cliPath };
}

export interface ClientStatus {
  id: ClientId;
  name: string;
  detected: boolean;
  evidence: string[];
  configPath: string;
  configExists: boolean;
  format: ConfigFormat;
  configured: boolean;
  /** True when every vibe-edit entry runs the launcher and the launcher runs this install. */
  current: boolean;
  /** Configured but not current: `vibe-edit setup-mcp --repair` fixes it. */
  stale: boolean;
  /** Why the entry will not work as it stands, in plain words. */
  problem?: string;
  /** Older config files that also hold a vibe-edit entry. */
  legacyPaths: string[];
  configError?: string;
  skillsDir: string | null;
  /** True when the core skills are in the client's skills folder. */
  skillsInstalled: boolean;
  docsUrl: string;
  restart: string;
  note?: string;
}

interface ConfigBytes {
  bytes: Buffer;
  text: string;
}

/** Read a config file. Only a missing file is absent (null); any other failure throws, so it is never taken as empty. */
async function readConfig(file: string): Promise<ConfigBytes | null> {
  try {
    const bytes = await fs.readFile(file);
    return { bytes, text: bytes.toString("utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`Could not read ${file} (${code ?? (err as Error).message}).`);
  }
}

/** Text of a config file for a status read: null when missing, an error message for any other failure. */
async function readText(file: string): Promise<{ text: string | null; error?: string }> {
  try {
    return { text: (await readConfig(file))?.text ?? null };
  } catch (err) {
    return { text: null, error: (err as Error).message };
  }
}

function readEntry(t: Pick<ConfigTarget, "format" | "keyPath">, text: string): { entry: unknown; error?: string } {
  try {
    if (t.format === "toml") return { entry: readTomlEntry(text, "mcp_servers", SERVER_NAME) ?? undefined };
    const doc = readJsonc(text);
    return { entry: getPath(doc, t.keyPath!(doc)) };
  } catch (err) {
    return { entry: undefined, error: (err as Error).message };
  }
}

/** Command and args of an entry in any of the client formats. */
function entryCommand(entry: unknown): { command?: string; args: string[]; off: boolean } {
  if (!entry || typeof entry !== "object") return { args: [], off: false };
  const e = entry as Record<string, unknown>;
  const off = e.enabled === false || e.disabled === true;
  if (Array.isArray(e.command)) {
    const [command, ...args] = e.command.map(String);
    return { command, args, off };
  }
  return { command: typeof e.command === "string" ? e.command : undefined, args: Array.isArray(e.args) ? e.args.map(String) : [], off };
}

/** Why an entry is not current, or undefined when it runs this install's launcher. */
function entryProblem(entry: unknown, want: Cmd, launcher: LauncherStatus, paths: Pick<Paths, "cliPath">): string | undefined {
  const { command, args, off } = entryCommand(entry);
  if (!command) return "The vibe-edit entry has no command.";
  if (command === want.command && JSON.stringify(args) === JSON.stringify(want.args)) {
    if (off) return "The vibe-edit entry is switched off.";
    if (!launcher.exists) return `The launcher ${launcher.path} is missing.`;
    if (!launcher.current) return "The launcher runs another copy of Vibe Edit.";
    return undefined;
  }
  if (path.isAbsolute(command) && !existsSync(command)) return `It runs ${command}, which no longer exists.`;
  const script = args.find((a) => /\.(c|m)?js$/.test(a));
  if (script && path.isAbsolute(script) && !existsSync(script)) return `It runs ${script}, which no longer exists.`;
  if (script && path.resolve(script) !== paths.cliPath) return "It runs another copy of Vibe Edit.";
  if (off) return "The vibe-edit entry is switched off.";
  return "It names a Node binary directly, which breaks when Node is upgraded or moved.";
}

export async function clientStatus(def: ClientDef, paths: Paths, e: ClientEnv, launcher?: LauncherStatus): Promise<ClientStatus> {
  const evidence: string[] = [];
  for (const b of def.bins) {
    const p = whichIn(b, e);
    if (p) evidence.push(p);
  }
  for (const a of def.apps(e)) if (existsSync(a)) evidence.push(a);
  for (const d of def.dirs(e)) if (existsSync(d)) evidence.push(d);
  const want = mcpCommand(paths, e.platform);
  const launch = launcher ?? (await launcherStatus(paths, e.platform));
  const configPath = def.configPath(e);
  const { text, error: readError } = await readText(configPath);
  const cur = text === null ? { entry: undefined } : readEntry(def, text);
  const errors = [readError ?? cur.error].filter((x): x is string => Boolean(x));
  const problems: string[] = [];
  let configured = Boolean(cur.entry);
  if (cur.entry) {
    const p = entryProblem(cur.entry, want, launch, paths);
    if (p) problems.push(p);
  }
  const legacyPaths: string[] = [];
  for (const t of def.legacy?.(e) ?? []) {
    const { text: lt, error: le0 } = await readText(t.file);
    if (le0) errors.push(le0);
    if (lt === null) continue;
    const le = readEntry(t, lt);
    if (!le.entry) continue;
    legacyPaths.push(t.file);
    configured = true;
    const p = entryProblem(le.entry, want, launch, paths);
    if (p) problems.push(`${t.file}: ${p}`);
  }
  const skillsDir = def.skillsDir ? def.skillsDir(e) : null;
  const current = configured && !problems.length;
  return {
    id: def.id,
    name: def.name,
    detected: evidence.length > 0 || text !== null || Boolean(readError) || legacyPaths.length > 0,
    evidence,
    configPath,
    configExists: text !== null || Boolean(readError),
    format: def.format,
    configured,
    current,
    stale: configured && !current,
    ...(problems.length ? { problem: problems.join(" ") } : {}),
    legacyPaths,
    ...(errors.length ? { configError: errors.join(" ") } : {}),
    skillsDir,
    skillsInstalled: Boolean(skillsDir && CORE_SKILLS.every((s) => existsSync(path.join(skillsDir, s, "SKILL.md")))),
    docsUrl: def.docsUrl,
    restart: def.restart,
    ...(def.note ? { note: def.note(e, want) } : {}),
  };
}

export async function listClients(paths: Paths, overrides: Partial<ClientEnv> = {}): Promise<ClientStatus[]> {
  const e = clientEnv(paths, overrides);
  const launcher = await launcherStatus(paths, e.platform);
  return Promise.all(CLIENTS.map((d) => clientStatus(d, paths, e, launcher)));
}

// ------------------------------------------------------------------------------------ writes

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;

/** Save these exact bytes to `<file>.vibe-edit-backup-<time>`, never overwriting an older backup. */
async function backupBytes(file: string, bytes: Buffer, mode = 0o600): Promise<string> {
  const when = stamp();
  for (let n = 0; ; n++) {
    const dest = `${file}.vibe-edit-backup-${when}${n ? `-${n}` : ""}`;
    try {
      await fs.writeFile(dest, bytes, { flag: "wx", mode });
      return dest;
    } catch (err) {
      if (errCode(err) !== "EEXIST" || n > 1000) throw err;
    }
  }
}

/** Copy the file to `<file>.vibe-edit-backup-<time>` (never overwriting an older backup). */
export async function backupFile(file: string): Promise<string> {
  const target = await fs.realpath(file);
  return backupBytes(file, await fs.readFile(target), (await fs.stat(target)).mode & 0o777);
}

/** The real file behind any symlinks, and its permission bits (0600 for a new file). */
async function realTarget(file: string): Promise<{ target: string; mode: number }> {
  try {
    const target = await fs.realpath(file);
    return { target, mode: (await fs.stat(target)).mode & 0o777 };
  } catch (err) {
    if (errCode(err) !== "ENOENT") throw err;
    await fs.mkdir(path.dirname(file), { recursive: true });
    return { target: file, mode: 0o600 };
  }
}

/** A new temporary file beside the target, created exclusively. */
async function writeTemp(target: string, text: string, mode: number): Promise<string> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.vibe-edit-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
  await fs.writeFile(tmp, text, { flag: "wx", mode });
  return tmp;
}

/** Write through symlinks to the real file, atomically, keeping its permission bits. */
export async function writeAtomic(file: string, text: string): Promise<void> {
  const { target, mode } = await realTarget(file);
  const tmp = await writeTemp(target, text, mode);
  try {
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

// One writer per config file in this process; a lock file covers other Vibe Edit processes.
const fileQueues = new Map<string, Promise<void>>();

async function inQueue<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const prev = fileQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  fileQueues.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileQueues.get(key) === tail) fileQueues.delete(key);
  }
}

async function lockStale(lock: string): Promise<boolean> {
  try {
    const [pid, st] = await Promise.all([fs.readFile(lock, "utf8"), fs.stat(lock)]);
    if (Date.now() - st.mtimeMs > 60_000) return true;
    process.kill(Number(pid), 0);
    return false;
  } catch (err) {
    return errCode(err) === "ESRCH" || errCode(err) === "ENOENT";
  }
}

async function withLockFile<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.vibe-edit-lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fs.writeFile(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if (errCode(err) !== "EEXIST") throw err;
      if (await lockStale(lock)) {
        await fs.rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Another Vibe Edit process is updating ${file}. Try again in a moment.`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lock, { force: true });
  }
}

interface EntryWrite {
  ok: boolean;
  action?: "create" | "update" | "unchanged";
  changed?: boolean;
  /** The entry Vibe Edit generates (command and args). Never the user's own keys or env values. */
  entry?: unknown;
  backupPath?: string;
  message?: string;
}

interface EntryPlan {
  next: string;
  changed: boolean;
  /** An entry was there before. */
  had: boolean;
  want: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** The new file text with our entry created or updated. Throws when the file cannot be edited safely. */
function planEntry(t: ConfigTarget, cmd: Cmd, existing: string): EntryPlan {
  if (t.format === "toml") {
    if (hasInlineTomlEntry(existing, "mcp_servers", SERVER_NAME)) {
      throw new Error(`${t.file} defines ${SERVER_NAME} inline. Replace it with a [mcp_servers.${SERVER_NAME}] table, then connect again`);
    }
    const had = Boolean(existing.trim()) && readTomlEntry(existing, "mcp_servers", SERVER_NAME) !== null;
    const res = upsertTomlTable(existing, "mcp_servers", SERVER_NAME, cmd);
    return { next: res.text, changed: res.changed, had, want: { command: cmd.command, args: cmd.args } };
  }
  const doc = readJsonc(existing);
  const keyPath = t.keyPath!(doc);
  const prev = getPath(doc, keyPath);
  const want = t.entry(cmd.command, cmd.args, doc) as Record<string, unknown>;
  // Keep keys the user added to our entry (env, timeouts), but switch it back on.
  const old = isObj(prev) ? prev : null;
  const merged: Record<string, unknown> = old ? { ...old, ...want } : want;
  if (old?.env && "env" in want) merged.env = old.env;
  if (merged.disabled === true) delete merged.disabled;
  if (merged.enabled === false) merged.enabled = true;
  const res = upsertJsonc(existing, keyPath, merged);
  // A strict JSON file must stay strict JSON; JSONC files must still parse.
  let strict = t.format === "json";
  if (strict && existing.trim()) {
    try {
      JSON.parse(existing);
    } catch {
      strict = false;
    }
  }
  if (strict) JSON.parse(res.text);
  else readJsonc(res.text);
  return { next: res.text, changed: res.changed, had: prev !== undefined, want };
}

/** Why the entry just written would not start, or undefined when it runs the command we wrote. */
function writtenProblem(t: ConfigTarget, text: string, cmd: Cmd): string | undefined {
  const { entry, error } = readEntry(t, text);
  if (error) return `the file no longer reads as ${t.format.toUpperCase()} (${error})`;
  const got = entryCommand(entry);
  if (got.command !== cmd.command || JSON.stringify(got.args) !== JSON.stringify(cmd.args)) return `the ${SERVER_NAME} entry does not hold the new command`;
  if (got.off) return `the ${SERVER_NAME} entry is still switched off`;
  return undefined;
}

interface WriteOptions {
  dryRun: boolean;
  /** Repair only: the entry must still be there; never create it. */
  requireEntry?: boolean;
  signal?: AbortSignal;
}

/**
 * Create or update our entry in one config file. Other servers, comments and user keys stay as they are. The
 * exact bytes read are backed up, the new text is checked against the file again right before it replaces it,
 * and the entry is read back afterwards.
 */
async function writeEntry(t: ConfigTarget, cmd: Cmd, opts: WriteOptions): Promise<EntryWrite> {
  return inQueue(t.file, async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      checkCancelled(opts.signal);
      let before: ConfigBytes | null;
      let plan: EntryPlan;
      try {
        before = await readConfig(t.file);
        plan = planEntry(t, cmd, before?.text ?? "");
      } catch (err) {
        const msg = (err as Error).message.replace(/\.$/, "");
        return { ok: false, message: `${/^Could not read /.test(msg) ? msg : `Could not update ${t.file}: ${msg}`}. Nothing was changed.` };
      }
      if (opts.requireEntry && !plan.had) {
        return { ok: false, message: `${t.file} no longer has a ${SERVER_NAME} entry, so there was nothing to repair. Nothing was changed.` };
      }
      const action = !before?.text.trim() ? "create" : plan.changed ? "update" : "unchanged";
      if (opts.dryRun || !plan.changed) return { ok: true, action, changed: plan.changed, entry: plan.want };
      const text = plan.next.endsWith("\n") ? plan.next : `${plan.next}\n`;
      let outcome: EntryWrite | "retry";
      try {
        const { target, mode } = await realTarget(t.file);
        outcome = await withLockFile(target, async (): Promise<EntryWrite | "retry"> => {
          let backupPath: string | undefined;
          let tmp: string | undefined;
          let replaced = false;
          try {
            if (before?.bytes.length) backupPath = await backupBytes(t.file, before.bytes, mode);
            tmp = await writeTemp(target, text, mode);
            // Another program may have changed the file since it was read: start again from its new bytes.
            const now = await readConfig(t.file);
            const same = now === null ? before === null : before !== null && now.bytes.equals(before.bytes);
            if (!same) return "retry";
            checkCancelled(opts.signal);
            await fs.rename(tmp, target);
            replaced = true;
            return { ok: true, action, changed: true, entry: plan.want, ...(backupPath ? { backupPath } : {}) };
          } catch (err) {
            if (err instanceof SetupCancelled) throw err;
            return { ok: false, message: `Could not update ${t.file} (${errCode(err)}). Nothing was changed.` };
          } finally {
            if (!replaced) {
              if (tmp) await fs.rm(tmp, { force: true });
              if (backupPath) await fs.rm(backupPath, { force: true });
            }
          }
          });
      } catch (err) {
        if (err instanceof SetupCancelled) throw err;
        const msg = err instanceof Error && /^Another Vibe Edit process/.test(err.message) ? err.message : `Could not update ${t.file} (${errCode(err)}).`;
        return { ok: false, message: `${msg} Nothing was changed.` };
      }
      if (outcome === "retry") continue;
      if (!outcome.ok) return outcome;
      // Read it back: the entry must hold the new command and be switched on.
      let problem: string | undefined;
      try {
        problem = writtenProblem(t, (await readConfig(t.file))?.text ?? "", cmd);
      } catch (err) {
        problem = (err as Error).message;
      }
      if (problem) {
        return { ...outcome, ok: false, message: `Updated ${t.file}, but ${problem}.${outcome.backupPath ? ` The previous file is at ${outcome.backupPath}.` : ""}` };
      }
      return outcome;
    }
    return { ok: false, message: `${t.file} kept changing while Vibe Edit tried to update it. Close the app that writes it, then try again. Nothing was changed.` };
  });
}

export interface ConnectOptions {
  dryRun?: boolean;
  /** Install skills into the client's skills folder (default true). */
  skills?: boolean;
  /** Which skills: the core set (default) or all of them. */
  skillSet?: SkillSet;
  env?: Partial<ClientEnv>;
  /** Write or refresh the launcher first (default true). */
  launcher?: boolean;
  /** Stops before the next file or skill and right before any replacement. */
  signal?: AbortSignal;
}

export interface ConnectClientResult {
  ok: boolean;
  client: ClientId | string;
  name?: string;
  configPath?: string;
  format?: ConfigFormat;
  action?: "create" | "update" | "unchanged";
  changed?: boolean;
  dryRun?: boolean;
  backupPath?: string;
  /** The entry Vibe Edit writes. The user's own keys and env values are never returned. */
  entry?: unknown;
  /** Older config files that held a vibe-edit entry and were brought up to date too. */
  legacyUpdated?: string[];
  skills?: SkillDirResult | null;
  launcher?: LauncherResult;
  restart?: string;
  note?: string;
  docsUrl?: string;
  message: string;
}

export interface ConnectManyResult {
  ok: boolean;
  target: string;
  dryRun: boolean;
  results: Record<string, ConnectClientResult>;
  launcher?: LauncherResult;
  /** The same entry for any other MCP client. */
  genericEntry: string;
  message: string;
}

function findDef(id: string): ClientDef | undefined {
  const cid = resolveClientId(id);
  return cid ? CLIENTS.find((c) => c.id === cid) : undefined;
}

/** What a finished connection changed, for a cancel report. */
function changedText(r: ConnectClientResult): string[] {
  const out: string[] = [];
  if (r.changed && !r.dryRun) out.push(`${r.name ?? r.client}: ${r.configPath}${r.backupPath ? ` (backup ${r.backupPath})` : ""}`);
  if (r.skills && !r.dryRun && (r.skills.installed.length || r.skills.updated.length)) {
    out.push(`skills in ${r.skills.dir}: ${[...r.skills.installed, ...r.skills.updated].join(", ")}`);
  }
  return out;
}

async function connectOne(id: string, paths: Paths, opts: ConnectOptions & { requireEntry?: boolean }): Promise<ConnectClientResult> {
  const def = findDef(id);
  if (!def) {
    return { ok: false, client: id, message: `Unknown client ${id}. Use one of: ${CLIENT_IDS.join(", ")}, all, detected.` };
  }
  const e = clientEnv(paths, opts.env);
  const file = def.configPath(e);
  const cmd = mcpCommand(paths, e.platform);
  const dryRun = Boolean(opts.dryRun);
  checkCancelled(opts.signal);
  const launcher = opts.launcher === false ? undefined : await ensureLauncher(paths, { dryRun, platform: e.platform });
  const base = {
    client: def.id, name: def.name, configPath: file, format: def.format, dryRun, restart: def.restart, docsUrl: def.docsUrl,
    ...(launcher ? { launcher } : {}), ...(def.note ? { note: def.note(e, cmd) } : {}),
  };
  const legacy = def.legacy?.(e) ?? [];
  // A repair never adds an entry the user removed. An entry that only an older config file still holds is
  // carried over to the current file, as a normal connect would.
  let requireEntry = Boolean(opts.requireEntry);
  if (requireEntry) {
    for (const t of legacy) {
      const { text } = await readText(t.file);
      if (text !== null && readEntry(t, text).entry) requireEntry = false;
    }
  }
  const w = await writeEntry({ file, format: def.format, keyPath: def.keyPath, entry: def.entry }, cmd,
    { dryRun, requireEntry, signal: opts.signal });
  if (!w.ok) {
    return { ...base, ok: false, ...(w.backupPath ? { backupPath: w.backupPath, changed: true } : {}), message: w.message ?? `Could not update ${file}.` };
  }
  const done = (): string[] => (!dryRun && w.changed ? [`${def.name}: ${file}${w.backupPath ? ` (backup ${w.backupPath})` : ""}`] : []);
  const legacyUpdated: string[] = [];
  const legacyFailed: string[] = [];
  for (const t of legacy) {
    const { text, error } = await readText(t.file);
    if (error) {
      legacyFailed.push(error);
      continue;
    }
    if (text === null || !readEntry(t, text).entry) continue;
    let lw: EntryWrite;
    try {
      lw = await writeEntry(t, cmd, { dryRun, requireEntry: true, signal: opts.signal });
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...done(), ...legacyUpdated.map((f) => `${def.name}: ${f}`)]);
      throw err;
    }
    if (lw.ok && lw.changed) legacyUpdated.push(t.file);
    else if (!lw.ok) legacyFailed.push(lw.message ?? `Could not update ${t.file}.`);
  }
  const wantSkills = opts.skills !== false && def.skillsDir;
  let skills: SkillDirResult | null = null;
  let skillError: string | undefined;
  if (wantSkills) {
    try {
      skills = await installSkillSet(paths, def.skillsDir!(e), { set: opts.skillSet ?? "core", dryRun, signal: opts.signal });
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...done(), ...legacyUpdated.map((f) => `${def.name}: ${f}`), ...err.completed]);
      skillError = (err as Error).message;
    }
  }
  const changed = Boolean(w.changed) || legacyUpdated.length > 0;
  const verb = dryRun
    ? w.action === "unchanged" ? "is already connected" : `would ${w.action} ${SERVER_NAME} in ${file}`
    : w.action === "unchanged" ? "was already connected" : `${w.action === "create" ? "created" : "updated"} ${file}`;
  const legacyText = legacyUpdated.length ? ` ${dryRun ? "Would also update" : "Also updated"} ${legacyUpdated.join(", ")}.` : "";
  const failText = [...legacyFailed, ...(skillError ? [skillError] : [])].map((m) => ` ${m}`).join("");
  const skillText = skills ? ` ${describeSkillDir(skills)}` : "";
  return {
    ...base, ok: !failText, action: w.action, changed, entry: w.entry, skills,
    ...(w.backupPath ? { backupPath: w.backupPath } : {}),
    ...(legacyUpdated.length ? { legacyUpdated } : {}),
    message: `${def.name} ${verb}.${legacyText}${skillText}${failText}${!dryRun && changed ? ` ${def.restart}` : ""}`,
  };
}

export async function connectClient(id: string, paths: Paths, opts: ConnectOptions = {}): Promise<ConnectClientResult> {
  return connectOne(id, paths, opts);
}

/** Connect one client, every client (`all`) or only the ones found on this computer (`detected`). */
export async function connectClients(target: string, paths: Paths, opts: ConnectOptions = {}): Promise<ConnectManyResult | ConnectClientResult> {
  if (target !== "all" && target !== "detected") return connectClient(target, paths, opts);
  const e = clientEnv(paths, opts.env);
  checkCancelled(opts.signal);
  const launcher = await ensureLauncher(paths, { dryRun: opts.dryRun, platform: e.platform });
  const statuses = await listClients(paths, opts.env);
  const ids = statuses.filter((s) => target === "all" || s.detected).map((s) => s.id);
  const results: Record<string, ConnectClientResult> = {};
  for (const id of ids) {
    try {
      results[id] = await connectClient(id, paths, { ...opts, launcher: false });
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...Object.values(results).flatMap(changedText), ...err.completed]);
      throw err;
    }
  }
  const failed = Object.values(results).filter((r) => !r.ok);
  const ok = ids.length - failed.length;
  return {
    ok: failed.length === 0,
    target,
    dryRun: Boolean(opts.dryRun),
    results,
    launcher,
    genericEntry: genericEntry(paths, e.platform),
    message: ids.length
      ? `${opts.dryRun ? "Checked" : "Connected"} ${ok} of ${ids.length} clients.${failed.length ? ` Not connected: ${failed.map((r) => r.name ?? r.client).join(", ")}.` : ""} Restart each app to load vibe-edit.`
      : "No AI clients were found on this computer. Add the generic entry below to your MCP client.",
  };
}

export interface RepairResult {
  ok: boolean;
  dryRun: boolean;
  launcher: LauncherResult;
  /** Clients whose entries were rewritten (or would be, on a dry run). */
  repaired: Record<string, ConnectClientResult>;
  /** Clients whose entries already worked. */
  current: string[];
  /** Problems found before the repair, by client. */
  found: Record<string, string>;
  /** Config files that could not be read or parsed, by client. They were left as they are. */
  errors: Record<string, string>;
  genericEntry: string;
  message: string;
}

/**
 * Point every existing vibe-edit entry at the launcher and refresh the launcher itself. Fixes entries that name a
 * Node binary that moved or was removed (a Homebrew Cellar folder after an upgrade, for example), entries that run
 * another copy of Vibe Edit, and switched-off entries. Clients without an entry are left alone. `target` limits the
 * repair to one client; `all` or `detected` (the default) covers every client.
 */
export async function repairClients(
  paths: Paths,
  opts: { dryRun?: boolean; env?: Partial<ClientEnv>; target?: string; signal?: AbortSignal } = {},
): Promise<RepairResult> {
  const dryRun = Boolean(opts.dryRun);
  let only: ClientId | null = null;
  if (opts.target && opts.target !== "all" && opts.target !== "detected") {
    only = resolveClientId(opts.target);
    if (!only) throw new Error(`Unknown client ${opts.target}. Use one of: ${CLIENT_IDS.join(", ")}, all.`);
  }
  const e = clientEnv(paths, opts.env);
  checkCancelled(opts.signal);
  const launcher = await ensureLauncher(paths, { dryRun, platform: e.platform });
  const before = (await listClients(paths, opts.env)).filter((s) => !only || s.id === only);
  const repaired: Record<string, ConnectClientResult> = {};
  const found: Record<string, string> = {};
  const errors: Record<string, string> = {};
  const current: string[] = [];
  for (const s of before) {
    if (s.configError) errors[s.id] = s.configError;
    if (!s.configured) continue;
    // A launcher that was just rewritten makes these entries current; they need no config change.
    const onlyLauncher = Boolean(s.problem && /launcher/i.test(s.problem) && !s.problem.includes(": "));
    if (s.current || onlyLauncher) {
      current.push(s.id);
      if (onlyLauncher) found[s.id] = s.problem!;
      continue;
    }
    if (s.problem) found[s.id] = s.problem;
    try {
      repaired[s.id] = await connectOne(s.id, paths, { dryRun, skills: false, env: opts.env, launcher: false, requireEntry: true, signal: opts.signal });
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...Object.values(repaired).flatMap(changedText), ...err.completed]);
      throw err;
    }
  }
  const failed = Object.values(repaired).filter((r) => !r.ok).length;
  const n = Object.keys(repaired).length;
  const unread = Object.keys(errors);
  const launcherText = launcher.changed ? ` ${dryRun ? "Would refresh" : "Refreshed"} the launcher at ${launcher.path}.` : "";
  const errorText = unread.length ? ` Could not read the config for ${unread.join(", ")}; fix or remove it, then repair again: ${Object.values(errors).join(" ")}` : "";
  return {
    ok: failed === 0 && !unread.length,
    dryRun,
    launcher,
    repaired,
    current,
    found,
    errors,
    genericEntry: genericEntry(paths, e.platform),
    message: n
      ? `${dryRun ? "Would repair" : "Repaired"} ${n - failed} of ${n} client entries.${launcherText}${failed ? " See the messages above for the rest." : " Restart each app to load vibe-edit."}${errorText}`
      : unread.length
        ? `No entry was repaired.${launcherText}${errorText}`
        : `Every vibe-edit entry already works.${launcherText}`,
  };
}

/** Skills folder per client id, for install-skills. */
export function clientSkillsDir(id: ClientId, paths: Paths): string | null {
  const def = CLIENTS.find((c) => c.id === id);
  return def?.skillsDir ? def.skillsDir(clientEnv(paths)) : null;
}

export interface SkillTargetDir {
  /** Client id, or `agents` for the shared ~/.agents/skills folder. */
  id: string;
  name: string;
  dir: string;
}

/**
 * Skills folders to install into: one per detected client that has a skills folder, plus the shared
 * ~/.agents/skills folder when ~/.agents exists. Falls back to ~/.agents/skills, which most clients read.
 */
export async function detectedSkillTargets(paths: Paths, overrides: Partial<ClientEnv> = {}): Promise<SkillTargetDir[]> {
  const statuses = await listClients(paths, overrides);
  const out: SkillTargetDir[] = [];
  const add = (t: SkillTargetDir) => {
    if (!out.some((o) => path.resolve(o.dir) === path.resolve(t.dir))) out.push(t);
  };
  for (const s of statuses) if (s.detected && s.skillsDir) add({ id: s.id, name: s.name, dir: s.skillsDir });
  const shared = path.join(paths.userHome, ".agents", "skills");
  if (existsSync(path.join(paths.userHome, ".agents"))) add({ id: "agents", name: "Shared agent skills", dir: shared });
  if (!out.length) add({ id: "agents", name: "Shared agent skills", dir: shared });
  return out;
}

export interface SkillsInstallResult {
  ok: boolean;
  target: string;
  set: SkillSet;
  dryRun: boolean;
  results: Array<SkillDirResult & { id: string; name: string; error?: string }>;
  installedCount: number;
  paths: string[];
  notes: string[];
  message: string;
}

/**
 * Install skills. target: `detected` (default) for every AI found here, `agents` for ~/.agents/skills, or one
 * client id. set: `core` (default) or `all`.
 */
export async function installClientSkills(
  paths: Paths,
  opts: { target?: string; set?: SkillSet; dryRun?: boolean; env?: Partial<ClientEnv>; signal?: AbortSignal } = {},
): Promise<SkillsInstallResult> {
  const target = opts.target ?? "detected";
  const set = opts.set ?? "core";
  const dryRun = Boolean(opts.dryRun);
  const notes: string[] = [];
  let dirs: SkillTargetDir[];
  if (target === "detected" || target === "all") dirs = await detectedSkillTargets(paths, opts.env);
  else if (target === "agents") dirs = [{ id: "agents", name: "Shared agent skills", dir: path.join(paths.userHome, ".agents", "skills") }];
  else {
    const def = findDef(target);
    if (!def) {
      return { ok: false, target, set, dryRun, results: [], installedCount: 0, paths: [], notes,
        message: `Unknown skills target ${target}. Use detected, agents or one of: ${CLIENT_IDS.join(", ")}.` };
    }
    if (!def.skillsDir) {
      const e = clientEnv(paths, opts.env);
      return { ok: false, target, set, dryRun, results: [], installedCount: 0, paths: [], notes: def.note ? [def.note(e, mcpCommand(paths, e.platform))] : [],
        message: `${def.name} has no skills folder on disk.${def.note ? ` ${def.note(e, mcpCommand(paths, e.platform))}` : ""}` };
    }
    dirs = [{ id: def.id, name: def.name, dir: def.skillsDir(clientEnv(paths, opts.env)) }];
  }
  const backupStamp = stamp();
  const results: SkillsInstallResult["results"] = [];
  const failed: string[] = [];
  for (const d of dirs) {
    try {
      results.push({ ...(await installSkillSet(paths, d.dir, { set, dryRun, backupStamp, signal: opts.signal })), id: d.id, name: d.name });
    } catch (err) {
      if (err instanceof SetupCancelled) {
        const done = results.filter((r) => r.installed.length + r.updated.length)
          .map((r) => `skills in ${r.dir}: ${[...r.installed, ...r.updated].join(", ")}`);
        throw new SetupCancelled([...done, ...err.completed]);
      }
      failed.push((err as Error).message);
    }
  }
  if (target === "detected" || target === "all") {
    const desk = (await listClients(paths, opts.env)).find((c) => c.id === "claude-desktop" && c.detected);
    if (desk?.note) notes.push(desk.note);
  }
  const count = results[0]?.skills.length ?? 0;
  const backups = results.flatMap((r) => r.backups);
  const failText = failed.map((m) => ` ${m}`).join("");
  return {
    ok: results.length > 0 && count > 0 && !failed.length,
    target, set, dryRun, results,
    installedCount: count,
    paths: results.map((r) => r.dir),
    notes,
    message: count
      ? `${dryRun ? "Would install" : "Installed"} ${count} ${set === "core" ? "core " : ""}Vibe Edit skills in ${results.length} folder${results.length === 1 ? "" : "s"}: ${results.map((r) => r.dir).join(", ")}.${backups.length ? ` Edited copies were saved to ${path.dirname(path.dirname(backups[0]))}.` : ""}${set === "core" ? " Every skill: vibe-edit install-skills all." : ""}${failText}`
      : failed.length ? `No skills were installed.${failText}` : "No bundled skills found in skills/.",
  };
}

// ------------------------------------------------------------------------------- setup prompt

/** The five-minute path as one prompt any AI with a terminal can run. */
export function setupPrompt(paths: Paths): string {
  const cli = existsSync(launcherPath(paths)) ? `"${launcherPath(paths)}"` : `node "${paths.cliPath}"`;
  return [
    "Set up Vibe Edit on this computer so you can edit video with it. Tell me each step in plain words and stop if something needs my approval.",
    "",
    `1. Install. Run \`${cli} setup\`. It is a dry run that lists what it would install (a full FFmpeg, a managed Python, the speech model), which AI apps it would connect and the core skills. Show me the list. After I agree, run \`${cli} setup --confirm\`. Everything it installs is free. If a step says needsUser, give me the exact command to run myself; do not retry with sudo.`,
    `2. Connect this AI. Setup writes the MCP entry and installs the core skills for every AI app it finds. If this app was not found, run \`${cli} setup-mcp --client <id>\` with one of: ${CLIENT_IDS.join(", ")}. Any other MCP client takes the generic entry that \`${cli} setup-mcp\` prints.`,
    `3. Dry run. Setup ends with a first cut on the sample project. If it was skipped, run \`${cli} sample\` and then \`${cli} cut <project-id>\`, and tell me what the cut removed.`,
    `4. First real job. Ask me for one of my recordings (a full path). Create a project with \`${cli} new <file>\` and run the first cut. If macOS says it cannot read the file, tell me the one setting to turn on.`,
    "",
    `Check anytime with \`${cli} doctor\`. It names the one fix when something is missing. If the vibe-edit tools stop loading after a Node update, run \`${cli} setup-mcp --repair\`.`,
    "Rules: no paid APIs and no API keys. Never paste passwords. Never edit other MCP servers in my config files.",
  ].join("\n");
}
