import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, promises as fs, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareVersions, ensureLauncher, launcherEntry, launcherPath, launcherTarget, vibeEditCopy, type LauncherResult,
} from "./launcher.js";
import type { Paths } from "./paths.js";
import { parseToml, tomlEqual, type TomlTable } from "./setup-toml.js";
import { getPath, hasInlineTomlEntry, readJsonc, readTomlEntry, upsertJsonc, upsertTomlTable } from "./setup-config-edit.js";
import { linkUnsupported, publishNew, serialize, tempName, withLock, writeNew } from "./setup-files.js";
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
  clientId?: ClientId;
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
    restart: "Cursor may need a new session to load the MCP tools.",
  },
  {
    id: "opencode", name: "OpenCode", format: "jsonc", docsUrl: "https://opencode.ai/docs/mcp-servers/",
    configPath: (e) => {
      const dir = path.join(cfgHome(e), "opencode");
      const json = path.join(dir, "opencode.json");
      const jsonc = path.join(dir, "opencode.jsonc");
      return !existsSync(json) && existsSync(jsonc) ? jsonc : json;
    },
    keyPath: (doc) => {
      const flat = ["mcp", SERVER_NAME];
      const nested = ["mcp", "servers", SERVER_NAME];
      if (getPath(doc, flat) !== undefined) {
        if (getPath(doc, nested) !== undefined) throw new Error("OpenCode has two vibe-edit entries");
        return flat;
      }
      return getPath(doc, ["mcp", "servers"]) !== undefined ? nested : flat;
    },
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

/** A directory, executable or old config cannot identify the AI running setup. */
export function setupTarget(client = "cli", clients = true): string {
  if (client === "cli") return client;
  if (!clients) throw new Error("Choose --client <id> or --skip-clients, not both.");
  if (client === "detected" || client === "all") return client;
  const id = resolveClientId(client);
  if (!id) throw new Error(`Unknown client ${client}. Use cli, ${CLIENT_IDS.join(", ")}, detected or all.`);
  return id;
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
  /**
   * The launcher runs another working Vibe Edit copy.
   * `usable` is true when that copy is the same version as this one or newer.
   */
  otherCopy?: { root: string; version: string; usable: boolean };
  /** Plain words for the doctor when the launcher runs another usable copy. */
  info?: string;
}

export async function launcherStatus(paths: Pick<Paths, "home" | "cliPath">, platform: NodeJS.Platform = process.platform): Promise<LauncherStatus> {
  const file = launcherPath(paths, platform);
  const target = await launcherTarget(file);
  const status: LauncherStatus = { path: file, exists: existsSync(file), target, current: target === paths.cliPath };
  if (target && !status.current) {
    const other = vibeEditCopy(target);
    if (other) {
      const mine = vibeEditCopy(paths.cliPath)?.version;
      const usable = !mine || compareVersions(other.version, mine) >= 0;
      status.otherCopy = { ...other, usable };
      if (usable) {
        status.info = `AI apps run the Vibe Edit copy at ${other.root} (${other.version}). To use this copy instead, run: vibe-edit launcher`;
      }
    }
  }
  return status;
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
  /** Configured but not current. Preview a scoped repair before changing it. */
  stale: boolean;
  /** Why the entry will not work as it stands, in plain words. */
  problem?: string;
  /** A disabled or custom integration should be left alone, even during repair. */
  cliFallback?: string;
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

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Read a config file. Only a missing file is absent (null); any other failure throws, so it is never taken as empty.
 * A file that is not valid UTF-8 is refused before any change is planned, so no byte of it is rewritten.
 */
async function readConfig(file: string): Promise<ConfigBytes | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new Error(`Could not read ${file} (${code ?? (err as Error).message}).`);
  }
  try {
    return { bytes, text: utf8.decode(bytes) };
  } catch {
    throw new Error(`Could not read ${file}: it is not valid UTF-8 text. Save it as UTF-8, then try again.`);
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
    // The TOML editor's command-only view omits disabled and other user settings.
    if (t.format === "toml") return { entry: getPath(parseToml(text).value, ["mcp_servers", SERVER_NAME]) };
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
    if (!e.command.every((s) => typeof s === "string")) return { args: [], off };
    const [command, ...args] = e.command;
    return { command, args, off };
  }
  return { command: typeof e.command === "string" ? e.command : undefined,
    args: Array.isArray(e.args) && e.args.every((s) => typeof s === "string") ? e.args : [], off };
}

/** Only migrate this installation's old Node command. A matching filename elsewhere is not ownership. */
function entryKind(entry: unknown, want: Cmd, cliPath: string, clientId?: ClientId) {
  if (!isObj(entry)) return "customized";
  if (entry.enabled === false || entry.disabled === true) return "disabled";
  const arrayCommand = clientId === "opencode";
  if ((entry.enabled !== undefined && entry.enabled !== true) || (entry.disabled !== undefined && entry.disabled !== false)
    || (entry.type !== undefined && entry.type !== (arrayCommand ? "local" : "stdio")) || entry.url !== undefined
    || Array.isArray(entry.command) !== arrayCommand || (arrayCommand && entry.args !== undefined)) return "customized";
  const { command, args } = entryCommand(entry);
  if (command === want.command && JSON.stringify(args) === JSON.stringify(want.args)) return "launcher";
  if (/(?:^|[\\/])node(?:\.exe)?$/i.test(command ?? "") && args.length === 2 && args[0] === cliPath && args[1] === "mcp") return "legacy";
  return "customized";
}

