import { requestObject } from "./schemas.js";
import { z } from "zod";
import type { RouteModule } from "./extensions.js";
import { collectDiagnostics, recordJobHistory } from "./wf-ops.js";

const diagnosticsBody = requestObject({ outPath: z.string().min(1).max(4096).optional() });

/** Operations: problem reports and a persistent job history for them. */
export const register: RouteModule = (app, deps) => {
  recordJobHistory(deps.ctx);

  app.post("/api/diagnostics", async (c) => {
    const { outPath } = diagnosticsBody.parse(await deps.body(c));
    return c.json(await collectDiagnostics(deps.ctx, { outPath }), 201);
  });
};
