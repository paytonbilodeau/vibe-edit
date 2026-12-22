import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, promises as fs, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentConnectionStatus, AgentRuntimeId } from "@vibe-edit/shared";
import { withoutHeavySlot } from "./jobs.js";
import type { Paths } from "./paths.js";
import { CLIENT_IDS, clientSkillsDir, connectClients, listClients, type ClientId } from "./setup-clients.js";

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
  mcpTarget: ClientId | null;
  notes: string;
}

// Listed by name so no one AI comes first. `pickAgent` falls back in this order.
const AGENTS: AgentDef[] = [
  {
    id: "antigravity", name: "Antigravity", bin: "agy", mcpTarget: "antigravity",
    authFiles: (h) => [path.join(h, ".gemini"), path.join(h, ".antigravity")],
    notes: "Talks to `agy acp` over the Agent Client Protocol (JSON-RPC on stdio).",
  },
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
    id: "cursor", name: "Cursor Agent", bin: "cursor-agent", mcpTarget: "cursor",
    authFiles: (h) => [path.join(h, ".cursor")],
    notes: "Runs `cursor-agent -p --output-format stream-json` on your Cursor login.",
  },
  {
    id: "grok", name: "Grok CLI", bin: "grok", mcpTarget: "grok",
    authFiles: (h) => [path.join(h, ".grok")],
    notes: "Runs the Grok Build CLI. Connect its MCP with `vibe-edit connect grok` (~/.grok/config.toml).",
  },
  {
    id: "manual", name: "Manual (copy prompt)", bin: null, mcpTarget: null, authFiles: () => [],
    notes: "No agent runs. Vibe Edit shows the prompt so you can paste it into any chat.",
  },
];

// ---------------------------------------------------------------------------- MCP config files
// Client formats, paths and safe writes live in setup-clients.ts.

export type McpTarget = ClientId;
export const MCP_TARGETS: McpTarget[] = CLIENT_IDS;

export async function detectAgents(paths: Paths, envPath = process.env.PATH ?? ""): Promise<AgentConnectionStatus[]> {
  const out: AgentConnectionStatus[] = [];
  const clients = new Map((await listClients(paths, { envPath })).map((c) => [c.id, c]));
  for (const a of AGENTS) {
    const cliPath = a.bin ? which(a.bin, envPath) : null;
    const detected = a.id === "manual" || Boolean(cliPath);
    const authed = a.id === "manual" || a.authFiles(paths.userHome).some((f) => existsSync(f));
    out.push({
      id: a.id,
      name: a.name,
      detected,
      cliPath,
      mcpConfigured: a.mcpTarget ? Boolean(clients.get(a.mcpTarget)?.configured) : false,
      subscriptionReady: detected && authed,
      notes: a.notes,
    });
  }
  return out;
}

/** The agents `runnerCommand` can drive without a window. */
const HEADLESS: ReadonlySet<AgentRuntimeId> = new Set<AgentRuntimeId>(["antigravity", "claude", "codex", "cursor"]);

export interface AgentPick {
  id: AgentRuntimeId;
  name: string;
  /** Its sign-in files were found. False means the CLI is installed and the sign-in could not be confirmed. */
  signedIn: boolean;
}

/**
 * The AI a job should ask.
 * - `auto` has no favourite: the first signed-in AI that can run without a window, then the first installed one.
 * - A named AI is a requirement. It runs when it is installed, signed in or not, and is never swapped for another.
 * - `claude` saved in a project was the default before 3.3, so it is a choice only when this request names it
 *   (`named`). Saved and not installed, the job falls back as `auto` does.
 * - `manual` never runs an AI.
 * Null when nothing can run; `agentUnavailable` gives the reason.
 */
export async function pickAgent(
  preferred: AgentRuntimeId | "auto", paths: Paths, envPath?: string, named = false,
): Promise<AgentPick | null> {
  if (preferred === "manual") return null;
  const found = (await detectAgents(paths, envPath)).filter((a) => HEADLESS.has(a.id) && a.detected);
  const wanted = found.find((a) => a.id === preferred);
  const free = preferred === "auto" || (preferred === "claude" && !named && !wanted);
  const pick = free ? found.find((a) => a.subscriptionReady) ?? found[0] : wanted;
  return pick ? { id: pick.id, name: pick.name, signedIn: pick.subscriptionReady } : null;
}

