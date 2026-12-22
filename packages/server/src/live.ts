import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHome } from "./paths.js";
import { withLock } from "./setup-files.js";

/**
 * Live attach: one running server per library. The server announces itself in
 * <home>/server.json. CLI and MCP clients must agree on the library and the
 * installed runtime. The MCP package imports this without loading the HTTP server.
 */

export { defaultHome, findRepoRoot, resolveHome } from "./paths.js";
// The FFmpeg every surface runs, for clients that make their own previews.
export { mediaTool } from "./toolchain.js";

export interface ServerInfo {
  port: number;
  pid: number;
  version: string;
  startedAt: string;
}

export interface Health {
  ok: boolean;
  version: string;
  port: number;
  workspaceRoot: string;
  session?: string;
}

export type AttachSource = "env" | "server.json" | "default-port" | "started";

export interface LiveServer {
  url: string;
  source: AttachSource;
  home: string;
  version: string;
}

/** Where a client's requests go. `url` is null when the CLI runs the API in its own process. */
export interface Connection {
  url: string | null;
  source: AttachSource | "in-process";
  home: string;
  version?: string;
}

export const DEFAULT_PORT = 4173;

// The release contains both packages/server/dist and node_modules/@vibe-edit/server/dist.
// Resolve the running code itself, never another checkout named in the caller's environment.
const parent = fileURLToPath(new URL("../../../", import.meta.url));
const runtime = realpathSync(path.basename(parent) === "node_modules" ? path.dirname(parent) : parent);
const version: string = JSON.parse(readFileSync(path.join(runtime, "package.json"), "utf8")).version;
export const SESSION_HEADER = "X-Vibe-Edit-Session";

/** Match an install and library without exposing the install path in HTTP responses. */
export function sessionKey(home: string): string {
  return createHash("sha256").update(JSON.stringify([runtime, version, canonical(home)])).digest("hex");
}

export const serverInfoPath = (home: string) => path.join(home, "server.json");

export async function readServerInfo(home: string): Promise<ServerInfo | null> {
  try {
    const raw = JSON.parse(await fs.readFile(serverInfoPath(home), "utf8")) as Partial<ServerInfo>;
    if (!Number.isInteger(raw.port) || !Number.isInteger(raw.pid) || (raw.port as number) <= 0 || (raw.port as number) > 65535) return null;
    return { port: raw.port as number, pid: raw.pid as number, version: String(raw.version ?? ""), startedAt: String(raw.startedAt ?? "") };
  } catch {
    return null;
  }
}

