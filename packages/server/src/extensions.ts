import type { Hono } from "hono";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import type { AppContext } from "./app.js";
import type { JobRunner } from "./jobs.js";
import type * as W from "./workflows.js";
import { registerDialogueRoutes } from "./routes-dialogue.js";
import { register as registerOps } from "./routes-ops.js";
import { registerAudioRoutes } from "./routes-audio.js";

/**
 * Feature modules add HTTP routes without editing app.ts. Each module exports
 * `register(app, deps)` and is listed in ROUTE_MODULES below.
 */
export interface RouteDeps {
  ctx: AppContext;
  wf: W.Ctx;
  project: (id: string) => Promise<ProjectState>;
  body: (c: { req: { json: () => Promise<unknown> } }) => Promise<unknown>;
  startJob: (id: string, kind: JobStatus["kind"], fn: Parameters<JobRunner["start"]>[2]) => JobStatus;
}

export type RouteModule = (app: Hono, deps: RouteDeps) => void;

const ROUTE_MODULES: RouteModule[] = [
  registerDialogueRoutes,
  registerOps,
  registerAudioRoutes,
];

export function registerExtensionRoutes(app: Hono, deps: RouteDeps): void {
  for (const register of ROUTE_MODULES) register(app, deps);
}
