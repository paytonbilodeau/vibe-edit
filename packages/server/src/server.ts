import type { Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { serve } from "@hono/node-server";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import { WebSocketServer, type WebSocket } from "ws";
import { createApp, createContext, isLoopbackHost, isAllowedLoopbackOrigin, VERSION, type AppContext } from "./app.js";
import { KILL_GRACE_MS } from "./engine.js";
import { runServerStartHooks } from "./extensions.js";
import { pidAlive, readServerInfo, removeServerInfo, SESSION_HEADER, sessionKey, writeServerInfo } from "./live.js";
import { resolvePaths, type Paths } from "./paths.js";
import { admitEngines, listWorkersIn, stopAllPasses, stopEngineGroups } from "./runners.js";

/** How long shutdown waits for a cancelled job: the longest engine grace period plus time to report. */
const JOB_STOP_MS = Math.max(2000, ...Object.values(KILL_GRACE_MS)) + 2000;
/** How long requests still in progress get to answer once the jobs have stopped. */
const DRAIN_MS = 1000;

export interface RunningServer {
  ctx: AppContext;
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * Start HTTP + WebSocket (/ws) on 127.0.0.1. Port 0 picks a free port.
 * The server announces itself in <home>/server.json so the CLI and MCP clients attach to it,
 * and watches the library so changes made by other processes reach open Studios.
 */
export async function startServer(opts: { port?: number; host?: string; paths?: Paths; announce?: boolean; watchMs?: number } = {}): Promise<RunningServer> {
  // Settings from the desktop app for this server only. Its children (agents, an MCP server they
  // start, a background serve) must not inherit them.
  const exitWithStdin = process.env.VIBE_EDIT_EXIT_ON_STDIN_CLOSE === "1";
  const owned = process.env.VIBE_EDIT_MCP_OWNED === "1";
  const workersFile = process.env.VIBE_EDIT_WORKERS_FILE;
  const workersToken = process.env.VIBE_EDIT_WORKERS_TOKEN;
  delete process.env.VIBE_EDIT_EXIT_ON_STDIN_CLOSE;
  delete process.env.VIBE_EDIT_MCP_OWNED;
  delete process.env.VIBE_EDIT_WORKERS_FILE;
  delete process.env.VIBE_EDIT_WORKERS_TOKEN;
  const paths = opts.paths ?? resolvePaths();
  const host = opts.host ?? "127.0.0.1";
  const ctx = createContext(paths, opts.port ?? 4173);
  const app = createApp(ctx);
  if (workersFile) listWorkersIn(workersFile, workersToken);
  admitEngines(true);
  let pendingRequests = 0;
  let onIdle: (() => void) | undefined;
  const dispatch: typeof app.fetch = async (req, ...args) => {
    const expected = req.headers.get(SESSION_HEADER);
    if (expected && expected !== sessionKey(paths.home)) {
      return Response.json({ error: "Vibe Edit session changed. Reconnect before retrying." }, { status: 409 });
    }
    pendingRequests++;
    try {
      const response = await app.fetch(req, ...args);
      if (new URL(req.url).pathname === "/api/health") response.headers.set(SESSION_HEADER, sessionKey(paths.home));
      return response;
    } finally {
      pendingRequests--;
      onIdle?.();
    }
  };
  const server = await new Promise<Server>((resolve, reject) => {
    const s = serve({ fetch: dispatch, port: opts.port ?? 4173, hostname: host }, () => resolve(s as Server)) as Server;
    s.once("error", reject);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? 4173);
  ctx.port = port;

  const wss = new WebSocketServer({ noServer: true });
  const summaries = new WeakSet<WebSocket>();
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/ws") return socket.destroy();
    const origin = req.headers.origin;
    if (!isLoopbackHost(req.headers.host) || req.headers["sec-fetch-site"] === "cross-site" || (origin && !isAllowedLoopbackOrigin(origin))) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (new URL(req.url ?? "/", "http://x").searchParams.get("summary") === "1") summaries.add(ws);
      wss.emit("connection", ws, req);
    });
  });
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const client of wss.clients) if ((client as WebSocket).readyState === 1) client.send(data);
  };
  const pending = new Map<string, NodeJS.Timeout>();
  const sendJob = (job: JobStatus) => broadcast({ type: "job:update", job: { ...job, logs: job.logs.slice(-6) } });
  const onJob = (job: JobStatus) => {
    if (job.status !== "running" || job.stageLabel === "Stopping...") {
      clearTimeout(pending.get(job.id));
      pending.delete(job.id);
      sendJob(job);
    } else if (!pending.has(job.id)) {
      pending.set(job.id, setTimeout(() => {
        pending.delete(job.id);
        const latest = ctx.jobs.get(job.id);
        if (latest) sendJob(latest);
      }, 250));
    }
  };
  const onProject = (project: ProjectState) => {
    // Older Studios replace their local project wholesale. Only opted-in clients refetch details.
    const { id, name, updatedAt, activeVersionId } = project;
    let full, summary;
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      if (summaries.has(client)) {
        summary ??= JSON.stringify({ type: "project:summary", id, name, updatedAt, activeVersionId, wordCount: project.words.length });
        client.send(summary);
      } else {
        full ??= JSON.stringify({ type: "project:update", project });
        client.send(full);
      }
    }
  };
  const onDelete = (id: string) => broadcast({ type: "project:delete", id });
  ctx.jobs.on("job", onJob);
  ctx.store.on("project", onProject);
  ctx.store.on("delete", onDelete);
  wss.on("connection", (ws) => ws.send(JSON.stringify({ type: "hello", version: VERSION })));
  const stopHooks = runServerStartHooks(ctx);

  // Pick up edits made by another process sharing this library (CLI in-process, a second server).
  await ctx.store.refresh(false).catch(() => undefined);
  let refreshing = false;
  const watcher = setInterval(() => {
    if (refreshing) return;
    refreshing = true;
    ctx.store.refresh().catch(() => undefined).finally(() => (refreshing = false));
  }, opts.watchMs ?? 1500);
  watcher.unref();

  const announce = opts.announce ?? true;
  const info = { port, pid: process.pid, version: VERSION, startedAt: new Date().toISOString() };
  if (announce) await writeServerInfo(paths.home, info).catch(() => undefined);
  // If the announced server goes away (for example a desktop app quits), claim server.json again.
  const heartbeat = setInterval(async () => {
    const cur = await readServerInfo(paths.home);
    if (!cur || (cur.pid !== process.pid && !pidAlive(cur.pid))) await writeServerInfo(paths.home, info).catch(() => undefined);
  }, 5000);
  heartbeat.unref();
  if (!announce) clearInterval(heartbeat);

  let closing: Promise<void> | undefined;
  const close = () => (closing ??= (async () => {
    // Stop admitting jobs before taking the list to cancel, so nothing starts in between. A late
    // request gets a 503. Stop listening too; requests already in progress may finish, but none of
    // them can start an engine after the last sweep below.
    ctx.jobs.close();
    admitEngines(false);
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections?.();
    clearInterval(watcher);
    clearInterval(heartbeat);
    // Engine jobs run in their own process group, so a terminal Ctrl-C does not reach them.
    // Cancel them here: the abort stops each job's whole process tree along with the server.
    await Promise.all(ctx.jobs.list().filter(j => j.status === "running" || j.status === "queued").map(j => {
      ctx.jobs.cancel(j.id);
      return ctx.jobs.wait(j.id, JOB_STOP_MS).catch(() => undefined);
    }));
    // Then end any AI pass still running, including one that outlived its job.
    await stopAllPasses();
    // Engine processes started outside any job (a request's quick check) stop with the server too.
    await stopEngineGroups();
    if (workersFile) listWorkersIn(undefined);
    await stopHooks();
    for (const timer of pending.values()) clearTimeout(timer);
    ctx.jobs.off("job", onJob);
    ctx.store.off("project", onProject);
    ctx.store.off("delete", onDelete);
    if (announce) await removeServerInfo(paths.home);
    for (const c of wss.clients) c.terminate();
    wss.close();
    // Give requests still in progress a moment to answer, then end their connections.
    await Promise.race([drained, delay(DRAIN_MS)]);
    server.closeAllConnections?.();
    await drained;
  })());

  // The desktop app holds this server's stdin open. When the app quits, restarts for an update or
  // crashes, the pipe closes: shut down like Ctrl-C so jobs and their workers stop first.
  if (exitWithStdin) {
    const exit = () => void close().finally(() => process.exit(0));
    process.stdin.once("end", exit).once("close", exit).once("error", exit).resume();
  }

  // Losing the MCP owner closes its IPC pipe even after a crash. Finish accepted work
  // before retiring the listener. A manually started server has no such owner.
  if (owned) {
    const retire = () => {
      const finish = () => {
        if (pendingRequests || ctx.jobs.list().some(j => j.status === "running" || j.status === "queued")) return;
        ctx.jobs.off("job", finish);
        onIdle = undefined;
        void close().finally(() => process.exit(0));
      };
      onIdle = finish;
      ctx.jobs.on("job", finish);
      finish();
    };
    if (process.connected) process.once("disconnect", retire);
    else retire();
  }

  return { ctx, port, url: `http://${host}:${port}`, close };
}
