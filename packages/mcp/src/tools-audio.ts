import { z } from "zod";
import type { ToolDef } from "./tools.js";

const id = z.string().min(1).describe("Project id from vibe_list_projects");
const enc = encodeURIComponent;
const post = (projectId: unknown, route: string) => `/api/projects/${enc(String(projectId))}/${route}`;
const compact = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export const AUDIO_TOOLS: ToolDef[] = [
  {
    name: "vibe_measure_levels",
    description:
      "Measure how even the spoken level is across the cut: phrase count, the spread between quiet and loud phrases (P10 to P90 dB and standard deviation) and the loudest and quietest phrases. Under about 2 dB sounds even; over 4 dB means asides drop out or bursts jump. Run before and after vibe_even_levels.",
    inputSchema: { projectId: id, versionId: z.string().optional() },
    annotations: { title: "Measure phrase levels", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (api, a) => api.request("POST", post(a.projectId, "audio/levels"), compact({ versionId: a.versionId })),
  },
  {
    name: "vibe_even_levels",
    description:
      "Even out the spoken level phrase by phrase, like riding a fader: quiet asides come up and loud bursts come down toward one reference, with each gain change placed in the pause between phrases so nothing pumps. Writes a new file to exports (video stream copied) and reports the spread before and after. Run it on the locked cut before mastering loudness. Background job: check it with vibe_get_project { projectId, jobId }.",
    inputSchema: {
      projectId: id,
      versionId: z.string().optional(),
      maxBoostDb: z.number().min(0).max(12).optional().describe("Largest lift for a quiet phrase, default 6"),
      maxCutDb: z.number().min(0).max(12).optional().describe("Largest cut for a loud phrase, default 6"),
      strength: z.number().min(0.1).max(1).optional().describe("How far each phrase moves toward the reference, default 0.8"),
    },
    annotations: { title: "Even phrase levels", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (api, a) => {
      const res = (await api.request("POST", post(a.projectId, "audio/even-levels"), compact({
        versionId: a.versionId, maxBoostDb: a.maxBoostDb, maxCutDb: a.maxCutDb, strength: a.strength,
      }))) as { job?: { id?: string } };
      return { ...res, next: `Poll vibe_get_project { projectId: "${String(a.projectId)}", jobId: "${res.job?.id ?? ""}" } until it succeeds; the result has outputPath and the before/after spread.` };
    },
  },
];