/** Why `pickAgent` returned null for this choice. */
export function agentUnavailable(preferred: AgentRuntimeId | "auto", named = false): string {
  const runnable = AGENTS.filter((a) => HEADLESS.has(a.id)).map((a) => a.name);
  const choices = `${runnable.slice(0, -1).join(", ")} or ${runnable[runnable.length - 1]}`;
  if (preferred === "manual") return `This project copies prompts by hand. Choose ${choices} for it to run this.`;
  const agent = AGENTS.find((a) => a.id === preferred);
  if (agent && !HEADLESS.has(agent.id)) return `${agent.name} cannot run this without a window. Choose ${choices}.`;
  if (agent && (named || agent.id !== "claude")) return `${agent.name} was not found on this computer. Install it or choose another AI.`;
  return "No AI app that can run here was found. Apply changes in this chat with the local editing tools.";
}

export interface ConnectResult {
  ok: boolean;
  configPath?: string;
  backupPath?: string;
  results?: Record<string, ConnectResult>;
  message: string;
}

/**
 * Add the `vibe-edit` MCP server to a client's config (or `all` / `detected`). Idempotent; the file is
 * backed up before any write and other servers are never touched. See setup-clients.ts.
 */
export async function connectMcp(target: string, paths: Paths, opts: { dryRun?: boolean; skills?: boolean } = {}): Promise<ConnectResult> {
  const res = await connectClients(target, paths, opts);
  if ("results" in res) {
    const results: Record<string, ConnectResult> = {};
    for (const [k, r] of Object.entries(res.results)) results[k] = { ok: r.ok, configPath: r.configPath, backupPath: r.backupPath, message: r.message };
    return { ok: res.ok, results, message: res.message };
  }
  return { ok: res.ok, configPath: res.configPath, backupPath: res.backupPath, message: res.message };
}

// ---------------------------------------------------------------------------- portable skills

export type SkillTarget = "agents" | Exclude<ClientId, "claude-desktop" | "zed">;
export const SKILL_TARGETS: SkillTarget[] = ["claude", "agents", "codex", "cursor", "opencode", "antigravity", "gemini", "grok", "vscode", "windsurf"];

