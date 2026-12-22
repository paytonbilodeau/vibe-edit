import { pathToFileURL } from "node:url";
import { mcpSession, requestLive, resolveHome, serverCliPath, SessionChanged, sessionOrigin, type Connection } from "@vibe-edit/server/live";

export type { Connection } from "@vibe-edit/server/live";

/** Minimal surface the tools need; tests pass a stub. */
export interface VibeApi {
  request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T>;
  /** Where requests go. Optional for stubs. */
  connection?(opts?: { live?: boolean }): Promise<Connection>;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// Long calls that do their work inside the request. The server answers them directly and starts no job.
const INLINE_SCANS = /\/(qa|audit-joins|check-repeats|cuts\/review|inspect\/(screen-activity|lip-sync)|audio\/(levels|loudness))$/;
const INLINE_PICTURES = /\/inspect\/(sound-picture|faces|sheet)$/;
const LONG_CUT_EDITS = /\/cuts\/(remove|tighten)$/;
/** Cut edits answered in the request: they save pending cuts, never a job. */
const INLINE_CUT_EDITS = /\/(cuts\/(remove|tighten|words|span|batch)|story\/fit)$/;

/** Inline media scans can take several minutes. Older servers ignore the async preference. */
export function requestTimeoutMs(path: string) {
  if (INLINE_SCANS.test(path) || LONG_CUT_EDITS.test(path)) return 270_000;
  if (INLINE_PICTURES.test(path)) return 180_000;
  return 120_000;
}

/**
 * What to do after a timeout, chosen from what the route does. A call answered inside the request
 * is not in the job list, so sending the agent there finds nothing and invites a second run.
 */
export function timeoutAdvice(path: string): string {
  if (INLINE_CUT_EDITS.test(path)) {
    return "This call is not a job, so vibe_job does not list it, and it may still finish and save its cuts. Wait a minute, then check cutsPending in vibe_get_project before retrying.";
  }
  if (INLINE_SCANS.test(path) || INLINE_PICTURES.test(path)) {
    return "This call is not a job, so vibe_job does not list it, and it may still be running on the server. Wait a minute before retrying, so two runs do not overlap.";
  }
  return "Work may still be running on the server. Check vibe_job list before retrying.";
}

/** A refused connection never reached a server. */
const refused = (err: unknown) => (err as { cause?: { code?: string } })?.cause?.code === "ECONNREFUSED";

/**
 * Share the current library's job queue. When needed, start a server bound to this
 * client's lifetime. An isolated test or an idle old install uses no listener.
 */
export class HttpVibeClient implements VibeApi {
  private ready: Promise<Connection> | null = null;
  private target: Connection | null = null;
  private local?: VibeApi;

  constructor(
    private readonly fixedUrl?: string,
    private readonly autoStart = process.env.VIBE_EDIT_NO_AUTOSTART !== "1",
    readonly home = resolveHome(),
  ) {}

  /** Only report an address after validating it. */
  get baseUrl(): string {
    return this.target?.url ?? "";
  }

  private async resolve(): Promise<Connection> {
    const env = this.fixedUrl ? { ...process.env, VIBE_EDIT_URL: this.fixedUrl } : process.env;
    const found = await mcpSession(this.home, env, this.autoStart);
    if (!found || (found === "in-process" && !this.autoStart)) {
      throw new Error(`No Vibe Edit server is running for ${this.home} with this version and install. Start vibe-edit serve or unset VIBE_EDIT_NO_AUTOSTART.`);
    }
    if (found !== "in-process") return found;
    // Load the canonical server next to the CLI. The packaged node_modules copy
    // has a different depth relative to the release's package.json.
    const entry = new URL("./index.js", pathToFileURL(serverCliPath()));
    const { createCliApi, resolvePaths } = await import(entry.href) as typeof import("@vibe-edit/server");
    const api = await createCliApi(resolvePaths({ home: this.home }), env);
    this.local = api;
    return api.connection();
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
    const previous = this.target;
    if (previous?.url && !(await sessionOrigin(previous.url, this.home)) && previous === this.target) {
      this.ready = this.target = null;
    }
    return { ...(await this.ensureServer()) };
  }

  async request<T = unknown>(method: string, apiPath: string, body?: unknown, retry = true): Promise<T> {
    const connection = await this.ensureServer();
    const { url } = connection;
    if (!url) return this.local!.request<T>(method, apiPath, body);
    const timeout = requestTimeoutMs(apiPath);
    const signal = AbortSignal.timeout(timeout);
    let res: Response;
    let text: string;
    try {
      res = await requestLive(url, this.home, apiPath, {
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
        throw new ApiError(504, `${apiPath} timed out after ${timeout / 1000}s. ${timeoutAdvice(apiPath)}`);
      }
      // Retry only when the action could not have reached a server.
      if (retry && (err instanceof SessionChanged || refused(err))) {
        if (this.target === connection) this.ready = this.target = null;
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