/** Works even on a preview, before the launcher exists or has been added to PATH. */
function cliFallback(cliPath: string): string {
  const windows = process.platform === "win32";
  const quote = (s: string) => `'${s.replaceAll("'", windows ? "''" : "'\\''")}'`;
  const cli = `${windows ? "& " : ""}${quote(process.execPath)} ${quote(cliPath)}`;
  return `Use setup --client cli to skip MCP. Check status through the CLI with ${cli} tool vibe_status --json`;
}

/** Why an entry is not current, or undefined when it runs this install's launcher. */
function entryProblem(entry: unknown, kind: ReturnType<typeof entryKind>, launcher: LauncherStatus): string | undefined {
  if (kind === "disabled" || kind === "customized") return `The vibe-edit entry is ${kind}.`;
  if (kind === "launcher") {
    if (!launcher.exists) return `The launcher ${launcher.path} is missing.`;
    if (!launcher.current && !launcher.otherCopy?.usable) {
      return launcher.otherCopy
        ? `The launcher runs an older Vibe Edit copy (${launcher.otherCopy.version}) at ${launcher.otherCopy.root}.`
        : "The launcher runs another copy of Vibe Edit.";
    }
    return undefined;
  }
  const { command } = entryCommand(entry);
  if (command && path.isAbsolute(command) && !existsSync(command)) return `It runs ${command}, which no longer exists.`;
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
  const errors = [readError ?? (cur.error ? `${configPath}: ${cur.error}` : undefined)].filter((x): x is string => Boolean(x));
  const problems: string[] = [];
  let preserve = false;
  const inspect = (entry: unknown, prefix = "") => {
    const kind = entryKind(entry, want, paths.cliPath, def.id);
    if (kind === "disabled" || kind === "customized") preserve = true;
    const problem = entryProblem(entry, kind, launch);
    if (problem) problems.push(prefix + problem);
  };
  let configured = cur.entry !== undefined;
  if (configured) inspect(cur.entry);
  const legacyPaths: string[] = [];
  for (const t of def.legacy?.(e) ?? []) {
    const { text: lt, error: le0 } = await readText(t.file);
    if (le0) errors.push(le0);
    if (lt === null) continue;
    const le = readEntry(t, lt);
    if (le.error) errors.push(`${t.file}: ${le.error}`);
    if (le.entry === undefined) continue;
    legacyPaths.push(t.file);
    configured = true;
    inspect(le.entry, `${t.file}: `);
  }
  const skillsDir = def.skillsDir ? def.skillsDir(e) : null;
  const current = configured && !problems.length;
  return {
    id: def.id,
    name: def.name,
    detected: evidence.length > 0 || text !== null || errors.length > 0 || legacyPaths.length > 0,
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
    ...(preserve ? { cliFallback: cliFallback(paths.cliPath) } : def.note ? { note: def.note(e, want) } : {}),
  };
}

export async function listClients(paths: Paths, overrides: Partial<ClientEnv> = {}, target = "all"): Promise<ClientStatus[]> {
  if (target === "cli") return [];
  const e = clientEnv(paths, overrides);
  const launcher = await launcherStatus(paths, e.platform);
  const defs = target === "all" || target === "detected" ? CLIENTS : CLIENTS.filter((d) => d.id === target);
  const statuses = await Promise.all(defs.map((d) => clientStatus(d, paths, e, launcher)));
  return target === "detected" ? statuses.filter((s) => s.detected) : statuses;
}

// ------------------------------------------------------------------------------------ writes

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const errCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? (err as Error).message;

/**
 * Save these exact bytes to `<file>.vibe-edit-backup-<time>`, never overwriting an older backup. The bytes go to a
 * hidden file first and the backup gets its name only once every byte is written; a failed write leaves nothing.
 */
