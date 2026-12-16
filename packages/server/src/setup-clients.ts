import { accessSync, constants, existsSync, promises as fs, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Paths } from "./paths.js";
import { getPath, hasInlineTomlEntry, readJsonc, readTomlEntry, upsertJsonc, upsertTomlTable } from "./setup-config-edit.js";

/**
 * AI clients that can run Vibe Edit's MCP server, each in its own documented config format.
 * Connecting is idempotent, backs the file up before any write, and never touches other servers.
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

interface ClientDef {
  id: ClientId;
  name: string;
  format: ConfigFormat;
  docsUrl: string;
  configPath: (e: ClientEnv) => string;
  /** Key path of our entry inside the JSON document (TOML uses [mcp_servers.vibe-edit]). */
  keyPath?: (doc: unknown) => string[];
  entry: (cmd: string, args: string[], doc: unknown) => unknown;
  skillsDir: ((e: ClientEnv) => string) | null;
  bins: string[];
  apps: (e: ClientEnv) => string[];
  dirs: (e: ClientEnv) => string[];
  restart: string;
}

const cfgHome = (e: ClientEnv) => e.env.XDG_CONFIG_HOME || path.join(e.home, ".config");
const appData = (e: ClientEnv) => e.env.APPDATA || path.join(e.home, "AppData", "Roaming");
const localAppData = (e: ClientEnv) => e.env.LOCALAPPDATA || path.join(e.home, "AppData", "Local");
const macApp = (e: ClientEnv, name: string) =>
  e.platform === "darwin" ? [path.join("/Applications", `${name}.app`), path.join(e.home, "Applications", `${name}.app`)] : [];
const codexHome = (e: ClientEnv) => e.env.CODEX_HOME || path.join(e.home, ".codex");
const grokHome = (e: ClientEnv) => e.env.GROK_HOME || path.join(e.home, ".grok");
const claudeDir = (e: ClientEnv) => e.env.CLAUDE_CONFIG_DIR || null;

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

