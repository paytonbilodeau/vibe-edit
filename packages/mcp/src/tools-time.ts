import type { ProjectState } from "@vibe-edit/shared";
import { z } from "zod";
import type { ToolDef } from "./tools.js";

const rounded = (n: number) => Number(n.toFixed(6));

export const TIME_TOOLS: ToolDef[] = [{
  name: "vibe_map_time",
  description: "Map one source or current cut time, including pending cuts. Removed moments have no cut time. A join maps to the next kept frame. Excludes plan effects. With cutsPending true the cut time is not the rendered version's: use it in vibe_hear with source \"pending\", or render first.",
  inputSchema: {
    projectId: z.string().min(1),
    sourceSec: z.number().nonnegative().optional().describe("Seconds in the original recording. Omit cutSec."),
    cutSec: z.number().nonnegative().optional().describe("Seconds in the current dialogue cut. Omit sourceSec."),
  },
  annotations: { title: "Map source and cut time", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (api, a) => {
    if ((a.sourceSec === undefined) === (a.cutSec === undefined)) throw new Error("Give exactly one of sourceSec or cutSec.");
    const { project: p } = await api.request<{ project: ProjectState }>("GET", `/api/projects/${encodeURIComponent(String(a.projectId))}`);
    const ranges = p.cutRanges.filter(r => r.kept);
    const last = ranges.at(-1);
    if (!last) throw new Error("Run the first cut before mapping times.");
    // Pending cuts move the cut clock away from the rendered version that vibe_hear and frames play.
    const pending = Boolean(p.cutsPending);
    const clock = { cutsPending: pending, ...(pending ? {
      note: "Cuts are pending, so cutSec is a time in the unrendered cut. vibe_hear and frame tools play the rendered version, where this time is another moment. Render with vibe_apply_cut_feedback first, listen now with vibe_hear and source \"pending\", or use sourceSec with versionId \"source\".",
    } : {}) };
    const source = a.sourceSec !== undefined;
    const t = Number(a.sourceSec ?? a.cutSec);
    const end = source ? p.sourceDurationSec : rounded(last.recStart + last.duration);
    if (t > end) throw new Error(`Time is past the end. Use a time between 0 and ${end} seconds.`);
    const start = (r: typeof last) => source ? r.srcStart : r.recStart;
    const stop = (r: typeof last) => source ? r.srcEnd : rounded(r.recStart + r.duration);
    const range = ranges.find(r => t >= start(r) && (t < stop(r) || (r === last && t === end && t === stop(r))));
    if (!range) {
      if (!source) throw new Error("No kept range at that cut time. Check the current cut ranges.");
      const next = ranges.find(r => r.srcStart > t);
      return { kept: false, sourceSec: t, cutSec: null, boundaryCutSec: next?.recStart ?? rounded(last.recStart + last.duration), ...clock };
    }
    const delta = t - start(range);
    return { kept: true, sourceSec: rounded(range.srcStart + delta), cutSec: rounded(range.recStart + delta), rangeId: range.id, ...clock };
  },
}];
