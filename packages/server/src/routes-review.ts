import type { Hono } from "hono";
import { z } from "zod";
import type { RouteDeps } from "./extensions.js";
import { requestObject } from "./schemas.js";
import * as R from "./wf-review.js";

/** Review a cut before it is rendered: hear it, see its joins and compare versions. */

const hearBody = requestObject({
  startSec: z.number().min(0),
  endSec: z.number().positive(),
});

export function register(app: Hono, deps: RouteDeps): void {
  const { wf, body } = deps;

  app.post("/api/projects/:id/cuts/join-strip", async (c) => {
    const opts = requestObject({
      count: z.number().int().min(1).max(12).optional(),
      order: z.enum(["worst", "time"]).optional(),
      source: z.enum(["rendered", "pending"]).optional(),
    }).parse(await body(c));
    return c.json(await R.joinStrip(wf, c.req.param("id"), opts, c.req.raw.signal));
  });

  app.post("/api/projects/:id/versions/diff", async (c) => {
    const opts = requestObject({ from: z.string().min(1).optional(), to: z.string().min(1).optional() }).parse(await body(c));
    return c.json(await R.versionDiff(wf, c.req.param("id"), opts));
  });

  // Times are seconds of the cut as its ranges stand now, rendered or not.
  app.post("/api/projects/:id/cuts/hear", async (c) => {
    const opts = hearBody.parse(await body(c));
    return c.json(await R.hearPendingCut(wf, c.req.param("id"), opts, c.req.raw.signal));
  });
}
