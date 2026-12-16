import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import { WebSocketServer, type WebSocket } from "ws";
import { createApp, createContext, isAllowedLoopbackOrigin, type AppContext } from "./app.js";
import { runServerStartHooks } from "./extensions.js";
import { resolvePaths, type Paths } from "./paths.js";

export interface RunningServer {
  ctx: AppContext;
  url: string;
  port: number;
  close(): Promise<void>;
}

/** Start HTTP + WebSocket (/ws) on 127.0.0.1. Port 0 picks a free port. */
export async function startServer(opts: { port?: number; host?: string; paths?: Paths } = {}): Promise<RunningServer> {
  const paths = opts.paths ?? resolvePaths();
  const host = opts.host ?? "127.0.0.1";
  const ctx = createContext(paths, opts.port ?? 4173);
  const app = createApp(ctx);
  const server = await new Promise<Server>((resolve, reject) => {
    const s = serve({ fetch: app.fetch, port: opts.port ?? 4173, hostname: host }, () => resolve(s as Server)) as Server;
    s.once("error", reject);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (opts.port ?? 4173);
  ctx.port = port;

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/ws") return socket.destroy();
    const origin = req.headers.origin;
    if (req.headers["sec-fetch-site"] === "cross-site" || (origin && !isAllowedLoopbackOrigin(origin))) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const client of wss.clients) if ((client as WebSocket).readyState === 1) client.send(data);
  };
  const onJob = (job: JobStatus) => broadcast({ type: "job:update", job });
  const onProject = (project: ProjectState) => broadcast({ type: "project:update", project });
  ctx.jobs.on("job", onJob);
  ctx.store.on("project", onProject);
  wss.on("connection", (ws) => ws.send(JSON.stringify({ type: "hello", version: "1.0.0" })));
  const stopHooks = runServerStartHooks(ctx);

  return {
    ctx,
    port,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        void stopHooks();
        ctx.jobs.off("job", onJob);
        ctx.store.off("project", onProject);
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