async function backupBytes(file: string, bytes: Buffer, mode = 0o600): Promise<string> {
  const when = stamp();
  const partial = tempName(file, "partial");
  await writeNew(partial, bytes, mode);
  try {
    for (let n = 0; ; n++) {
      const dest = `${file}.vibe-edit-backup-${when}${n ? `-${n}` : ""}`;
      try {
        await publishNew(partial, dest, bytes, mode);
        return dest;
      } catch (err) {
        if (errCode(err) !== "EEXIST" || n > 1000) throw err;
      }
    }
  } finally {
    await fs.rm(partial, { force: true }).catch(() => undefined);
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

/** A new temporary file beside the target, created exclusively. A failed write removes it. */
async function writeTemp(target: string, text: string | Buffer, mode: number): Promise<string> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.vibe-edit-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
  await writeNew(tmp, text, mode);
  // A restrictive process umask must not change a creator's existing config mode.
  if (process.platform !== "win32") {
    try { await fs.chmod(tmp, mode); }
    catch (error) { await fs.rm(tmp, { force: true }); throw error; }
  }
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

interface Swap {
  /** Another program saved the file between the last read and the swap. */
  conflict?: {
    /** Its version was put back in place of Vibe Edit's. */
    restored: boolean;
    /** When it was not put back: every version kept beside the file, what the file itself holds now, and whether that is Vibe Edit's version. */
    kept?: { path: string; what: string }[];
    holds?: string;
    changed?: boolean;
  };
  /** The file the swap replaced could not be read back, so it is not known whether it held the planned bytes. */
  unread?: { error: string; recovery: string };
}

/**
 * Put `back` (another program's save that the swap displaced) in place of Vibe Edit's version, only while the file
 * still holds exactly `mine`. The file gets a second name first, so a save written into it at the last moment is kept
 * under that name instead of being lost. When it cannot get one, the file is left alone. A program that replaces the
 * whole file in the instant between the last check and the rename is not covered: Node has no atomic exchange to
 * close it.
 */
async function putBack(target: string, back: string, mine: Buffer): Promise<{ restored: boolean; moved: boolean; latest?: string }> {
  const current = tempName(target, "current");
  try {
    await fs.link(target, current);
  } catch {
    return { restored: false, moved: false };
  }
  let keep = false;
  try {
    if (!(await fs.readFile(current)).equals(mine)) return { restored: false, moved: false };
    await fs.rename(back, target);
    let after: Buffer | null = null;
    try {
      after = await fs.readFile(current);
    } catch {
      /* kept below */
    }
    if (!after?.equals(mine)) {
      keep = true;
      return { restored: false, moved: true, latest: current };
    }
    return { restored: true, moved: true };
  } finally {
    if (!keep) await fs.rm(current, { force: true }).catch(() => undefined);
  }
}

/**
 * Replace `target` with `tmp` and prove that the file it displaced held `expected`, the bytes the change was planned
 * from. Right before the rename, the current file is hard-linked (or, where links are not available, copied) to a
 * hidden recovery name. After the rename that copy is compared with `expected`. If another program saved the file in
 * between, its version is put back only where the live file can keep a second name and has not changed again;
 * otherwise the live file is left alone and every version is kept and reported.
 */
async function swapChecked(target: string, tmp: string, expected: Buffer, mine: Buffer): Promise<Swap> {
  const recovery = tempName(target, "displaced");
  let linked = true;
  try {
    await fs.link(target, recovery);
  } catch (err) {
    if (!linkUnsupported(err)) throw err;
    linked = false;
    await writeNew(recovery, await fs.readFile(target), 0o600);
  }
  try {
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(recovery, { force: true }).catch(() => undefined);
    throw err;
  }
  let displaced: Buffer;
  try {
    displaced = await fs.readFile(recovery);
  } catch (err) {
    // Not a mismatch: the caller reads the file back and reports what it holds.
    return { unread: { error: errCode(err), recovery } };
  }
  if (displaced.equals(expected)) {
    await fs.rm(recovery, { force: true }).catch(() => undefined);
    return {};
  }
  // Another program saved at the last moment. Put its version back, unless the file changed yet again. Without hard
  // links, a save written into the live file during the put-back would be lost, so it stays where it is.
  let put: Awaited<ReturnType<typeof putBack>> = { restored: false, moved: false };
  try {
    if (linked) put = await putBack(target, recovery, mine);
  } catch {
    /* reported below with every path */
  }
  if (put.restored) {
    await fs.rm(recovery, { force: true }).catch(() => undefined);
    return { conflict: { restored: true } };
  }
  const kept: { path: string; what: string }[] = [];
  if (!put.moved) kept.push({ path: recovery, what: "the save Vibe Edit replaced" });
  if (put.latest) kept.push({ path: put.latest, what: "a later save" });
  const now = await fs.readFile(target).catch(() => null);
  if (!now?.equals(mine)) {
    const ours = tempName(target, "ours");
    try {
      await writeNew(ours, mine, 0o600);
      kept.push({ path: ours, what: "Vibe Edit's version" });
    } catch {
      /* the repair makes it again */
    }
  }
  const holds = !now ? undefined : now.equals(mine) ? "Vibe Edit's version" : now.equals(displaced) ? "the save Vibe Edit replaced" : "a newer save";
  return { conflict: { restored: false, kept, ...(holds ? { holds, changed: now!.equals(mine) } : {}) } };
}

interface EntryWrite {
  ok: boolean;
  action?: "create" | "update" | "unchanged";
  changed?: boolean;
  /** The entry Vibe Edit generates (command and args). Never the user's own keys or env values. */
  entry?: unknown;
  backupPath?: string;
  /** Where another program's save is kept when it could not be put back. */
  conflictPath?: string;
  /** Every version kept beside the file after a conflict. */
  conflictPaths?: string[];
  /** Problems after a finished write, such as a lock file that could not be removed. */
  warnings?: string[];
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

/** Insert only missing numeric timeouts in the explicit table produced by upsertTomlTable. */
function codexTimeouts(text: string): string {
  const doc = parseToml(text);
  const header = doc.headers.find(h => !h.array && h.path.length === 2 && h.path[0] === "mcp_servers" && h.path[1] === SERVER_NAME);
  if (!header) throw new Error("Expected a Vibe Edit server table.");
  const entry = (doc.value.mcp_servers as TomlTable)[SERVER_NAME] as TomlTable;
  const lines: string[] = [];
  for (const [key, value] of Object.entries({ tool_timeout_sec: 300, startup_timeout_sec: 60 })) {
    if (Object.hasOwn(entry, key)) continue;
    entry[key] = value;
    lines.push(`${key} = ${value}`);
  }
  if (!lines.length) return text;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const next = text.slice(0, header.end) + lines.join(newline) + newline + text.slice(header.end);
  if (!tomlEqual(parseToml(next).value, doc.value)) throw new Error("Adding timeouts would change other settings.");
  return next;
}

/** The new file text with our entry created or updated. Throws when the file cannot be edited safely. */
function planEntry(t: ConfigTarget, cmd: Cmd, existing: string): EntryPlan {
  if (t.format === "toml") {
    if (hasInlineTomlEntry(existing, "mcp_servers", SERVER_NAME)) {
      throw new Error(`${t.file} defines ${SERVER_NAME} inline. Replace it with a [mcp_servers.${SERVER_NAME}] table, then connect again`);
    }
    const had = Boolean(existing.trim()) && readTomlEntry(existing, "mcp_servers", SERVER_NAME) !== null;
    const res = upsertTomlTable(existing, "mcp_servers", SERVER_NAME, cmd);
    const next = t.clientId === "codex" ? codexTimeouts(res.text) : res.text;
    return { next, changed: next !== existing, had, want: { command: cmd.command, args: cmd.args } };
  }
  const doc = readJsonc(existing);
  const keyPath = t.keyPath!(doc);
  const prev = getPath(doc, keyPath);
  const want = t.entry(cmd.command, cmd.args, doc) as Record<string, unknown>;
  // Edit just the old Node command and arguments so JSONC comments and user options survive migration.
  let res = prev === undefined ? upsertJsonc(existing, keyPath, want)
    : upsertJsonc(existing, [...keyPath, "command"], want.command);
  if (prev !== undefined && want.args) res = upsertJsonc(res.text, [...keyPath, "args"], want.args);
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
  return { next: res.text, changed: res.text !== existing, had: prev !== undefined, want };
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
  cliPath: string;
  /** Repair only: the entry must still be there; never create it. */
  requireEntry?: boolean;
  signal?: AbortSignal;
}

/**
 * Create or update our entry in one config file. Other servers, comments and user keys stay as they are. The
 * exact bytes read are backed up, the new text is checked against the file again right before it replaces it, the
 * file it displaces is compared with those bytes after the swap, and the entry is read back afterwards. A save by
 * another program at the last moment is put back and reported as a conflict.
 */
async function writeEntry(t: ConfigTarget, cmd: Cmd, opts: WriteOptions): Promise<EntryWrite> {
  return serialize(path.resolve(t.file), async () => {
    const warnings: string[] = [];
    const warn = (w: EntryWrite): EntryWrite => (warnings.length ? { ...w, warnings: [...new Set(warnings)] } : w);
    for (let attempt = 0; attempt < 3; attempt++) {
      checkCancelled(opts.signal);
      let before: ConfigBytes | null;
      let plan: EntryPlan;
      try {
        before = await readConfig(t.file);
        // Check each fresh read, including retries after a concurrent save.
        if (before?.text.trim()) {
          const { entry, error } = readEntry(t, before.text);
          if (error) throw new Error(error);
          if (entry !== undefined) {
            const kind = entryKind(entry, cmd, opts.cliPath, t.clientId);
            if (kind === "disabled" || kind === "customized") {
              return warn({ ok: false, changed: false, message: `The ${SERVER_NAME} entry in ${t.file} is ${kind}. Nothing was changed in this file. ${cliFallback(opts.cliPath)}` });
            }
            if (kind === "launcher") {
              return warn({ ok: true, action: "unchanged", changed: false, entry: t.entry(cmd.command, cmd.args, {}) });
            }
          }
        }
        plan = planEntry(t, cmd, before?.text ?? "");
      } catch (err) {
        const msg = (err as Error).message.replace(/\.$/, "");
        return warn({ ok: false, message: `${/^Could not read /.test(msg) ? msg : `Could not update ${t.file}: ${msg}`}. Nothing was changed. ${cliFallback(opts.cliPath)}` });
      }
      if (opts.requireEntry && !plan.had) {
        return warn({ ok: false, message: `${t.file} no longer has a ${SERVER_NAME} entry, so there was nothing to repair. Nothing was changed.` });
      }
      const action = !before?.text.trim() ? "create" : plan.changed ? "update" : "unchanged";
      if (opts.dryRun || !plan.changed) return warn({ ok: true, action, changed: plan.changed, entry: plan.want });
      const text = plan.next.endsWith("\n") ? plan.next : `${plan.next}\n`;
      const mine = Buffer.from(text, "utf8");
      let outcome: EntryWrite | "retry";
      try {
        const { target, mode } = await realTarget(t.file);
        const locked = await withLock(`${target}.vibe-edit-lock`, { busy: `Another Vibe Edit process is updating ${t.file}. Try again in a moment.` },
          async (): Promise<EntryWrite | "retry"> => {
            let backupPath: string | undefined;
            let tmp: string | undefined;
            let keepBackup = false;
            try {
              if (before?.bytes.length) backupPath = await backupBytes(t.file, before.bytes, mode);
              tmp = await writeTemp(target, mine, mode);
              // Another program may have changed the file since it was read: start again from its new bytes.
              const now = await readConfig(t.file);
              const same = now === null ? before === null : before !== null && now.bytes.equals(before.bytes);
              if (!same) return "retry";
              checkCancelled(opts.signal);
              const done: EntryWrite = { ok: true, action, changed: true, entry: plan.want, ...(backupPath ? { backupPath } : {}) };
              if (before === null) {
                // A new file appears only if nothing else has created one in the meantime.
                try {
                  await publishNew(tmp, target, mine, mode);
                } catch (err) {
                  if (errCode(err) === "EEXIST") return "retry";
                  throw err;
                }
                return done;
              }
              const swap = await swapChecked(target, tmp, before.bytes, mine);
              keepBackup = true;
              const saved = backupPath ? ` The file as it was before is at ${backupPath}.` : "";
              if (swap.unread) {
                // The update went in, but whether another program saved at the same moment is unknown: say what the
                // file holds now and where both copies are.
                const { error, recovery } = swap.unread;
                const copies = `${saved} The file the update replaced is at ${recovery}.`;
                let holdsMine: boolean | undefined;
                let readErr = "";
                try {
                  holdsMine = (await fs.readFile(target)).equals(mine);
                } catch (err) {
                  readErr = errCode(err);
                }
                const unreadMsg = `Vibe Edit could not read the file its update replaced (${error})`;
                return {
                  ok: false, action, entry: plan.want, ...(backupPath ? { backupPath } : {}), conflictPath: recovery,
                  ...(holdsMine === undefined ? {} : { changed: holdsMine }),
                  message: holdsMine === undefined
                    ? `${unreadMsg} or read ${t.file} back (${readErr}), so it is not known whether ${t.file} holds the update.${copies} Check ${t.file}, then run the repair again.`
                    : holdsMine
                      ? `Updated ${t.file}, but ${unreadMsg}, so it cannot confirm that no other program saved ${t.file} at the same moment.${copies} If ${t.file} is missing a change you made, copy it from the file the update replaced.`
                      : `${unreadMsg}, and ${t.file} no longer holds the update.${copies} Compare them with ${t.file}, then run the repair again.`,
                };
              }
              if (!swap.conflict) return done;
              const kept = swap.conflict.kept ?? [];
              const recovery = kept.find((k) => k.what === "the save Vibe Edit replaced")?.path;
              const changed = swap.conflict.restored ? false : swap.conflict.changed;
              return {
                ok: false, action, ...(changed === undefined ? {} : { changed }), entry: plan.want, ...(backupPath ? { backupPath } : {}),
                ...(recovery ? { conflictPath: recovery } : {}), ...(kept.length ? { conflictPaths: kept.map((k) => k.path) } : {}),
                message: swap.conflict.restored
                  ? `Another program saved ${t.file} while Vibe Edit was updating it. Its version was put back, so the ${SERVER_NAME} entry was not changed.${saved} Run the repair again.`
                  : `Another program saved ${t.file} while Vibe Edit was updating it${changed === true
                    ? ", and its version could not be put back."
                    : changed === false ? " and again while that save was being put back, so Vibe Edit kept every version." : ", so Vibe Edit kept every version."}${swap.conflict.holds ? ` ${t.file} holds ${swap.conflict.holds}.` : ""}${kept.map((k) => ` ${k.what[0].toUpperCase()}${k.what.slice(1)} is at ${k.path}.`).join("")}${saved} Compare them with ${t.file}, then run the repair again.`,
              };
            } catch (err) {
              if (err instanceof SetupCancelled) throw err;
              return { ok: false, entry: plan.want, message: `Could not update ${t.file} (${errCode(err)}). Nothing was changed.` };
            } finally {
              if (tmp) await fs.rm(tmp, { force: true }).catch(() => undefined);
              if (backupPath && !keepBackup) await fs.rm(backupPath, { force: true }).catch(() => undefined);
            }
          });
        outcome = locked.value;
        if (locked.leftover) warnings.push(locked.leftover);
      } catch (err) {
        if (err instanceof SetupCancelled) throw err;
        const msg = err instanceof Error && /^Another Vibe Edit process/.test(err.message) ? err.message : `Could not update ${t.file} (${errCode(err)}).`;
        return warn({ ok: false, message: `${msg} Nothing was changed.` });
      }
      if (outcome === "retry") continue;
      if (!outcome.ok) return warn(outcome);
      // Read it back: the entry must hold the new command and be switched on.
      let problem: string | undefined;
      try {
        problem = writtenProblem(t, (await readConfig(t.file))?.text ?? "", cmd);
      } catch (err) {
        problem = (err as Error).message;
      }
      if (problem) {
        return warn({ ...outcome, ok: false, message: `Updated ${t.file}, but ${problem}.${outcome.backupPath ? ` The previous file is at ${outcome.backupPath}.` : ""}` });
      }
      return warn(outcome);
    }
    return warn({ ok: false, message: `${t.file} kept changing while Vibe Edit tried to update it. Close the app that writes it, then try again. Nothing was changed.` });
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
  /** Where another program's save was kept when it could not be put back after a conflict. */
  conflictPath?: string;
  /** Every version kept beside the file after a conflict. */
  conflictPaths?: string[];
  /** Problems after a finished change, such as a lock file that could not be removed. */
  warnings?: string[];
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

/** A launcher that was written, for a cancel report. */
export function launcherChange(l: LauncherResult | undefined | null): string[] {
  return l && l.changed && !l.dryRun ? [`the launcher at ${l.path}`] : [];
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
  const launcher = opts.launcher === false ? undefined : await ensureLauncher(paths, { dryRun, platform: e.platform, signal: opts.signal });
  const launcherDone = launcherChange(launcher);
  const base = {
    client: def.id, name: def.name, configPath: file, format: def.format, dryRun, docsUrl: def.docsUrl,
    ...(launcher ? { launcher } : {}),
  };
  const legacy = def.legacy?.(e) ?? [];
  // A repair never adds an entry the user removed. An entry that only an older config file still holds is
  // carried over to the current file, as a normal connect would.
  let requireEntry = Boolean(opts.requireEntry);
  const writeOpts = { dryRun, cliPath: paths.cliPath, signal: opts.signal };
  for (const t of legacy) {
    const { text, error } = await readText(t.file);
    const prior = text === null ? { entry: undefined } : readEntry(t, text);
    if (error || prior.error) {
      return { ...base, ok: false, message: `${error ?? `Could not read ${t.file}: ${prior.error}.`} ${cliFallback(paths.cliPath)}` };
    }
    if (prior.entry === undefined) continue;
    // Never bypass a disabled or customized legacy integration by adding a new active entry.
    const check = await writeEntry(t, cmd, { ...writeOpts, dryRun: true, requireEntry: true });
    if (!check.ok) return { ...base, ok: false, message: check.message ?? `Could not check ${t.file}.` };
    requireEntry = false;
  }
  let w: EntryWrite;
  try {
    w = await writeEntry({ file, clientId: def.id, format: def.format, keyPath: def.keyPath, entry: def.entry }, cmd,
      { ...writeOpts, requireEntry });
  } catch (err) {
    if (err instanceof SetupCancelled) throw new SetupCancelled([...launcherDone, ...err.completed]);
    throw err;
  }
  const warnings = [...(w.warnings ?? [])];
  const warnText = () => warnings.map((m) => ` ${m}`).join("");
  if (!w.ok) {
    return {
      ...base, ok: false, ...(w.backupPath ? { backupPath: w.backupPath } : {}),
      ...(typeof w.changed === "boolean" ? { changed: w.changed } : {}), ...(w.entry ? { entry: w.entry } : {}),
      ...(w.conflictPath ? { conflictPath: w.conflictPath } : {}), ...(w.conflictPaths ? { conflictPaths: w.conflictPaths } : {}),
      ...(warnings.length ? { warnings } : {}),
      message: `${w.message ?? `Could not update ${file}.`}${warnText()}`,
    };
  }
  const done = (): string[] => [...launcherDone, ...(!dryRun && w.changed ? [`${def.name}: ${file}${w.backupPath ? ` (backup ${w.backupPath})` : ""}`] : [])];
  const legacyUpdated: string[] = [];
  const legacyFailed: string[] = [];
  for (const t of legacy) {
    const { text, error } = await readText(t.file);
    const le = text === null ? { entry: undefined } : readEntry(t, text);
    if (error || le.error) {
      legacyFailed.push(error ?? `Could not read ${t.file}: ${le.error}.`);
      continue;
    }
    if (le.entry === undefined) continue;
    let lw: EntryWrite;
    try {
      lw = await writeEntry(t, cmd, { ...writeOpts, requireEntry: true });
    } catch (err) {
      if (err instanceof SetupCancelled) throw new SetupCancelled([...done(), ...legacyUpdated.map((f) => `${def.name}: ${f}`)]);
      throw err;
    }
    warnings.push(...(lw.warnings ?? []));
    if (lw.ok && lw.changed) legacyUpdated.push(t.file);
    else if (!lw.ok) legacyFailed.push(lw.message ?? `Could not update ${t.file}.`);
  }
  const wantSkills = !legacyFailed.length && opts.skills !== false && def.skillsDir;
  let skills: SkillDirResult | null = null;
  let skillError: string | undefined;
  if (wantSkills) {
    try {
      skills = await installSkillSet(paths, def.skillsDir!(e), { set: opts.skillSet ?? "core", dryRun, signal: opts.signal });
      if (!skills.count) skillError = "No bundled skills found in skills/.";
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
  if (skills?.warnings) warnings.push(...skills.warnings);
  return {
    ...base, ok: !failText, action: w.action, changed, entry: w.entry, skills,
    restart: def.restart, ...(def.note ? { note: def.note(e, cmd) } : {}),
    ...(w.backupPath ? { backupPath: w.backupPath } : {}),
    ...(legacyUpdated.length ? { legacyUpdated } : {}),
    ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}),
    message: `${def.name} ${verb}.${legacyText}${skillText}${failText}${!dryRun && changed ? ` ${def.restart}` : ""}${[...new Set(warnings)].map((m) => ` ${m}`).join("")}`,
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
  const launcher = await ensureLauncher(paths, { dryRun: opts.dryRun, platform: e.platform, signal: opts.signal });
  const statuses = await listClients(paths, opts.env);
  const ids = statuses.filter((s) => target === "all" || s.detected).map((s) => s.id);
  const results: Record<string, ConnectClientResult> = {};
  for (const id of ids) {
    try {
      results[id] = await connectClient(id, paths, { ...opts, launcher: false });
    } catch (err) {
      if (err instanceof SetupCancelled) {
        throw new SetupCancelled([...launcherChange(launcher), ...Object.values(results).flatMap(changedText), ...err.completed]);
      }
      throw err;
    }
  }
  const failed = Object.values(results).filter((r) => !r.ok);
  const ok = ids.length - failed.length;
  const reload = !opts.dryRun && Object.values(results).some((r) => r.changed) ? " Reload the changed integrations to use MCP." : "";
  return {
    ok: failed.length === 0,
    target,
    dryRun: Boolean(opts.dryRun),
    results,
    launcher,
    genericEntry: genericEntry(paths, e.platform),
    message: ids.length
      ? `${opts.dryRun ? "Checked" : "Configured"} ${ok} of ${ids.length} clients.${failed.length ? ` Not connected: ${failed.map((r) => r.name ?? r.client).join(", ")}.` : ""}${reload}`
      : `No AI clients were found on this computer. ${cliFallback(paths.cliPath)}`,
  };
}

/** Use the same per-client writes for previews and execution. Never fall back to a shared skills folder. */
export async function setupClients(target: string, paths: Paths, opts: ConnectOptions) {
  if (target === "cli") return { connect: null, skills: null };
  const res = await connectClients(target, paths, opts);
  const connect: ConnectManyResult = "results" in res ? res : {
    target, ok: res.ok, dryRun: Boolean(opts.dryRun), launcher: res.launcher, results: { [target]: res },
    message: res.message, genericEntry: genericEntry(paths, opts.env?.platform),
  };
  const results = Object.values(connect.results).flatMap((r) =>
    r.skills ? [{ ...r.skills, id: r.client, name: r.name ?? r.client }] : []);
  const skills: SkillsInstallResult | null = results.length ? {
    target, ok: results.every((r) => r.count > 0), set: opts.skillSet ?? "core", dryRun: Boolean(opts.dryRun),
    results, installedCount: new Set(results.flatMap((r) => [...r.installed, ...r.updated, ...r.unchanged])).size,
    paths: results.map((r) => r.dir), notes: results.flatMap((r) => r.warnings ?? []),
    message: results.map(describeSkillDir).join(" "),
  } : null;
  return { connect, skills };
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
 * Refresh the launcher and migrate existing entries that name this installation's Node CLI directly.
 * Leave disabled and custom commands alone. A named target limits repair to one client.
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
  const launcher = await ensureLauncher(paths, { dryRun, platform: e.platform, signal: opts.signal });
  const before = await listClients(paths, opts.env, only ?? "all");
  const repaired: Record<string, ConnectClientResult> = {};
  const found: Record<string, string> = {};
  const errors: Record<string, string> = {};
  const current: string[] = [];
  for (const s of before) {
    if (s.configError) errors[s.id] = s.configError;
    if (!s.configured) continue;
    // A launcher that was just rewritten makes these entries current; they need no config change.
    const onlyLauncher = Boolean(s.problem?.startsWith("The launcher ") && !s.problem.includes(": "));
    if (s.current || onlyLauncher) {
      current.push(s.id);
      if (onlyLauncher) found[s.id] = s.problem!;
      continue;
    }
    if (s.problem) found[s.id] = s.problem;
    try {
      repaired[s.id] = await connectOne(s.id, paths, { dryRun, skills: false, env: opts.env, launcher: false, requireEntry: true, signal: opts.signal });
    } catch (err) {
      if (err instanceof SetupCancelled) {
        throw new SetupCancelled([...launcherChange(launcher), ...Object.values(repaired).flatMap(changedText), ...err.completed]);
      }
      throw err;
    }
  }
  const failures = Object.values(repaired).filter((r) => !r.ok);
  const n = Object.keys(repaired).length;
  const unread = Object.keys(errors);
  const launcherText = launcher.changed ? ` ${dryRun ? "Would refresh" : "Refreshed"} the launcher at ${launcher.path}.` : "";
  const errorText = unread.length ? ` Could not read the config for ${unread.join(", ")}. ${Object.values(errors).join(" ")}` : "";
  const summary = n ? `${dryRun ? "Would repair" : "Repaired"} ${n - failures.length} of ${n} client entries.`
    : unread.length ? "No entry was repaired."
    : current.length ? "Every vibe-edit entry already works." : "No vibe-edit entries found.";
  return {
    ok: !failures.length && !unread.length,
    dryRun,
    launcher,
    repaired,
    current,
    found,
    errors,
    genericEntry: genericEntry(paths, e.platform),
    message: [summary + launcherText + errorText, ...failures.map((r) => r.message),
      ...(unread.length ? [cliFallback(paths.cliPath)] : [])].join("\n"),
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
  opts: { target?: string; set?: SkillSet; dryRun?: boolean; rollbackAdditions?: Record<string, string>; env?: Partial<ClientEnv>; signal?: AbortSignal } = {},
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
      results.push({ ...(await installSkillSet(paths, d.dir, { set, dryRun, backupStamp, signal: opts.signal, rollbackAdditions: opts.rollbackAdditions })), id: d.id, name: d.name });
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
  const preserved = results.some((r) => r.kept.length || r.retired.length);
  const backups = results.flatMap((r) => r.backups);
  const failText = [...failed, ...results.flatMap((r) => r.warnings ?? [])].map((m) => ` ${m}`).join("");
  return {
    ok: results.length > 0 && count > 0 && !failed.length,
    target, set, dryRun, results,
    installedCount: new Set(results.flatMap((r) => [...r.installed, ...r.updated, ...r.unchanged])).size,
    paths: results.map((r) => r.dir),
    notes,
    message: preserved
      ? results.map(describeSkillDir).join(" ") + failText
      : count
      ? `${dryRun ? "Would install" : "Installed"} ${count} ${set === "core" ? "core " : ""}Vibe Edit skills in ${results.length} folder${results.length === 1 ? "" : "s"}: ${results.map((r) => r.dir).join(", ")}.${backups.length ? ` Previous copies were saved to ${path.dirname(path.dirname(backups[0]))}.` : ""}${set === "core" ? ` Every skill: vibe-edit install-skills all --target ${target}.` : ""}${failText}`
      : failed.length ? `No skills were installed.${failText}` : "No bundled skills found in skills/.",
  };
}

// ------------------------------------------------------------------------------- setup prompt

/** Setup instructions for a local agent with terminal access. */
export function setupPrompt(paths: Paths): string {
  const cli = `node "${paths.cliPath}"`;
  return [
    "Set up Vibe Edit on this computer. Work within existing permissions. Do not launch any app, change security settings, upload media or use paid services.",
    "",
    `1. Use only this AI's client id if known and authorized: ${CLIENT_IDS.join(", ")}. Otherwise use cli. Do not infer the client from installed apps. Preview with \`${cli} setup --basic --client <id> --json\`.`,
    `2. Within the requested scope, run \`${cli} setup --confirm --basic --all-skills --client <id> --json\` without an extra approval round. If a command needsUser or requires new authority, report the exact blocker. Never retry with sudo. If MCP config is blocked, continue through the CLI.`,
    `3. Check basicVerified. Run \`${cli} tool vibe_status\`, then \`${cli} tool vibe_list_projects\`. Read back the matching sample with \`${cli} tool vibe_get_project '{"projectId":"<sample project id>"}'\`. Report its duration and cuts. Check prerequisites with \`${cli} doctor --basic --json\`. MCP may load next session. Keep using the CLI in this one.`,
    `4. Unless only basic editing was requested, finish speech setup now. Preview \`${cli} setup --json\`, then run \`${cli} setup --confirm --json\` within existing authority. This may download speech weights once. Check speechVerified. If interrupted, rerun the same command to resume.`,
    `5. Run \`${cli} weekly --json\` for the Sunday 08:00 local update plan. Use the current host scheduler with this session's model and effort, read back the job, and record only the verified result. Respect existing opt-outs. If unavailable, use weekly unsupported and continue.`,
    `Use \`${cli} skills show vibe-edit\` for editing instructions. If the selected client's existing Vibe Edit entry needs repair, preview \`${cli} setup-mcp --repair --client <id> --dry-run\` first. Leave user changes intact.`,
  ].join("\n");
}
