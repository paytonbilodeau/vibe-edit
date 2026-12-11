import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Minimal surface the tools need; tests pass a stub. */
export interface VibeApi {
  request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T>;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function serverCliPath(): string | null {
  try {
    const pkg = createRequire(import.meta.url).resolve("@vibe-edit/server/package.json");
    const cli = path.join(path.dirname(pkg), "dist", "cli.js");
    if (existsSync(cli)) return cli;
  } catch {
    /* not resolvable: try the monorepo layout */
  }
  const local = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server", "dist", "cli.js");
  return existsSync(local) ? local : null;
}

/**
 * HTTP client for the local Vibe Edit server. On the first call it checks /api/health and,
 * if nothing answers, starts `vibe-edit serve --no-open` in the background and waits for it.
 */
export class HttpVibeClient implements VibeApi {
  private ready: Promise<void> | null = null;

  constructor(
    readonly baseUrl = process.env.VIBE_EDIT_URL ?? `http://127.0.0.1:${process.env.VIBE_EDIT_PORT ?? "4173"}`,
    private readonly autoStart = process.env.VIBE_EDIT_NO_AUTOSTART !== "1",
  ) {}

  private async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  ensureServer(): Promise<void> {
    this.ready ??= (async () => {
      if (await this.healthy()) return;
      if (!this.autoStart) throw new Error(`Vibe Edit server is not running at ${this.baseUrl}`);
      const cli = serverCliPath();
      if (!cli) throw new Error("could not find @vibe-edit/server; run `vibe-edit` once to start the server");
      const port = new URL(this.baseUrl).port || "4173";
      spawn(process.execPath, [cli, "serve", "--no-open", "--port", port], { detached: true, stdio: "ignore" }).unref();
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 250));
        if (await this.healthy()) return;
      }
      throw new Error(`started the Vibe Edit server but ${this.baseUrl} did not answer`);
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  async request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T> {
    await this.ensureServer();
    const res = await fetch(`${this.baseUrl}${apiPath}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
    if (!res.ok) throw new ApiError(res.status, data.error ?? `${method} ${apiPath} failed with ${res.status}`);
    return data;
  }
}