export async function writeServerInfo(home: string, info: ServerInfo): Promise<void> {
  await fs.mkdir(home, { recursive: true });
  const file = serverInfoPath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(info, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** Remove server.json only when it still describes this process. */
export async function removeServerInfo(home: string, pid = process.pid): Promise<void> {
  const info = await readServerInfo(home);
  if (info?.pid === pid) await fs.unlink(serverInfoPath(home)).catch(() => undefined);
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function canonical(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

export function sameHome(a: string, b: string): boolean {
  return canonical(a) === canonical(b);
}

/** Accept only bare local origins. Pin localhost to loopback rather than consulting DNS. */
function localOrigin(value: string): string | null {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/*$/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.port === "0") return null;
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    return url.origin;
  } catch {
    return null;
  }
}

async function readHealth(url: string, timeoutMs = 1500): Promise<Health | null> {
  try {
    const res = await fetch(`${url}/api/health`, { redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as Health;
    if (body.ok !== true || typeof body.workspaceRoot !== "string" || !path.isAbsolute(body.workspaceRoot)) return null;
    return { ...body, session: res.headers.get(SESSION_HEADER) ?? undefined };
  } catch {
    return null;
  }
}

function compatible(h: Health, url: string): boolean {
  return h.version === version && h.port === Number(new URL(url).port || 80) && h.session === sessionKey(h.workspaceRoot);
}

export async function probeHealth(baseUrl: string, timeoutMs = 1500): Promise<Health | null> {
  const url = localOrigin(baseUrl);
  if (!url) return null;
  const h = await readHealth(url, timeoutMs);
  return h && compatible(h, url) ? h : null;
}

const loopback = (port: number) => `http://127.0.0.1:${port}`;

async function requireIdle(url: string): Promise<void> {
  const jobs = await fetch(`${url}/api/jobs?active=1`, { redirect: "error", signal: AbortSignal.timeout(1500) })
    .then(async res => res.ok ? ((await res.json()) as { jobs?: unknown }).jobs : null).catch(() => null);
  if (!Array.isArray(jobs) || jobs.length) {
    throw new Error("Another Vibe Edit installation uses this library. Wait for its jobs to finish and close that session before retrying.");
  }
}

/** A stale but idle session keeps its announcement. Use this runtime in-process without replacing it. */
export async function discoverSession(home: string, env: NodeJS.ProcessEnv): Promise<LiveServer | "in-process" | null> {
  if (env.VIBE_EDIT_SESSION === "isolated") return "in-process";
  const candidates = new Map<string, AttachSource>();
  const explicit = localOrigin(env.VIBE_EDIT_URL ?? "");
  if (explicit) candidates.set(explicit, "env");
  const info = await readServerInfo(home);
  const announced = info && pidAlive(info.pid) ? loopback(info.port) : null;
  if (announced && !candidates.has(announced)) candidates.set(announced, "server.json");
  const fallback = localOrigin(loopback(Number(env.VIBE_EDIT_PORT) || DEFAULT_PORT));
  if (fallback && !candidates.has(fallback)) candidates.set(fallback, "default-port");
  let stale = false;
  for (const [url, source] of candidates) {
    const h = await readHealth(url);
    if (!h) {
      if (url === announced && info && pidAlive(info.pid)) {
        throw new Error("The Vibe Edit session for this library is not responding. Check its jobs before retrying.");
      }
      continue;
    }
    if (!sameHome(h.workspaceRoot, home)) continue;
    if (compatible(h, url)) return { url, source, home, version };
    await requireIdle(url);
    stale = true;
  }
  return stale ? "in-process" : null;
}

export async function findLiveServer(home = resolveHome(), env: NodeJS.ProcessEnv = process.env): Promise<LiveServer | null> {
  const session = await discoverSession(home, env);
  return session === "in-process" ? null : session;
}

/** Two hosts can launch MCP at login. Only one may start the shared job queue. */
export async function mcpSession(home: string, env: NodeJS.ProcessEnv, autoStart: boolean) {
  const existing = await discoverSession(home, env);
  if (existing || !autoStart) return existing;
  const lock = path.join(home, ".server-start.lock");
  const result = await withLock(lock, { busy: "Another Vibe Edit session is starting. Retry shortly.", timeoutMs: 20_000 },
    async () => await discoverSession(home, env) ?? startLiveServer(home, { owned: true, env }));
  return result.value;
}

export class SessionChanged extends Error {}

/** A cached port may have been reused since the client connected. */
export async function sessionOrigin(url: string, home: string): Promise<string | null> {
  const origin = localOrigin(url);
  if (!origin) return null;
  const h = await readHealth(origin);
  return h && sameHome(h.workspaceRoot, home) && compatible(h, origin) ? origin : null;
}

/** Check before sending any payload and never follow redirects. */
export async function requestLive(url: string, home: string, apiPath: string, init: RequestInit): Promise<Response> {
  const origin = await sessionOrigin(url, home);
  if (!origin) throw new SessionChanged("Vibe Edit session changed. Reconnect before retrying.");
  if (!apiPath.startsWith("/api/")) throw new Error("Expected a local API path.");
  const headers = new Headers(init.headers);
  headers.set(SESSION_HEADER, sessionKey(home));
  return fetch(`${origin}${apiPath}`, { ...init, headers, redirect: "error" });
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/** Use the CLI in the same install, including when this module runs from node_modules. */
export function serverCliPath(): string {
  return path.join(runtime, "packages", "server", "dist", "cli.js");
}

/**
 * Start `vibe-edit serve --no-open` in the background for `home` (never the caller's
 * working folder) and wait until it answers. Uses 4173 when free, otherwise any free port.
 */
export async function startLiveServer(
  home = resolveHome(),
  opts: { port?: number; env?: NodeJS.ProcessEnv; timeoutMs?: number; owned?: boolean } = {},
): Promise<LiveServer> {
  const envPort = Number(opts.env?.VIBE_EDIT_PORT ?? process.env.VIBE_EDIT_PORT) || DEFAULT_PORT;
  const port = opts.port ?? (localOrigin(loopback(envPort)) && await portFree(envPort) ? envPort : 0);
  const child = spawn(process.execPath, [serverCliPath(), "serve", "--no-open", "--port", String(port)], {
    detached: true,
    stdio: opts.owned ? ["ignore", "ignore", "ignore", "ipc"] : "ignore",
    cwd: os.homedir(),
    env: { ...(opts.env ?? process.env), VIBE_EDIT_HOME: home, VIBE_EDIT_URL: "", VIBE_EDIT_REPO: runtime,
      VIBE_EDIT_MCP_OWNED: opts.owned ? "1" : "", VIBE_EDIT_EXIT_ON_STDIN_CLOSE: "" },
  });
  let spawnError: Error | null = null;
  child.once("error", (e) => (spawnError = e));
  child.unref();
  child.channel?.unref();
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (spawnError) throw new Error(`could not start the Vibe Edit server: ${(spawnError as Error).message}`);
    if (child.exitCode !== null || child.signalCode !== null) break;
    const info = await readServerInfo(home);
    if (!info || info.pid !== child.pid) continue;
    const url = loopback(info.port);
    const h = await probeHealth(url, 800);
    if (h && sameHome(h.workspaceRoot, home)) return { url, source: "started", home: h.workspaceRoot, version: h.version };
  }
  if (child.connected) child.disconnect();
  throw new Error(`started the Vibe Edit server for ${home} but it did not answer`);
}
