import type { Hono } from "hono";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import type { AppContext } from "./app.js";
import type { JobRunner } from "./jobs.js";
import { cleanStaleWork } from "./workflows.js";
import type * as W from "./workflows.js";
import { registerDialogueRoutes } from "./routes-dialogue.js";
import { register as registerOps } from "./routes-ops.js";
import { registerAudioRoutes } from "./routes-audio.js";
import { register as registerSources } from "./routes-sources.js";
import { startWatchService, stopWatchService } from "./watch-sources.js";
import { register as planRoutes } from "./routes-plan.js";
import { register as registerSetup } from "./routes-setup.js";
import { register as registerReveal } from "./routes-reveal.js";
import { register as registerPackage } from "./routes-package.js";
import { register as registerReference } from "./routes-reference.js";
import { register as registerMake } from "./routes-make.js";
import { register as registerReview } from "./routes-review.js";

/**
 * Feature modules add HTTP routes without editing app.ts. Each module exports
 * `register(app, deps)` and is listed in ROUTE_MODULES below.
 */
export interface RouteDeps {
  ctx: AppContext;
  wf: W.Ctx;
  project: (id: string) => Promise<ProjectState>;
  body: (c: { req: { json: () => Promise<unknown> } }) => Promise<unknown>;
  startJob: (id: string, kind: JobStatus["kind"], fn: Parameters<JobRunner["start"]>[2], previewMix?: string) => JobStatus;
}

export type RouteModule = (app: Hono, deps: RouteDeps) => void;

const ROUTE_MODULES: RouteModule[] = [
  registerDialogueRoutes,
  registerOps,
  registerAudioRoutes,
  registerSources,
  planRoutes,
  registerSetup,
  registerReveal,
  registerPackage,
  registerReference,
  registerMake,
  registerReview,
];

export function registerExtensionRoutes(app: Hono, deps: RouteDeps): void {
  for (const register of ROUTE_MODULES) register(app, deps);
}

/**
 * Background services that run only while `vibe-edit serve` is up (not for one-off CLI calls).
 * Each hook starts its work and returns a stop function.
 */
export type ServerStartHook = (ctx: AppContext) => () => void | Promise<void>;

const SERVER_START_HOOKS: ServerStartHook[] = [
  (ctx) => {
    const cleanup = cleanStaleWork(ctx);
    return () => cleanup;
  },
  (ctx) => {
    void startWatchService({ paths: ctx.paths, store: ctx.store, library: ctx.library })
      .catch((err) => console.error(`watch folders: ${err instanceof Error ? err.message : String(err)}`));
    return () => stopWatchService(ctx.store);
  },
];

export function runServerStartHooks(ctx: AppContext): () => Promise<void> {
  const stops = SERVER_START_HOOKS.map((hook) => hook(ctx));
  return async () => {
    for (const stop of stops) await stop();
  };
}
