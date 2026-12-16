import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HttpVibeClient, type VibeApi } from "./client.js";
import { TOOLS } from "./tools.js";

export { ApiError, HttpVibeClient, type VibeApi } from "./client.js";
export { TOOL_NAMES, TOOLS, type ToolDef } from "./tools.js";

/** Build the MCP server. Fast analysis calls return immediately; renders return a job id. */
export function createMcpServer(api: VibeApi = new HttpVibeClient()): McpServer {
  const server = new McpServer(
    { name: "vibe-edit", version: "2.0.0" },
    {
      instructions:
        "Vibe Edit is a local-first AI video editing studio and engine. Typical flow: vibe_create_project -> vibe_run_first_cut -> " +
        "inspect with vibe_get_project / vibe_get_transcript / vibe_audit_joins / vibe_check_repeats / vibe_contact_sheet -> " +
        "refine with vibe_select_take / vibe_batch_edit_cuts / vibe_toggle_cut_range -> vibe_lock_cut_and_master -> " +
        "enhance with vibe_analyze_color / vibe_apply_grade / vibe_duck_music / vibe_reframe_punch_in / vibe_burn_captions / " +
        "vibe_plan_beats / vibe_render_motion / vibe_render_html_graphic / vibe_render_blender_scene -> vibe_export_deliverable. " +
        "Use vibe_list_skills and vibe_get_skill to load detailed craft playbooks, and vibe_setup_check / vibe_scaffold_starter for the Creative Stack. " +
        "Background render steps return a job id: check status and output with vibe_get_project { projectId, jobId }.",
    },
  );
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.annotations.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations },
      async (args: Record<string, unknown>) => {
        try {
          const result = await tool.handler(api, args ?? {});
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
        }
      },
    );
  }
  return server;
}

export async function startStdioServer(api?: VibeApi): Promise<void> {
  const server = createMcpServer(api);
  await server.connect(new StdioServerTransport());
}
