import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { advertised } from "./catalog.js";
import { z } from "zod";
import { HttpVibeClient, type VibeApi } from "./client.js";
import { skillPromptText, skillPrompts } from "./prompts.js";
import { TOOLS } from "./tools.js";

export { ApiError, HttpVibeClient, type Connection, type VibeApi } from "./client.js";
export { skillPrompts, type SkillPrompt } from "./prompts.js";
export { TOOL_NAMES, TOOLS, type ToolDef } from "./tools.js";

export const INSTRUCTIONS = `Vibe Edit is a local video editor. Every tool works on projects in one shared library on this computer, the same one the Studio and desktop app show. Paths are absolute local paths; nothing is uploaded.

Use vibe_list_tools { name } for the inputs of an unlisted tool. Run it with vibe_call { name, arguments }.

Flow for a talking video:
1. vibe_status, then vibe_list_projects. To start, vibe_create_project { name, sourceVideoPath } (absolute path to the recording). vibe_create_sample makes a demo project.
2. vibe_run_first_cut { projectId }: transcribes, removes silences, breaths and retakes, keeps the best take, renders version v1.
3. Review: vibe_get_transcript, vibe_get_project { include: ["cutRanges","takeGroups"] }, vibe_audit_joins, vibe_check_repeats, vibe_contact_sheet, vibe_sound_picture. vibe_open_studio lets the user watch and leave notes (vibe_list_notes).
4. Fix: vibe_select_take, vibe_batch_edit_cuts or vibe_toggle_cut_range, then vibe_apply_cut_feedback to render the next version. vibe_reset_cuts discards unrendered edits.
5. Lock and master: vibe_lock_cut_and_master { projectId, micProfile } sets loudness, colour and QA and makes the locked master.
6. Enhance on the locked master: vibe_analyze_color / vibe_apply_grade, vibe_duck_music, vibe_reframe_punch_in, vibe_burn_captions, vibe_extract_clips, vibe_plan_beats then vibe_render_motion.
7. Deliver: vibe_run_qa, then vibe_export_deliverable { format: "mp4" } (or fcpxml, otio, edl, srt, vtt, wav_stem, prores_alpha_plates).

Background jobs: tools that render return { job: { id } } right away. Check with vibe_get_project { projectId, jobId } every 10 to 30 seconds; do not call it in a tight loop. A finished job has status "succeeded" and result.outputPath; a failed one has error and the last log lines.

Where outputs land: the library folder is in vibe_status (home). Each project lives in <home>/projects/<projectId>/. Cut, master and motion renders become versions (vibe_list_versions) stored in versions/objects/. Deliverables, effect renders (grade, reframe, burned captions, transitions, speed, picture in picture, multicam), clips, audio clips, LUTs and Blender renders are written to <home>/projects/<projectId>/exports/. Frames, contact sheets and sound-picture images are review files in work/. The job result or tool reply gives the exact path.

Skills: vibe_list_skills and vibe_get_skill load step-by-step playbooks (dialogue pass, captions, color grade, shorts and more); clients with prompts can run them directly. Missing tools: vibe_setup_check, then vibe_setup_install. Something broken: vibe_status, then vibe_diagnostics for a report the user can share.`;

/** Build the MCP server. Fast analysis calls return immediately; renders return a job id. */
export function createMcpServer(api: VibeApi = new HttpVibeClient(), profile = process.env.VIBE_EDIT_MCP): McpServer {
  const server = new McpServer({ name: "vibe-edit", version: "3.1.0" }, { instructions: INSTRUCTIONS });
  // Discovery may be small, but a saved workflow can still call every registered name.
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: advertised(TOOLS, profile) }));
  server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) throw new Error(`Unknown tool ${params.name}. Use vibe_list_tools to choose a name.`);
      const result = await tool.handler(api, params.arguments ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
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
