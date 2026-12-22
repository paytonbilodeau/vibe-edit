import { z } from "zod";
import type { ToolDef } from "./tools.js";

const projectId = z.string().min(1);
const label = z.string().trim().min(1).max(120).nullish();
const base = (id: unknown) => `/api/projects/${encodeURIComponent(String(id))}/preferences`;
const write = (title: string, idempotentHint = true) => ({
  title, readOnlyHint: false, destructiveHint: false, idempotentHint, openWorldHint: false,
});

export const LEARNING_TOOLS: ToolDef[] = [
  {
    name: "vibe_set_preference_context",
    description: "Set stable labels before reading rules or adding notes. Reuse exact client and style IDs. Unambiguous channel names are case insensitive within the same client. Null clears a label. Format defaults to aspect ratio. The active project style takes priority over styleId. Client defaults stay within that client. With explicit creator direction, assignNoteId can bind one unassigned local note to clientId.",
    inputSchema: { projectId, assignNoteId: z.string().min(1).max(200).optional(), clientId: label, channelId: label, format: label, styleId: label },
    annotations: write("Set preference context"),
    handler: (api, { projectId, ...patch }) => api.request("PATCH", base(projectId) + "/context", patch),
  },
  {
    name: "vibe_manage_rule",
    description: "On the creator's request, edit a saved rule, deactivate it or undo the last change. Get ids from vibe_get_project include [\"rules\"] or learningReview.inactiveRules. Only edit takes rule text.",
    inputSchema: { projectId, ruleId: z.string().min(1), action: z.enum(["edit", "deactivate", "undo"]),
      rule: z.string().trim().min(1).max(2000).optional() },
    annotations: write("Manage rule", false),
    handler: (api, { projectId, ruleId, ...change }) => api.request("PATCH",
      base(projectId) + "/rules/" + encodeURIComponent(String(ruleId)), change),
  },
  {
    name: "vibe_approve_review",
    description: "Record the creator's explicit approval of the current version. Review resolved feedback for suggestions without saving any rule. A successful export or QA check cannot grant approval.",
    inputSchema: { projectId, versionId: z.string().min(1) },
    annotations: write("Record creator approval"),
    handler: (api, { projectId, versionId }) => api.request("POST", base(projectId) + "/approve", { versionId }),
  },
];
