import { findLiveServer, probeHealth, resolveHome, startLiveServer, type Connection } from "@vibe-edit/server/live";

export type { Connection } from "@vibe-edit/server/live";

/** Minimal surface the tools need; tests pass a stub. */
export interface VibeApi {
  request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T>;
  /** Where requests go. `live: true` makes sure a real server runs (needed for Studio links). Optional for stubs. */
  connection?(opts?: { live?: boolean }): Promise<Connection>;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Inline media scans can take several minutes. Older servers ignore the async preference. */
export function requestTimeoutMs(path: string) {
  if (/\/(qa|audit-joins|check-repeats|cuts\/(review|remove|tighten)|inspect\/(screen-activity|lip-sync)|audio\/(levels|loudness))$/.test(path)) return 270_000;
  if (/\/inspect\/(sound-picture|faces|sheet)$/.test(path)) return 180_000;
  return 120_000;
}

/** Only a refused connection is retried: the request never reached a server. */
const refused = (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED";

/**
 * HTTP client for the local Vibe Edit server. It attaches to the server for this library
 * (VIBE_EDIT_URL, then <home>/server.json, then 127.0.0.1:4173) and, when nothing healthy
 * answers, starts `vibe-edit serve --no-open` for the shared library, never the client's
 * working folder. If the server goes away it looks again once before failing.
 */
export class HttpVibeClient implements VibeApi {
  private ready: Promise<Connection> | null = null;
  private target: Connection | null = null;

  constructor(
    private readonly fixedUrl?: string,
    private readonly autoStart = process.env.VIBE_EDIT_NO_AUTOSTART !== "1",
    readonly home = resolveHome(),
  ) {}

  /** The URL in use (or the default before the first call). */
  get baseUrl(): string {
    return this.target?.url ?? this.fixedUrl ?? process.env.VIBE_EDIT_URL ?? `http://127.0.0.1:${process.env.VIBE_EDIT_PORT ?? "4173"}`;
  }

  private async resolve(): Promise<Connection> {
    if (this.fixedUrl) {
      const h = await probeHealth(this.fixedUrl);
      if (h) return { url: this.fixedUrl, source: "env", home: h.workspaceRoot, version: h.version };
      if (!this.autoStart) throw new Error(`Vibe Edit server is not running at ${this.fixedUrl}`);
      const s = await startLiveServer(this.home, { port: Number(new URL(this.fixedUrl).port) || 4173 });
      return { url: s.url, source: s.source, home: s.home, version: s.version };
    }
    const found = await findLiveServer(this.home);
    if (found) return { url: found.url, source: found.source, home: found.home, version: found.version };
    if (!this.autoStart) {
      throw new Error(`No Vibe Edit server is running for ${this.home}. Start Studio with \`vibe-edit\`, or unset VIBE_EDIT_NO_AUTOSTART.`);
    }
    const envUrl = process.env.VIBE_EDIT_URL;
    const port = envUrl ? Number(new URL(envUrl).port) || 4173 : undefined;
    const s = await startLiveServer(this.home, { port });
    return { url: s.url, source: s.source, home: s.home, version: s.version };
  }

  ensureServer(): Promise<Connection> {
    this.ready ??= this.resolve()
      .then((c) => (this.target = c))
      .catch((e) => {
        this.ready = null;
        throw e;
      });
    return this.ready;
  }

  async connection(): Promise<Connection> {
    return { ...(await this.ensureServer()) };
  }

  async request<T = unknown>(method: string, apiPath: string, body?: unknown, retry = true): Promise<T> {
    const { url } = await this.ensureServer();
    const timeout = requestTimeoutMs(apiPath);
    const signal = AbortSignal.timeout(timeout);
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${url}${apiPath}`, {
        method,
        headers: body === undefined ? undefined : {
          "Content-Type": "application/json",
          ...(timeout > 120_000 ? { Prefer: "respond-async" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      text = await res.text();
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === "TimeoutError")) {
        throw new ApiError(504, `${apiPath} timed out after ${timeout / 1000}s. Work may still be running on the server. Check vibe_job list before retrying.`);
      }
      // The server we attached to quit (for example the desktop app closed): find or start another once.
      if (retry && refused(err)) {
        this.ready = null;
        this.target = null;
        return this.request<T>(method, apiPath, body, false);
      }
      throw err;
    }
    let data: T & { error?: string };
    try {
      data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
    } catch {
      throw new ApiError(res.status, `${method} ${apiPath} returned ${res.status} without JSON`);
    }
    if (!res.ok) throw new ApiError(res.status, data.error ?? `${method} ${apiPath} failed with ${res.status}`);
    return data;
  }
}
