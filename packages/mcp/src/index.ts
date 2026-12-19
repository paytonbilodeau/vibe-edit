import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "@vibe-edit/server/live";
import { advertised, unknownTool } from "./catalog.js";
import { z } from "zod";
import { HttpVibeClient, type VibeApi } from "./client.js";
import { skillPromptText, skillPrompts } from "./prompts.js";
import { toolContent } from "./media.js";
import { TOOLS } from "./tools.js";

export { ApiError, HttpVibeClient, type Connection, type VibeApi } from "./client.js";
export { skillPrompts, type SkillPrompt } from "./prompts.js";
export { TOOL_NAMES, TOOLS, type ToolDef } from "./tools.js";

export const INSTRUCTIONS = `Vibe Edit is a local video editor. Every tool works on projects in one shared library on this computer, the same one the Studio and desktop app show. Paths are absolute local paths; nothing is uploaded.

Use vibe_list_tools { name } for the inputs of an unlisted tool. Run it with vibe_call { name, arguments }.

Flow for a talking video:
1. vibe_status, then vibe_list_projects. To start, vibe_create_project { name, sourceVideoPath } (absolute path to the recording). vibe_create_sample makes a demo project.
2. vibe_run_first_cut { projectId }: transcribes, removes silences, breaths and false starts, and renders version v1. Repeated takes and fillers are proposals: the cut keeps them until you decide.
3. Review: vibe_review_cut lists joins inside sound, the same word on both sides of a join, tiny kept pieces and endings. vibe_get_project { include: ["takeGroups"] } shows take proposals. Also vibe_get_transcript, vibe_audit_joins, vibe_check_repeats, vibe_contact_sheet, vibe_sound_picture. vibe_open_studio lets the user watch and leave notes; vibe_import_feedback brings in notes from a review page.
4. Fix: vibe_cut_words { phrase } or { startWord, endWord } removes exact words; vibe_cut_span removes a time span; vibe_select_take chooses a take. Then vibe_apply_cut_feedback renders the next version. vibe_reset_cuts discards unrendered edits.
5. Lock and master: vibe_lock_cut_and_master { projectId, micProfile } sets loudness, colour and QA and makes the locked master. Any cut change after the lock ends it: run vibe_lock_cut_and_master again before a final render.
6. On the locked master use vibe_plan_get, vibe_edit_add and vibe_edit_review for captions, zooms, graphics, music and effects. vibe_list_sfx gives local WAV paths. For a Short, create a vertical mix with vibe_mix_create { projectId, name: "Short", aspect: "9:16" }. Pass its mixId to every edit and to vibe_render_plan { projectId, mixId, mode: "preview" }, then render the full mix with mode: "final".
7. For a Short or other mix, check the final render's QA and use vibe_export_deliverable { projectId, format: "mp4", mixId }. Keep mixId for phone and review presets. For the active version use vibe_run_qa and export with source: "active" and no mixId. Other formats include fcpxml, otio, edl, srt, vtt, wav_stem and prores_alpha_plates. vibe_export_notes writes notes back for the review page.

Background jobs: tools that render return { job: { id } } right away. Check with vibe_get_project { projectId, jobId } every 10 to 30 seconds; do not call it in a tight loop. A finished job has status "succeeded" and result.outputPath; a failed one has error and the last log lines.

Where outputs land: the library folder is in vibe_status (home). Each project lives in <home>/projects/<projectId>/. Cut, master and motion renders become versions (vibe_list_versions) stored in versions/objects/. Deliverables, effect renders (grade, reframe, burned captions, transitions, speed, picture in picture, multicam), clips, audio clips, LUTs and Blender renders are written to <home>/projects/<projectId>/exports/. Frames, contact sheets and sound-picture images are review files in work/. The job result or tool reply gives the exact path.

Skills: vibe_list_skills and vibe_get_skill { name } load step-by-step playbooks (vibe-edit-short for vertical Shorts, vibe-edit-feedback for review notes, vibe-edit-final-review before delivery, captions, dialogue pass, color grade and more); clients with prompts can run them directly. Missing tools: vibe_setup_check, then vibe_setup_install. Something broken: vibe_status, then vibe_diagnostics for a report the user can share.`;

/**
 * The version of this Vibe Edit build: the root package.json, which release builds stamp (3.2.1-edge.4 and so on).
 * The Studio server reads the same file, so the MCP server and the app always report one version.
 */
export function buildVersion(root = findRepoRoot()): string {
  try {
    const v = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    if (typeof v === "string" && v) return v;
  } catch {
    /* fall through */
  }
  return "0.0.0";
}

/** Build the MCP server. Fast analysis calls return immediately; renders return a job id. */
export function createMcpServer(api: VibeApi = new HttpVibeClient(), profile = process.env.VIBE_EDIT_MCP): McpServer {
  const server = new McpServer({ name: "vibe-edit", version: buildVersion() }, { instructions: INSTRUCTIONS });
  // Discovery may be small, but a saved workflow can still call every registered name.
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: advertised(TOOLS, profile) }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) throw new Error(unknownTool(params.name, TOOLS.map(t => t.name)));
      const result = await tool.handler(api, params.arguments ?? {});
      return { content: await toolContent(api, params.name, params.arguments ?? {}, result) };
    } catch (err) {
      return { content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  });
  // Each bundled skill is also a prompt, so clients with slash prompts can run it directly.
  for (const skill of skillPrompts()) {
    server.registerPrompt(
      skill.name,
      {
        title: skill.title,
        description: skill.description,
        argsSchema: {
          projectId: z.string().optional().describe("Project id from vibe_list_projects"),
          request: z.string().optional().describe("What you want done, in your own words"),
        },
      },
      (args) => ({
        description: skill.description,
        messages: [{ role: "user" as const, content: { type: "text" as const, text: skillPromptText(skill, args) } }],
      }),
    );
  }
  return server;
}

export async function startStdioServer(api?: VibeApi): Promise<void> {
  const server = createMcpServer(api);
  await server.connect(new StdioServerTransport());
}