/** Skills folder for a target. `agents` is the shared ~/.agents/skills folder that Codex and others read. */
export function skillInstallDir(target: SkillTarget, paths: Paths): string {
  if (target === "agents") return path.join(paths.userHome, ".agents", "skills");
  return clientSkillsDir(target, paths) ?? path.join(paths.userHome, ".agents", "skills");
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
    if (writtenDirs.includes(skillInstallDir(t, paths))) continue;
    const destRoot = skillInstallDir(t, paths);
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
  signal?: AbortSignal;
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

const detached = process.platform !== "win32";

/** Runs taskkill with these arguments and gives its exit code, or null if it could not start. */
export type TaskkillRun = (args: string[]) => Promise<number | null>;

const runTaskkill: TaskkillRun = (args) => new Promise((resolve) => {
  const killer = spawn("taskkill", args, { windowsHide: true, stdio: "ignore" });
  killer.once("error", () => resolve(null));
  killer.once("close", (code) => resolve(code));
});

/**
 * Windows has no process groups: taskkill /T ends a process and every process it started. Exit 0 means
 * stopped and 128 means nothing was left to stop. A polite request that fails is repeated with /F. If the
 * forced request fails too, warn and return false so the caller can end the process it holds directly.
 */
export async function taskkillTree(pid: number, force: boolean, run: TaskkillRun = runTaskkill,
  warn: (message: string) => void = (m) => console.warn(m)): Promise<boolean> {
  const args = (f: boolean) => ["/PID", String(pid), "/T", ...(f ? ["/F"] : [])];
  const done = (code: number | null) => code === 0 || code === 128;
  let code = await run(args(force));
  if (done(code)) return true;
  if (!force) {
    code = await run(args(true));
    if (done(code)) return true;
  }
  warn(`Could not stop process ${pid} and the processes it started (taskkill ${code === null ? "did not start" : `exited ${code}`}). `
    + "If they keep running, end them in Task Manager.");
  return false;
}

function stopTree(child: ChildProcess) {
  if (!child.pid) return;
  if (!detached) {
    void taskkillTree(child.pid, true).then((ok) => {
      if (!ok) child.kill();
    });
    return;
  }
  try {
    // The runner and its subprocesses share a dedicated process group.
    process.kill(-child.pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
  }
}

/** Running passes in this process, each with the function that stops its worker group. */
const passes = new Map<ChildProcess, (err: Error) => void>();
/** Engine processes (Python) this process started, each the leader of its own process group. */
const engineGroups = new Set<number>();
let workersFile: string | undefined;
let workersToken: string | undefined;
let enginesOpen = true;

/**
 * Shutdown closes engine admission before its last sweep, so a request still in progress cannot start an
 * engine after it. A server that starts opens it again.
 */
export function admitEngines(open: boolean) {
  enginesOpen = open;
}

/** False once shutdown has begun: no engine may start after that. */
export function enginesAdmitted(): boolean {
  return enginesOpen;
}

/**
 * List the worker groups still running in `file` (the server sets it from VIBE_EDIT_WORKERS_FILE),
 * so the desktop app can end them if the server stops responding. Undefined stops listing. The file
 * names this server's pid and the app's launch token, so an app ends only the workers of the server
 * it started.
 */
export function listWorkersIn(file: string | undefined, token?: string) {
  workersFile = file;
  workersToken = token;
  recordWorkers();
}

/**
 * List a running engine process with the worker groups until the returned function is called, so a
 * host that has to end a stuck server also ends the engine and everything it started.
 */
export function trackWorkerGroup(pid: number): () => void {
  engineGroups.add(pid);
  recordWorkers();
  return () => {
    if (engineGroups.delete(pid)) recordWorkers();
  };
}

function recordWorkers() {
  const file = workersFile;
  if (!file) return;
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    const groups = [...passes.keys()].map((c) => c.pid).filter(Boolean);
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, token: workersToken, groups: [...groups, ...engineGroups] }));
    renameSync(tmp, file);
  } catch {
    /* The host can still stop the server itself. */
  }
}

/** Stop every running pass and wait for its worker group to exit. Used when the server shuts down. */
export async function stopAllPasses(timeoutMs = 3000): Promise<void> {
  await Promise.all([...passes].map(([child, stop]) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    stop(new Error("Vibe Edit closed during the AI pass. Run it again after reopening."));
  })));
}

