import type { ToolDef } from "./tools.js";
import { SETUP_TOOLS } from "./tools-setup.js";

/** Feature modules append their MCP tools here (one import and one spread per module). */
export const EXTENSION_TOOLS: ToolDef[] = [...SETUP_TOOLS];
