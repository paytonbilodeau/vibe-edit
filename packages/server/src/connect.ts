import type { JobStatus } from "@vibe-edit/shared";
import { createApp, createContext } from "./app.js";
import { discoverSession, requestLive, startLiveServer, type Connection, type LiveServer } from "./live.js";
import type { Paths } from "./paths.js";

/** What CLI commands and `vibe-edit tool` talk to. */
export interface ConnectedApi {
  request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T>;
  /** Where requests go. `live: true` can start a shared API when no session exists. */
  connection(opts?: { live?: boolean }): Promise<Connection>;
  /** Only when the API runs in this process: wait for a background job before the CLI exits. */
  waitForJob?: (jobId: string) => Promise<JobStatus>;
}

async function decode<T>(res: Response, method: string, apiPath: string): Promise<T> {
  const text = await res.text();
  let data: T & { error?: string };
  try {
    data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
  } catch {
    throw new Error(`${method} ${apiPath} returned ${res.status} without JSON`);
  }
  if (!res.ok) throw new Error(data.error ?? `${method} ${apiPath} failed with ${res.status}`);
  return data;
}

const init = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? undefined : { "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/**
 * Attach to the running server for this library (VIBE_EDIT_URL, then <home>/server.json,
 * then 127.0.0.1:4173). When none answers, run the API inside this process instead.
 */
export async function createCliApi(paths: Paths, env: NodeJS.ProcessEnv = process.env): Promise<ConnectedApi> {
  const live = await discoverSession(paths.home, env);
  if (live && live !== "in-process") {
    const conn: Connection = { url: live.url, source: live.source, home: live.home, version: live.version };
    return {
      request: async <T>(method: string, apiPath: string, body?: unknown) =>
        decode<T>(await requestLive(live.url, paths.home, apiPath, { ...init(method, body), signal: AbortSignal.timeout(120_000) }), method, apiPath),
      connection: async () => conn,
    };
  }
  const ctx = createContext(paths, 0);
  const app = createApp(ctx);
  let started: LiveServer | null = null;
  return {
    request: async <T>(method: string, apiPath: string, body?: unknown) => {
      // The old install may have begun a job while this client was idle.
      if (live === "in-process" && env.VIBE_EDIT_SESSION !== "isolated" && method !== "GET") {
        const current = await discoverSession(paths.home, env);
        if (current && current !== "in-process") throw new Error("A shared Vibe Edit session opened. Reconnect before editing.");
      }
      return decode<T>(await app.request(apiPath, init(method, body)), method, apiPath);
    },
    connection: async (opts) => {
      if (!opts?.live || live === "in-process") return { url: null, source: "in-process", home: paths.home };
      started ??= await startLiveServer(paths.home, { env });
      return { url: started.url, source: started.source, home: started.home, version: started.version };
    },
    waitForJob: (jobId) => ctx.jobs.wait(jobId, 6 * 60 * 60 * 1000),
  };
}
