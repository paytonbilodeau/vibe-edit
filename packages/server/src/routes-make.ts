import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { JobStatus } from "@vibe-edit/shared";
import type { RouteDeps, RouteModule } from "./extensions.js";
import { cutLevel, micProfile, requestObject } from "./schemas.js";
import { prepareMake, runMake, type MakeInput } from "./wf-make.js";

export const makeBody = requestObject({
  sourceVideoPath: z.string().min(1).max(4096),
  level: cutLevel.optional(),
  micProfile: z.union([micProfile, z.literal("auto")]).optional(),
  /** Also copy the finished MP4 to this absolute path. */
  out: z.string().min(1).max(4096).optional(),
  name: z.string().min(1).max(120).optional(),
  /** False exports the cut without mastering. */
  master: z.boolean().optional(),
  /** "cut" stops after the first cut. */
  through: z.enum(["cut", "export"]).optional(),
});

/** Find or create the project for a recording and start the road as one job. */
export async function startMake(deps: Pick<RouteDeps, "ctx" | "wf" | "startJob">, input: MakeInput): Promise<{ job: JobStatus; projectId: string; reused: boolean }> {
  const { project, reused, out } = await prepareMake(deps.wf, input);
  const busy = deps.ctx.jobs.list(project.id).find((j) =>
    (j.status === "queued" || j.status === "running") && !["make", "inspect", "analysis"].includes(j.kind));
  if (busy) {
    throw new HTTPException(409, { message: `Project ${project.id} is busy with another job (${busy.kind.replaceAll("_", " ")}). Wait for it to finish, then try again.` });
  }
  const { level, micProfile: mic, master, through } = input;
  const job = deps.startJob(project.id, "make", (j) => runMake(deps.wf, project.id, j, { level, micProfile: mic, master, through, out }, { reused }));
  return { job, projectId: project.id, reused };
}

/** One request from a recording to a finished video. */
export const register: RouteModule = (app, deps) => {
  app.post("/api/make", async (c) => {
    const input = makeBody.parse(await deps.body(c));
    return c.json(await startMake(deps, input), 202);
  });
};
