import { spawn } from "node:child_process";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot, resolveHome } from "./paths.js";

/**
 * Live attach: one running server per library. The server announces itself in
 * <home>/server.json; the CLI and every MCP client find it there, so edits made by
 * any AI show up in the open Studio or desktop app. Node built-ins only: the MCP
 * package imports this file without loading the HTTP server.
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

export const serverInfoPath = (home: string) => path.join(home, "server.json");

export async function readServerInfo(home: string): Promise<ServerInfo | null> {
  try {
    const raw = JSON.parse(await fs.readFile(serverInfoPath(home), "utf8")) as Partial<ServerInfo>;
    if (!Number.isInteger(raw.port) || !Number.isInteger(raw.pid) || (raw.port as number) <= 0) return null;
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

export function sameHome(a: string, b: string): boolean {
  const norm = (p: string) => {
    let out = path.resolve(p);
    try {
      out = realpathSync(out);
    } catch {
      /* not created yet */
    }
    return process.platform === "win32" || process.platform === "darwin" ? out.toLowerCase() : out;
  };
  return norm(a) === norm(b);
}

export async function probeHealth(baseUrl: string, timeoutMs = 1500): Promise<Health | null> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as Partial<Health>;
    return body.ok && typeof body.workspaceRoot === "string" ? (body as Health) : null;
  } catch {
    return null;
  }
}

const loopback = (port: number) => `http://127.0.0.1:${port}`;

/**
 * Find a healthy server: VIBE_EDIT_URL, then <home>/server.json (live pid and a matching
 * library), then 127.0.0.1:4173 (or VIBE_EDIT_PORT) when it serves the same library.
 */
export async function findLiveServer(home = resolveHome(), env: NodeJS.ProcessEnv = process.env): Promise<LiveServer | null> {
  if (env.VIBE_EDIT_URL) {
    const url = env.VIBE_EDIT_URL.replace(/\/+$/, "");
    const h = await probeHealth(url);
    return h ? { url, source: "env", home: h.workspaceRoot, version: h.version } : null;
  }
  const info = await readServerInfo(home);
  if (info && pidAlive(info.pid)) {
    const url = loopback(info.port);
    const h = await probeHealth(url);
    if (h && sameHome(h.workspaceRoot, home)) return { url, source: "server.json", home: h.workspaceRoot, version: h.version };
  }
  const url = loopback(Number(env.VIBE_EDIT_PORT) || DEFAULT_PORT);
  const h = await probeHealth(url);
  if (h && sameHome(h.workspaceRoot, home)) return { url, source: "default-port", home: h.workspaceRoot, version: h.version };
  return null;
}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/**
 * The CLI to start. Prefer the repo layout (packages/server/dist/cli.js under the folder
 * holding engine/): the desktop runtime copies this package into node_modules, where the
 * sibling cli.js cannot find the root package.json.
 */
export function serverCliPath(): string {
  const fromRoot = path.join(findRepoRoot(), "packages", "server", "dist", "cli.js");
  return existsSync(fromRoot) ? fromRoot : path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
}

/**
 * Start `vibe-edit serve --no-open` in the background for `home` (never the caller's
 * working folder) and wait until it answers. Uses 4173 when free, otherwise any free port.
 */
export async function startLiveServer(
  home = resolveHome(),
  opts: { port?: number; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<LiveServer> {
  const envPort = Number(opts.env?.VIBE_EDIT_PORT ?? process.env.VIBE_EDIT_PORT) || DEFAULT_PORT;
  const port = opts.port ?? ((await portFree(envPort)) ? envPort : 0);
  const child = spawn(process.execPath, [serverCliPath(), "serve", "--no-open", "--port", String(port)], {
    detached: true,
    stdio: "ignore",
    cwd: os.homedir(),
    env: { ...(opts.env ?? process.env), VIBE_EDIT_HOME: home },
  });
  let spawnError: Error | null = null;
  child.once("error", (e) => (spawnError = e));
  child.unref();
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (spawnError) throw new Error(`could not start the Vibe Edit server: ${(spawnError as Error).message}`);
    const info = await readServerInfo(home);
    const url = info && info.pid === child.pid ? loopback(info.port) : port ? loopback(port) : null;
    if (!url) continue;
    const h = await probeHealth(url, 800);
    if (h && sameHome(h.workspaceRoot, home)) return { url, source: "started", home: h.workspaceRoot, version: h.version };
  }
  throw new Error(`started the Vibe Edit server for ${home} but it did not answer`);
}

/** Open a URL in the default browser. VIBE_EDIT_NO_BROWSER=1 turns this off (tests, CI). */
export function openUrl(url: string): boolean {
  if (process.env.VIBE_EDIT_NO_BROWSER === "1") return false;
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
    return true;
  } catch {
    return false;
  }
}
