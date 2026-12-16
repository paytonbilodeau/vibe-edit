import { OPS_TOOLS } from "./tools-ops.js";
import type { ToolDef } from "./tools.js";

/** Feature modules append their MCP tools here (one import and one spread per module). */
export const EXTENSION_TOOLS: ToolDef[] = [...OPS_TOOLS];
