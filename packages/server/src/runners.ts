import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type { AgentConnectionStatus, AgentRuntimeId } from "@vibe-edit/shared";
import type { Paths } from "./paths.js";

/**
 * Bring-your-own-subscription agent runners. Vibe Edit never asks for an API key: it drives the
 * CLI the user is already signed in to, and strips API-key variables so the CLI bills the
 * user's subscription login instead of a metered key.
 */

export const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "XAI_API_KEY",
  "CURSOR_API_KEY",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
];

export function subscriptionEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of STRIPPED_ENV) delete env[key];
  return env;
}

export function which(bin: string, envPath = process.env.PATH ?? ""): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try {
        accessSync(p, constants.X_OK);
        return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

interface AgentDef {
  id: AgentRuntimeId;
  name: string;
  bin: string | null;
  authFiles: (home: string) => string[];
  mcpTarget: McpTarget | null;
  notes: string;
}

const AGENTS: AgentDef[] = [
  {
    id: "claude", name: "Claude Code", bin: "claude", mcpTarget: "claude",
    authFiles: (h) => [path.join(h, ".claude.json"), path.join(h, ".claude", ".credentials.json")],
    notes: "Runs `claude -p --output-format stream-json` on your Claude subscription login (API keys stripped).",
  },
  {
    id: "codex", name: "Codex CLI", bin: "codex", mcpTarget: "codex",
    authFiles: (h) => [path.join(process.env.CODEX_HOME ?? path.join(h, ".codex"), "auth.json")],
    notes: "Runs `codex exec --json` in an isolated CODEX_HOME that links only your ChatGPT auth.json.",
  },
  {
    id: "antigravity", name: "Antigravity", bin: "agy", mcpTarget: "antigravity",
    authFiles: (h) => [path.join(h, ".gemini"), path.join(h, ".antigravity")],
    notes: "Talks to `agy acp` over the Agent Client Protocol (JSON-RPC on stdio).",
  },
  {
    id: "cursor", name: "Cursor Agent", bin: "cursor-agent", mcpTarget: "cursor",
    authFiles: (h) => [path.join(h, ".cursor")],
    notes: "Runs `cursor-agent -p --output-format stream-json` on your Cursor login.",
  },
  {
    id: "grok", name: "Grok CLI", bin: "grok", mcpTarget: "grok",
    authFiles: (h) => [path.join(h, ".grok")],
    notes: "Connects Vibe Edit MCP directly into ~/.grok/mcp.json.",
  },
  {
    id: "manual", name: "Manual (copy prompt)", bin: null, mcpTarget: null, authFiles: () => [],
    notes: "No agent runs. Vibe Edit shows the prompt so you can paste it into any chat.",
  },
];

// ---------------------------------------------------------------------------- MCP config files

export type McpTarget = "claude-desktop" | "claude" | "codex" | "antigravity" | "cursor" | "opencode" | "grok";
export const MCP_TARGETS: McpTarget[] = ["claude-desktop", "claude", "codex", "antigravity", "cursor", "opencode", "grok"];

export function mcpConfigPath(target: McpTarget, home: string): string {
  switch (target) {
    case "claude-desktop":
      if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
      if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
      return path.join(home, ".config", "Claude", "claude_desktop_config.json");
    case "claude":
      return path.join(home, ".claude.json");
    case "codex":
      return path.join(process.env.CODEX_HOME ?? path.join(home, ".codex"), "config.toml");
    case "antigravity":
      return path.join(home, ".gemini", "antigravity", "mcp_config.json");
    case "cursor":
      return path.join(home, ".cursor", "mcp.json");
    case "opencode":
      return path.join(home, ".config", "opencode", "opencode.json");
    case "grok":
      return path.join(home, ".grok", "mcp.json");
  }
}

async function mcpConfigured(target: McpTarget, home: string): Promise<boolean> {
  try {
    return (await fs.readFile(mcpConfigPath(target, home), "utf8")).includes("vibe-edit");
  } catch {
    return false;
  }
}

export async function detectAgents(paths: Paths, envPath = process.env.PATH ?? ""): Promise<AgentConnectionStatus[]> {
  const out: AgentConnectionStatus[] = [];
  for (const a of AGENTS) {
    const cliPath = a.bin ? which(a.bin, envPath) : null;
    const detected = a.id === "manual" || Boolean(cliPath);
    const authed = a.id === "manual" || a.authFiles(paths.userHome).some((f) => existsSync(f));
    out.push({
      id: a.id,
      name: a.name,
      detected,
      cliPath,
      mcpConfigured: a.mcpTarget ? await mcpConfigured(a.mcpTarget, paths.userHome) : false,
      subscriptionReady: detected && authed,
      notes: a.notes,
    });
  }
  return out;
}

export interface ConnectResult {
  ok: boolean;
  configPath?: string;
  backupPath?: string;
  results?: Record<string, ConnectResult>;
  message: string;
}

/** Add a `vibe-edit` MCP server entry to an agent's config, backing the old file up as .bak first. */
export async function connectMcp(target: string, paths: Paths): Promise<ConnectResult> {
  if (target === "all") {
    const results: Record<string, ConnectResult> = {};
    for (const item of MCP_TARGETS) {
      results[item] = await connectMcp(item, paths);
    }
    const okCount = Object.values(results).filter((r) => r.ok).length;
    return {
      ok: okCount > 0,
      results,
      message: `Connected vibe-edit MCP to ${okCount}/${MCP_TARGETS.length} clients. Restart each app to load it.`,
    };
  }
  const t = (target === "claude-code" ? "claude" : target) as McpTarget;
  if (!MCP_TARGETS.includes(t)) return { ok: false, message: `unknown MCP target ${target}; use one of ${MCP_TARGETS.join(", ")}, all` };
  const file = mcpConfigPath(t, paths.userHome);
  const command = process.execPath;
  const args = [paths.cliPath, "mcp"];
  let backupPath: string | undefined;
  let existing = "";
  if (existsSync(file)) {
    existing = await fs.readFile(file, "utf8");
    backupPath = `${file}.bak`;
    await fs.copyFile(file, backupPath);
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (t === "codex") {
    const block = `[mcp_servers.vibe-edit]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
    const re = /\[mcp_servers\.(?:"vibe-edit"|vibe-edit)\][\s\S]*?(?=\n\[|$)/;
    const next = re.test(existing) ? existing.replace(re, block.trimEnd()) : `${existing.trimEnd()}${existing ? "\n\n" : ""}${block}`;
    await fs.writeFile(file, next.endsWith("\n") ? next : `${next}\n`);
  } else {
    let json: Record<string, unknown> = {};
    if (existing.trim()) {
      try {
        json = JSON.parse(existing) as Record<string, unknown>;
      } catch {
        return { ok: false, configPath: file, backupPath, message: `${file} is not valid JSON; left unchanged` };
      }
    }
    if (t === "opencode") {
      const mcp = (json.mcp as Record<string, unknown>) ?? {};
      mcp["vibe-edit"] = { type: "local", command: [command, ...args], enabled: true };
      json.mcp = mcp;
    } else {
      const servers = (json.mcpServers as Record<string, unknown>) ?? {};
      servers["vibe-edit"] = t === "claude" ? { type: "stdio", command, args, env: {} } : { command, args };
      json.mcpServers = servers;
    }
    await fs.writeFile(file, `${JSON.stringify(json, null, 2)}\n`);
  }
  return { ok: true, configPath: file, backupPath, message: `Connected vibe-edit MCP to ${t}. Restart the app to load it.` };
}

// ---------------------------------------------------------------------------- portable skills

export type SkillTarget = "claude" | "agents" | "codex" | "cursor" | "opencode" | "antigravity";
export const SKILL_TARGETS: SkillTarget[] = ["claude", "agents", "codex", "cursor", "opencode", "antigravity"];

export function skillInstallDir(target: SkillTarget, home: string): string {
  switch (target) {
    case "claude":
      return path.join(home, ".claude", "skills");
    case "agents":
      return path.join(home, ".agents", "skills");
    case "codex":
      return path.join(process.env.CODEX_HOME ?? path.join(home, ".codex"), "skills");
    case "cursor":
      return path.join(home, ".cursor", "skills");
    case "opencode":
      return path.join(home, ".config", "opencode", "skills");
    case "antigravity":
      return path.join(home, ".gemini", "antigravity", "skills");
  }
}

export interface SkillEntry {
  name: string;
  description: string;
  filePath: string;
}

function parseFrontmatter(md: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  if (!m) return {};
  const out: { name?: string; description?: string } = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w+):\s*(.+)$/.exec(line.trim());
    if (!kv) continue;
    const val = kv[2].trim().replace(/^["']|["']$/g, "");
    if (kv[1] === "name") out.name = val;
    if (kv[1] === "description") out.description = val;
  }
  return out;
}

export async function listSkills(paths: Paths): Promise<SkillEntry[]> {
  if (!existsSync(paths.skillsDir)) return [];
  const entries = await fs.readdir(paths.skillsDir, { withFileTypes: true });
  const skills: SkillEntry[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const filePath = path.join(paths.skillsDir, e.name, "SKILL.md");
    if (!existsSync(filePath)) continue;
    const md = await fs.readFile(filePath, "utf8");
    const fm = parseFrontmatter(md);
    skills.push({
      name: fm.name || e.name,
      description: fm.description || "",
      filePath,
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export async function getSkill(paths: Paths, name: string): Promise<{ name: string; description: string; content: string; filePath: string } | null> {
  if (!/^[\w-]+$/.test(name)) return null;
  const direct = path.join(paths.skillsDir, name, "SKILL.md");
  const filePath = existsSync(direct) ? direct : (await listSkills(paths)).find((s) => s.name === name)?.filePath;
  if (!filePath || !existsSync(filePath)) return null;
  const content = await fs.readFile(filePath, "utf8");
  const fm = parseFrontmatter(content);
  return { name: fm.name || name, description: fm.description || "", content, filePath };
}

export async function installSkills(
  target: string,
  paths: Paths,
): Promise<{ ok: boolean; target: string; installedCount: number; paths: string[]; message: string }> {
  const skills = await listSkills(paths);
  if (!skills.length) {
    return { ok: false, target, installedCount: 0, paths: [], message: "No bundled skills found in skills/." };
  }
  const targets: SkillTarget[] =
    target === "all"
      ? SKILL_TARGETS
      : SKILL_TARGETS.includes(target as SkillTarget)
        ? [target as SkillTarget]
        : [];
  if (!targets.length) {
    return { ok: false, target, installedCount: 0, paths: [], message: `unknown skill target ${target}; use one of ${SKILL_TARGETS.join(", ")}, all` };
  }
  const writtenDirs: string[] = [];
  for (const t of targets) {
    const destRoot = skillInstallDir(t, paths.userHome);
    await fs.mkdir(destRoot, { recursive: true });
    for (const s of skills) {
      const srcDir = path.dirname(s.filePath);
      const destDir = path.join(destRoot, path.basename(srcDir));
      await fs.cp(srcDir, destDir, { recursive: true, force: true });
    }
    writtenDirs.push(destRoot);
  }
  return {
    ok: true,
    target,
    installedCount: skills.length,
    paths: writtenDirs,
    message: `Installed ${skills.length} Vibe Edit skills to ${writtenDirs.join(", ")}.`,
  };
}

// ---------------------------------------------------------------------------- running prompts

export interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  onLine?: (line: string) => void;
  envPath?: string;
}

export interface RunnerCommand {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

async function isolatedCodexHome(paths: Paths): Promise<string> {
  const dir = path.join(paths.home, "runners", "codex-home");
  await fs.mkdir(dir, { recursive: true });
  const src = path.join(process.env.CODEX_HOME ?? path.join(paths.userHome, ".codex"), "auth.json");
  const link = path.join(dir, "auth.json");
  if (existsSync(src)) {
    await fs.rm(link, { force: true });
    await fs.symlink(src, link);
  }
  return dir;
}

export async function runnerCommand(agent: AgentRuntimeId, prompt: string, paths: Paths, envPath?: string): Promise<RunnerCommand> {
  const env = subscriptionEnv();
  if (envPath) env.PATH = envPath;
  const find = (bin: string) => {
    const p = which(bin, env.PATH ?? "");
    if (!p) throw new Error(`${bin} is not installed or not on PATH`);
    return p;
  };
  switch (agent) {
    case "claude":
      return { cmd: find("claude"), args: ["-p", prompt, "--output-format", "stream-json", "--verbose"], env };
    case "codex":
      return {
        cmd: find("codex"),
        args: ["exec", "--json", "--skip-git-repo-check", prompt],
        env: { ...env, CODEX_HOME: await isolatedCodexHome(paths) },
      };
    case "cursor":
      return { cmd: find("cursor-agent"), args: ["-p", prompt, "--output-format", "stream-json"], env };
    case "antigravity":
      return { cmd: find("agy"), args: ["acp"], env };
    default:
      throw new Error(`${agent} has no headless runner; use the manual prompt instead`);
  }
}

/** Pull the assistant's text out of one JSON event line from any of the supported CLIs. */
export function textFromEvent(evt: Record<string, unknown>): string | null {
  if (evt.type === "result" && typeof evt.result === "string") return evt.result;
  const item = evt.item as Record<string, unknown> | undefined;
  if (evt.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") return item.text;
  const msg = evt.msg as Record<string, unknown> | undefined;
  if (msg?.type === "agent_message" && typeof msg.message === "string") return msg.message;
  return null;
}

/** Run a prompt through the user's signed-in agent CLI and return its final text. */
export async function runAgent(agent: AgentRuntimeId, prompt: string, paths: Paths, opts: RunOptions): Promise<string> {
  const rc = await runnerCommand(agent, prompt, paths, opts.envPath);
  if (agent === "antigravity") return runAcp(rc, prompt, opts);
  return new Promise((resolve, reject) => {
    const child = spawn(rc.cmd, rc.args, { cwd: opts.cwd, env: rc.env, stdio: ["ignore", "pipe", "pipe"] });
    let final = "";
    let buf = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? 15 * 60_000);
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        opts.onLine?.(line.length > 400 ? `${line.slice(0, 400)}...` : line);
        try {
          const t = textFromEvent(JSON.parse(line) as Record<string, unknown>);
          if (t) final = t;
        } catch {
          final = final || line;
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && final) resolve(final);
      else reject(new Error(`${agent} exited ${code}${err ? `: ${err.slice(-400)}` : ""}`));
    });
  });
}

/** Minimal Agent Client Protocol client: initialize, new session, one prompt, collect text. */
function runAcp(rc: RunnerCommand, prompt: string, opts: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(rc.cmd, rc.args, { cwd: opts.cwd, env: rc.env, stdio: ["pipe", "pipe", "pipe"] });
    let nextId = 1;
    const pending = new Map<number, { res: (msg: Record<string, unknown>) => void; rej: (err: Error) => void }>();
    let text = "";
    let buf = "";
    let stderrTail = "";
    const killChild = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    };
    const timer = setTimeout(killChild, opts.timeoutMs ?? 15 * 60_000);
    const send = (obj: Record<string, unknown>) => {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
      }
    };
    const call = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        send({ id, method, params });
      });
    child.stderr.on("data", (d: Buffer) => (stderrTail = (stderrTail + d.toString()).slice(-1000)));
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof msg.id === "number" && !msg.method && pending.has(msg.id)) {
          pending.get(msg.id)!.res(msg);
          pending.delete(msg.id);
        } else if (msg.method === "session/update") {
          const update = (msg.params as { update?: Record<string, unknown> })?.update;
          const content = update?.content as { type?: string; text?: string } | undefined;
          if (update?.sessionUpdate === "agent_message_chunk" && content?.type === "text" && content.text) {
            text += content.text;
            opts.onLine?.(content.text);
          }
        } else if (msg.method && msg.id !== undefined) {
          // Never block on a modal request: cancel permissions, refuse anything else.
          if (msg.method === "session/request_permission") send({ id: msg.id, result: { outcome: { outcome: "cancelled" } } });
          else send({ id: msg.id, error: { code: -32601, message: "not supported by Vibe Edit" } });
        }
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      for (const p of pending.values()) p.rej(err);
      pending.clear();
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const err = new Error(`ACP process exited early (${code})${stderrTail ? `: ${stderrTail.slice(-300)}` : ""}`);
      for (const p of pending.values()) p.rej(err);
      pending.clear();
    });
    (async () => {
      const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
      if (init.error) throw new Error(`ACP initialize failed: ${JSON.stringify(init.error)}`);
      const session = await call("session/new", { cwd: opts.cwd, mcpServers: [] });
      const sessionId = (session.result as { sessionId?: string })?.sessionId;
      if (!sessionId) throw new Error(`ACP session/new failed: ${JSON.stringify(session.error ?? session)}`);
      const done = await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
      if (done.error) throw new Error(`ACP prompt failed: ${JSON.stringify(done.error)}`);
      child.stdin.end();
      killChild();
      resolve(text);
    })().catch((e) => {
      killChild();
      reject(e);
    });
  });
}

/** First JSON object or array in an agent reply (fenced or bare). */
export function extractJson<T = unknown>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidates = [fenced?.[1], text];
  for (const c of candidates) {
    if (!c) continue;
    const start = c.search(/[[{]/);
    if (start < 0) continue;
    for (let end = c.length; end > start; end--) {
      const ch = c[end - 1];
      if (ch !== "}" && ch !== "]") continue;
      try {
        return JSON.parse(c.slice(start, end)) as T;
      } catch {
        /* shrink */
      }
    }
  }
  return null;
}
