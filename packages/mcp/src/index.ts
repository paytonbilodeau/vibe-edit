import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HttpVibeClient, type VibeApi } from "./client.js";
import { TOOLS } from "./tools.js";

export { ApiError, HttpVibeClient, type VibeApi } from "./client.js";
export { TOOL_NAMES, TOOLS, type ToolDef } from "./tools.js";

/** Build the MCP server. Every tool returns quickly: long work comes back as a job id. */
export function createMcpServer(api: VibeApi = new HttpVibeClient()): McpServer {
  const server = new McpServer(
    { name: "vibe-edit", version: "1.0.0" },
    {
      instructions:
        "Vibe Edit edits talking-head videos locally. Typical flow: vibe_create_project -> vibe_run_first_cut -> review with " +
        "vibe_get_project (include cutRanges) and vibe_toggle_cut_range / vibe_add_note -> vibe_lock_cut_and_master -> " +
        "vibe_plan_beats -> vibe_render_motion -> vibe_export_deliverable. Long steps return a job id: check it with " +
        "vibe_get_project { jobId } instead of waiting.",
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