function groupRunning(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Stop engine processes still listed when the server shuts down, such as a check a request started
 * outside any job: ask each group to stop, wait up to `graceMs`, then end the groups still running.
 */
export async function stopEngineGroups(graceMs = 3000): Promise<void> {
  const pids = [...engineGroups];
  if (!pids.length) return;
  if (!detached) {
    await Promise.all(pids.map((pid) => taskkillTree(pid, true)));
    return;
  }
  for (const pid of pids) {
    try { process.kill(-pid, "SIGTERM"); } catch { /* already gone */ }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && pids.some(groupRunning)) await new Promise((r) => setTimeout(r, 50));
  for (const pid of pids.filter(groupRunning)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** Bound both streaming and session-based passes, even if the runner prints nothing. */
function watchPass(child: ChildProcess, opts: RunOptions) {
  const started = Date.now();
  const limit = opts.timeoutMs ?? 600_000;
  let failure: Error | undefined;
  const stop = (err: Error) => {
    if (failure) return;
    failure = err;
    stopTree(child);
  };
  if (child.pid) {
    passes.set(child, stop);
    recordWorkers();
  }
  const abort = () => stop(new Error("AI pass cancelled."));
  opts.signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => stop(new Error(`AI pass timed out after ${limit / 1000}s. Try fewer notes at once.`)), limit);
  const pulse = setInterval(() => opts.onLine?.(`Waiting for feedback (${Math.round((Date.now() - started) / 1000)}s of ${limit / 1000}s).`), 5000);
  opts.onLine?.(`AI pass started. Time limit ${limit / 1000}s.`);
  return new Promise<number | null>((resolve, reject) => {
    child.on("error", e => { failure ??= e; });
    child.once("close", code => {
      clearTimeout(timeout);
      clearInterval(pulse);
      opts.signal?.removeEventListener("abort", abort);
      // The runner has exited. Anything it left in its group (a helper, a background server) goes too.
      if (detached) stopTree(child);
      passes.delete(child);
      recordWorkers();
      if (failure) reject(failure);
      else resolve(code);
    });
  });
}

/** Run a prompt through the user's signed-in agent CLI and return its final text. */
/**
 * Ask an AI app and return its reply. Inside a heavy job the wait does not hold the job's place in the
 * render queue: the app may start renders of its own through the tools and wait for them.
 */
export function runAgent(agent: AgentRuntimeId, prompt: string, paths: Paths, opts: RunOptions): Promise<string> {
  return withoutHeavySlot(() => askAgent(agent, prompt, paths, opts));
}

async function askAgent(agent: AgentRuntimeId, prompt: string, paths: Paths, opts: RunOptions): Promise<string> {
  opts.signal?.throwIfAborted();
  const rc = await runnerCommand(agent, prompt, paths, opts.envPath);
  opts.signal?.throwIfAborted();
  if (agent === "antigravity") return runAcp(rc, prompt, opts);
  const child = spawn(rc.cmd, rc.args, { cwd: opts.cwd, env: rc.env, detached, stdio: ["ignore", "pipe", "pipe"] });
  const closed = watchPass(child, opts);
  let final = "";
  let buf = "";
  let err = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    buf += d;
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
  child.stderr.on("data", (d: string) => (err = (err + d).slice(-2000)));
  const code = await closed;
  if (buf.trim()) {
    try {
      final = textFromEvent(JSON.parse(buf)) ?? final;
    } catch {
      final ||= buf;
    }
  }
  if (code === 0 && final) return final;
  throw new Error(`${agent} exited ${code}${err ? `: ${err.slice(-400)}` : ""}`);
}

/** Minimal Agent Client Protocol client: initialize, new session, one prompt, collect text. */
function runAcp(rc: RunnerCommand, prompt: string, opts: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(rc.cmd, rc.args, { cwd: opts.cwd, env: rc.env, detached, stdio: ["pipe", "pipe", "pipe"] });
    const closed = watchPass(child, opts);
    child.stdin.on("error", () => stopTree(child));
    let nextId = 1;
    const pending = new Map<number, { res: (msg: Record<string, unknown>) => void; rej: (err: Error) => void }>();
    let text = "";
    let buf = "";
    let stderrTail = "";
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
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => (stderrTail = (stderrTail + d).slice(-1000)));
    child.stdout.on("data", (d: string) => {
      buf += d;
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
    const fail = (err: Error) => {
      for (const p of pending.values()) p.rej(err);
      pending.clear();
      reject(err);
    };
    closed.then(code => {
      if (pending.size) fail(new Error(`ACP process exited early (${code})${stderrTail ? `: ${stderrTail.slice(-300)}` : ""}`));
    }, fail);
    (async () => {
      const init = await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
      if (init.error) throw new Error(`ACP initialize failed: ${JSON.stringify(init.error)}`);
      const session = await call("session/new", { cwd: opts.cwd, mcpServers: [] });
      const sessionId = (session.result as { sessionId?: string })?.sessionId;
      if (!sessionId) throw new Error(`ACP session/new failed: ${JSON.stringify(session.error ?? session)}`);
      const done = await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
      if (done.error) throw new Error(`ACP prompt failed: ${JSON.stringify(done.error)}`);
      child.stdin.end();
      stopTree(child);
      await closed;
      resolve(text);
    })().catch(e => {
      if (child.exitCode === null && child.signalCode === null) stopTree(child);
      closed.then(() => reject(e), reject);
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
