// A real local server on a throwaway library, so Studio undo runs through the server's own cut
// routes. Build the server first (`npm run build`); `npm test` at the repo root does that.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CutRange, ProjectState, WordTiming } from "@vibe-edit/shared";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import type { CutClient } from "../src/cutHistory.ts";

process.env.VIBE_EDIT_TRANSCRIBER = "none";

export const range = (id: string, srcStart: number, srcEnd: number, kept: boolean, extra: Partial<CutRange> = {}): CutRange => ({
  id, srcStart, srcEnd, recStart: 0, duration: Number((srcEnd - srcStart).toFixed(6)), kept, reason: kept ? "speech" : "silence", ...extra,
});

/** What a failed request looks like to the Studio: the server's message and the HTTP status. */
export class RequestFailed extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function cutServer() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-web-cut-"));
  const paths = resolvePaths({ home: path.join(tmp, "library"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  const ctx = createContext(paths, 0);
  const app = createApp(ctx);
  // A steady tone for the whole recording: no kept piece is silent, so a cut changes only what it names.
  const clip = path.join(tmp, "talk.mp4");
  const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=6", "-f", "lavfi", "-i", "sine=f=220:d=6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
  assert.equal(made.status, 0, made.stderr?.toString());
  const call = async <T>(method: string, url: string, body?: object): Promise<T> => {
    const res = await app.request(url, {
      method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json() as T & { error?: string };
    if (!res.ok) throw new RequestFailed(data.error ?? String(res.status), res.status);
    return data;
  };
  let count = 0;
  return {
    /** A project whose cut is `ranges`, as if a first cut had just been rendered. */
    async project(ranges: CutRange[], words: WordTiming[] = [], fps = 30) {
      const made = await call<{ project: ProjectState }>("POST", "/api/projects", { name: `Cut ${++count}`, sourceVideoPath: clip });
      const id = made.project.id;
      await ctx.store.update(id, p => {
        p.cutRanges = ranges.map(r => ({ ...r }));
        p.words = words;
        p.sourceFps = fps;
        p.sourceDurationSec = ranges.at(-1)!.srcEnd;
      });
      const base = `/api/projects/${id}`;
      const load = async () => (await call<{ project: ProjectState }>("GET", base)).project;
      const requests: string[] = [];
      const client: CutClient<ProjectState> = {
        load,
        send: (route, body) => {
          requests.push(route);
          return call<{ project: ProjectState; unchanged?: boolean }>("POST", `${base}/${route}`, body);
        },
      };
      /** An edit made outside the Studio, such as by an AI client. */
      const elsewhere = (route: string, body: object) => call<{ project: ProjectState }>("POST", `${base}/${route}`, body);
      return { id, client, load, elsewhere, requests };
    },
    close: () => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  };
}

export const shape = (ranges: CutRange[]) => ranges.map(r => `${r.id}[${r.srcStart}-${r.srcEnd}]${r.kept ? "K" : "x"}`).join(" ");