const CLIENTS: ClientDef[] = [
  {
    id: "claude", name: "Claude Code", format: "json", docsUrl: "https://code.claude.com/docs/en/mcp",
    configPath: (e) => (claudeDir(e) ? path.join(claudeDir(e)!, ".claude.json") : path.join(e.home, ".claude.json")),
    keyPath: () => ["mcpServers", SERVER_NAME],
    entry: (cmd, args) => ({ type: "stdio", command: cmd, args, env: {} }),
    skillsDir: (e) => path.join(claudeDir(e) ?? path.join(e.home, ".claude"), "skills"),
    bins: ["claude"], apps: () => [], dirs: (e) => [path.join(e.home, ".claude")],
    restart: "Start a new Claude Code session, then run /mcp to see vibe-edit.",
  },
  {
    id: "claude-desktop", name: "Claude Desktop", format: "json",
    docsUrl: "https://modelcontextprotocol.io/docs/develop/connect-local-servers",
    configPath: (e) => path.join(claudeDesktopDir(e), "claude_desktop_config.json"),
    keyPath: () => ["mcpServers", SERVER_NAME],
    entry: mcpServers, skillsDir: null,
    bins: [], apps: (e) => [...macApp(e, "Claude"), ...(e.platform === "win32" ? [path.join(localAppData(e), "AnthropicClaude")] : [])],
    dirs: (e) => [claudeDesktopDir(e)],
    restart: "Quit Claude Desktop fully and open it again.",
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
    keyPath: () => ["mcpServers", SERVER_NAME],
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
    keyPath: () => ["mcpServers", SERVER_NAME],
    entry: mcpServers,
    skillsDir: (e) => path.join(e.home, ".gemini", "skills"),
    bins: ["gemini"], apps: () => [], dirs: () => [],
    restart: "Start a new Gemini CLI session, then run /mcp to see vibe-edit.",
  },
  {
    id: "cursor", name: "Cursor", format: "json", docsUrl: "https://cursor.com/docs/context/mcp",
    configPath: (e) => path.join(e.home, ".cursor", "mcp.json"),
    keyPath: () => ["mcpServers", SERVER_NAME],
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
    id: "grok", name: "Grok Build", format: "toml", docsUrl: "https://docs.x.ai/docs/grok-build",
    configPath: (e) => path.join(grokHome(e), "config.toml"),
    entry: mcpServers,
    skillsDir: (e) => path.join(grokHome(e), "skills"),
    bins: ["grok"], apps: (e) => macApp(e, "Grok Build"), dirs: (e) => [grokHome(e)],
    restart: "Start a new Grok Build session, then run /mcp to see vibe-edit.",
  },
  {
    id: "vscode", name: "VS Code (Copilot)", format: "jsonc",
    docsUrl: "https://code.visualstudio.com/docs/copilot/customization/mcp-servers",
    configPath: (e) => path.join(vscodeUserDir(e), "mcp.json"),
    keyPath: () => ["servers", SERVER_NAME],
    entry: (cmd, args) => ({ type: "stdio", command: cmd, args }),
    skillsDir: (e) => path.join(e.home, ".copilot", "skills"),
    bins: ["code"], apps: (e) => macApp(e, "Visual Studio Code"), dirs: (e) => [vscodeUserDir(e)],
    restart: "Run MCP: List Servers in VS Code and start vibe-edit.",
  },
  {
    id: "windsurf", name: "Windsurf", format: "json", docsUrl: "https://docs.windsurf.com/windsurf/cascade/mcp",
    configPath: (e) => path.join(e.home, ".codeium", "windsurf", "mcp_config.json"),
    keyPath: () => ["mcpServers", SERVER_NAME],
    entry: mcpServers,
    skillsDir: (e) => path.join(e.home, ".codeium", "windsurf", "skills"),
    bins: ["windsurf"], apps: (e) => macApp(e, "Windsurf"), dirs: (e) => [path.join(e.home, ".codeium", "windsurf")],
    restart: "Refresh the MCP list in Windsurf settings, or restart the app.",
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
const ALIASES: Record<string, ClientId> = { "claude-code": "claude", copilot: "vscode", "vs-code": "vscode", devin: "windsurf" };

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
  const keep = ["XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA", "CODEX_HOME", "GROK_HOME", "CLAUDE_CONFIG_DIR"];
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
 * The Node binary to write into client configs. A package manager often runs Node from a versioned folder
 * (a Homebrew Cellar path, for example) that disappears on upgrade, so prefer the first PATH entry that
 * resolves to this same binary. Shims that resolve elsewhere are skipped.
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

/** The command every client runs: this Node binary with the Vibe Edit CLI in MCP mode. */
export function mcpCommand(paths: Paths): { command: string; args: string[] } {
  return { command: stableNodePath(), args: [paths.cliPath, "mcp"] };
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
  /** True when the entry points at this install of Vibe Edit. */
  current: boolean;
  configError?: string;
  skillsDir: string | null;
  skillsInstalled: boolean;
  docsUrl: string;
  restart: string;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

function currentEntry(def: ClientDef, text: string): { entry: unknown; error?: string } {
  try {
    if (def.format === "toml") return { entry: readTomlEntry(text, "mcp_servers", SERVER_NAME) ?? undefined };
    const doc = readJsonc(text);
    return { entry: getPath(doc, def.keyPath!(doc)) };
  } catch (err) {
    return { entry: undefined, error: (err as Error).message };
  }
}

function entryMatches(def: ClientDef, entry: unknown, cmd: { command: string; args: string[] }): boolean {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  if (def.id === "opencode") return JSON.stringify(e.command) === JSON.stringify([cmd.command, ...cmd.args]) && e.enabled !== false && e.disabled !== true;
  return e.command === cmd.command && JSON.stringify(e.args) === JSON.stringify(cmd.args) && e.enabled !== false && e.disabled !== true;
}

async function bundledSkills(paths: Paths): Promise<string[]> {
  try {
    const entries = await fs.readdir(paths.skillsDir, { withFileTypes: true });
    return entries.filter((d) => d.isDirectory() && !d.name.startsWith(".") && existsSync(path.join(paths.skillsDir, d.name, "SKILL.md")))
      .map((d) => d.name).sort();
  } catch {
    return [];
  }
}

export async function clientStatus(def: ClientDef, paths: Paths, e: ClientEnv, skills?: string[]): Promise<ClientStatus> {
  const evidence: string[] = [];
  for (const b of def.bins) {
    const p = whichIn(b, e);
    if (p) evidence.push(p);
  }
  for (const a of def.apps(e)) if (existsSync(a)) evidence.push(a);
  for (const d of def.dirs(e)) if (existsSync(d)) evidence.push(d);
  const configPath = def.configPath(e);
  const text = await readText(configPath);
  const cur = text === null ? { entry: undefined } : currentEntry(def, text);
  const cmd = mcpCommand(paths);
  const list = skills ?? (await bundledSkills(paths));
  const skillsDir = def.skillsDir ? def.skillsDir(e) : null;
  return {
    id: def.id,
    name: def.name,
    detected: evidence.length > 0 || text !== null,
    evidence,
    configPath,
    configExists: text !== null,
    format: def.format,
    configured: Boolean(cur.entry),
    current: entryMatches(def, cur.entry, cmd),
    ...(cur.error ? { configError: cur.error } : {}),
    skillsDir,
    skillsInstalled: Boolean(skillsDir && list.length && list.every((s) => existsSync(path.join(skillsDir, s, "SKILL.md")))),
    docsUrl: def.docsUrl,
    restart: def.restart,
  };
}

export async function listClients(paths: Paths, overrides: Partial<ClientEnv> = {}): Promise<ClientStatus[]> {
  const e = clientEnv(paths, overrides);
  const skills = await bundledSkills(paths);
  return Promise.all(CLIENTS.map((d) => clientStatus(d, paths, e, skills)));
}

// ------------------------------------------------------------------------------------ writes

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Copy the file to `<file>.vibe-edit-backup-<time>` (never overwriting an older backup). */
export async function backupFile(file: string): Promise<string> {
  let dest = `${file}.vibe-edit-backup-${stamp()}`;
  for (let n = 1; existsSync(dest); n++) dest = `${file}.vibe-edit-backup-${stamp()}-${n}`;
  await fs.copyFile(file, dest);
  return dest;
}

/** Write through symlinks to the real file, atomically, keeping its permission bits. */
export async function writeAtomic(file: string, text: string): Promise<void> {
  let target = file;
  let mode = 0o600;
  try {
    target = await fs.realpath(file);
    mode = (await fs.stat(target)).mode & 0o777;
  } catch {
    await fs.mkdir(path.dirname(file), { recursive: true });
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.vibe-edit-${process.pid}-${Date.now()}.tmp`);
  await fs.writeFile(tmp, text, { mode });
  try {
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

export interface ConnectOptions {
  dryRun?: boolean;
  /** Install bundled skills into the client's skills folder (default true). */
  skills?: boolean;
  env?: Partial<ClientEnv>;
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
  entry?: unknown;
  skills?: { dir: string; count: number; changed: boolean } | null;
  restart?: string;
  message: string;
}

export interface ConnectManyResult {
  ok: boolean;
  target: string;
  dryRun: boolean;
  results: Record<string, ConnectClientResult>;
  message: string;
}

async function installSkillsInto(paths: Paths, dir: string, dryRun: boolean): Promise<{ dir: string; count: number; changed: boolean }> {
  const skills = await bundledSkills(paths);
  if (dryRun) return { dir, count: skills.length, changed: false };
  await fs.mkdir(dir, { recursive: true });
  for (const s of skills) {
    await fs.cp(path.join(paths.skillsDir, s), path.join(dir, s), { recursive: true, force: true });
  }
  return { dir, count: skills.length, changed: skills.length > 0 };
}

export async function connectClient(id: string, paths: Paths, opts: ConnectOptions = {}): Promise<ConnectClientResult> {
  const cid = resolveClientId(id);
  const def = cid ? CLIENTS.find((c) => c.id === cid) : undefined;
  if (!def) {
    return { ok: false, client: id, message: `Unknown client ${id}. Use one of: ${CLIENT_IDS.join(", ")}, all, detected.` };
  }
  const e = clientEnv(paths, opts.env);
  const file = def.configPath(e);
  const cmd = mcpCommand(paths);
  const dryRun = Boolean(opts.dryRun);
  const existing = (await readText(file)) ?? "";
  const base = { client: def.id, name: def.name, configPath: file, format: def.format, dryRun, restart: def.restart };
  let next: string;
  let changed: boolean;
  let entry: unknown;
  try {
    if (def.format === "toml") {
      if (hasInlineTomlEntry(existing, "mcp_servers", SERVER_NAME)) {
        return { ...base, ok: false, message: `${file} defines ${SERVER_NAME} inline. Replace it with a [mcp_servers.${SERVER_NAME}] table, then connect again. Nothing was changed.` };
      }
      const res = upsertTomlTable(existing, "mcp_servers", SERVER_NAME, { ...cmd, extra: def.id === "grok" ? { enabled: true } : undefined });
      next = res.text;
      changed = res.changed;
      entry = { [`mcp_servers.${SERVER_NAME}`]: { ...cmd, ...(def.id === "grok" ? { enabled: true } : {}) } };
    } else {
      const doc = readJsonc(existing);
      const keyPath = def.keyPath!(doc);
      const prev = getPath(doc, keyPath);
      const want = def.entry(cmd.command, cmd.args, doc) as Record<string, unknown>;
      // Keep keys the user added to our entry (env, timeouts), but switch it back on.
      const old = prev && typeof prev === "object" && !Array.isArray(prev) ? (prev as Record<string, unknown>) : null;
      const merged: Record<string, unknown> = old ? { ...old, ...want } : want;
      if (old?.env && "env" in want) merged.env = old.env;
      if (merged.disabled === true) delete merged.disabled;
      const res = upsertJsonc(existing, keyPath, merged);
      next = res.text;
      changed = res.changed;
      entry = merged;
      // A strict JSON file must stay strict JSON; JSONC files must still parse.
      let strict = def.format === "json";
      if (strict && existing.trim()) {
        try {
          JSON.parse(existing);
        } catch {
          strict = false;
        }
      }
      if (strict) JSON.parse(next);
      else readJsonc(next);
    }
  } catch (err) {
    return { ...base, ok: false, message: `Could not read ${file}: ${(err as Error).message}. Nothing was changed.` };
  }
  const action = !existing.trim() ? "create" : changed ? "update" : "unchanged";
  let backupPath: string | undefined;
  if (!dryRun && changed) {
    if (existing.length) backupPath = await backupFile(file);
    await writeAtomic(file, next.endsWith("\n") ? next : `${next}\n`);
  }
  const wantSkills = opts.skills !== false && def.skillsDir;
  const skills = wantSkills ? await installSkillsInto(paths, def.skillsDir!(e), dryRun) : null;
  const verb = dryRun
    ? action === "unchanged" ? "is already connected" : `would ${action} ${SERVER_NAME} in ${file}`
    : action === "unchanged" ? "was already connected" : `${action === "create" ? "created" : "updated"} ${file}`;
  const skillText = skills ? ` ${dryRun ? "Would install" : "Installed"} ${skills.count} skills to ${skills.dir}.` : "";
  return {
    ...base, ok: true, action, changed, entry, skills,
    ...(backupPath ? { backupPath } : {}),
    message: `${def.name} ${verb}.${skillText}${!dryRun && changed ? ` ${def.restart}` : ""}`,
  };
}

/** Connect one client, every client (`all`) or only the ones found on this computer (`detected`). */
export async function connectClients(target: string, paths: Paths, opts: ConnectOptions = {}): Promise<ConnectManyResult | ConnectClientResult> {
  if (target !== "all" && target !== "detected") return connectClient(target, paths, opts);
  const statuses = await listClients(paths, opts.env);
  const ids = statuses.filter((s) => target === "all" || s.detected).map((s) => s.id);
  const results: Record<string, ConnectClientResult> = {};
  for (const id of ids) results[id] = await connectClient(id, paths, opts);
  const ok = Object.values(results).filter((r) => r.ok).length;
  return {
    ok: ok > 0,
    target,
    dryRun: Boolean(opts.dryRun),
    results,
    message: ids.length
      ? `${opts.dryRun ? "Checked" : "Connected"} ${ok} of ${ids.length} clients. Restart each app to load vibe-edit.`
      : "No AI clients were found on this computer.",
  };
}

/** Skills folder per client id, for install-skills. */
export function clientSkillsDir(id: ClientId, paths: Paths): string | null {
  const def = CLIENTS.find((c) => c.id === id);
  return def?.skillsDir ? def.skillsDir(clientEnv(paths)) : null;
}

// ------------------------------------------------------------------------------- setup prompt

/** One prompt any AI with a terminal can run to set Vibe Edit up end to end. */
export function setupPrompt(paths: Paths): string {
  const cli = `node "${paths.cliPath}"`;
  return [
    "Set up Vibe Edit on this computer so you can edit video with it. Work step by step and show me each command before you run anything that installs software.",
    "",
    `1. Run \`${cli} doctor\` and read the report. It lists every tool with its status, version and what it unlocks.`,
    `2. Install the recommended core set. First preview it with \`${cli} setup recommended\` (a dry run that changes nothing). Show me the commands. After I agree, run \`${cli} setup recommended --confirm\`.`,
    "3. For anything else I need (speech, motion, 3D, sources), preview with `setup <tool-id>`, then run it with `--confirm` after I agree. If the result says needsUser, give me the exact command to run myself; do not retry with sudo.",
    "4. Large apps (Blender, DaVinci Resolve, CUDA) come from their official download pages. Give me the link and the verification step instead of installing them.",
    `5. Connect yourself: run \`${cli} connect <client> --dry-run\` for the AI app you are running in, show me the change, then run it without --dry-run. Clients: ${CLIENT_IDS.join(", ")}.`,
    `6. Check a starter renders: \`${cli} scaffold html --out ./vibe-starter-html --render\`. It should produce a 3 second test plate.`,
    `7. Run \`${cli} doctor\` again and summarize what is ready, what is missing, and anything I must do by hand.`,
    "",
    "Rules: no paid APIs and no API keys. Never paste passwords. Never edit other MCP servers in my config files.",
  ].join("\n");
}
