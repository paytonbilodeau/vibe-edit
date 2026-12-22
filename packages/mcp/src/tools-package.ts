import { z } from "zod";
import type { ToolDef } from "./tools.js";

const format = z.enum(["youtube", "shorts", "reels", "tiktok"]);
const projectId = z.string().regex(/^[\w-]+$/).max(150).optional();
const topic = z.string().trim().min(1).max(1000);
const titles = z.array(z.string().trim().min(1).max(240)).max(8).optional();
const context = {
  projectId,
  formats: z.array(format).min(1).max(4).optional(),
  audience: z.string().max(1000).optional(),
  proof: z.string().max(8000).optional().describe("Only evidence supplied by the creator or checked in the recording."),
  hook: z.string().max(4000).optional(),
  script: z.string().max(60_000).optional(),
  concepts: z.array(z.string().trim().min(1).max(2000)).max(8).optional(),
  titles,
};
const selector = { briefId: z.uuid().optional(), projectId };
const key = { briefId: z.uuid(), revision: z.number().int().positive().describe("Current brief revision from the last read or save.") };
const target = { ...key, variantId: z.uuid() };
const fraction = z.number().min(0).max(1);

function tool(name: `vibe_package_${string}`, title: string, description: string, inputSchema: z.ZodRawShape, read = false): ToolDef {
  return {
    name, description, inputSchema,
    annotations: { title, readOnlyHint: read, destructiveHint: false, idempotentHint: read, openWorldHint: false },
    handler: (api, args) => api.request("POST", "/api/package/" + name.slice("vibe_package_".length), args),
  };
}

export const PACKAGE_TOOLS: ToolDef[] = [
  tool("vibe_package_create", "Start a packaging brief",
    "Save a topic before filming, optionally with title ideas, proof, a hook, script and image concepts. Defaults to youtube.",
    { topic, ...context }),
  tool("vibe_package_list", "Find packaging briefs",
    "List saved topics, brief IDs, project links, formats and revisions, newest first.", {}, true),
  tool("vibe_package_get", "Resume a packaging brief",
    "Read the brief, image versions and annotations. Supply exactly one of briefId or projectId.", selector, true),
  tool("vibe_package_update", "Update a packaging brief",
    "Change only supplied fields. Lists replace prior lists. Supply projectId to bind an existing Edit project.",
    { ...key, topic: topic.optional(), ...context }),
  tool("vibe_package_image", "Save or revise a thumbnail or cover",
    "Copy and inspect a local PNG, JPEG or WebP. Add one of four variants per format, or supply variantId and summary to revise only that image. Set thumbnailText to the exact visible words, or an empty string for none.",
    {
      ...key, format, filePath: z.string().min(1).max(4096).describe("Absolute local image path."),
      variantId: z.uuid().optional(), summary: z.string().trim().min(1).max(1000).optional(),
      thumbnailText: z.string().max(500).optional(), source: z.enum(["provided", "generated", "frame"]).optional(),
    }),
  tool("vibe_package_annotate", "Mark an image revision",
    "Attach a note to this variant's current image only. Optional point is measured from the top left, x and y from 0 to 1.",
    { ...target, text: z.string().trim().min(1).max(2000), point: z.strictObject({ x: fraction, y: fraction }).optional() }),
  tool("vibe_package_resolve", "Resolve image annotations",
    "Close only verified annotationIds on this variant. Earlier versions and their original marks remain available.",
    { ...target, annotationIds: z.array(z.uuid()).min(1).max(100) }),
  tool("vibe_package_compare", "Compare titles and images",
    "Use briefId or projectId. Compare saved titles or trial titles against current images in one format (default first). Returns wording and pixel checks, flags unsupported figures and withholds incomplete totals.",
    { ...selector, format: format.optional(), titles, variantIds: z.array(z.uuid()).min(1).max(4).optional() }, true),
];
