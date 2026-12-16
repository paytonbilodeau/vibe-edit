import type { ToolDef } from "./tools.js";
import { SOURCES_TOOLS } from "./tools-sources.js";

/** Feature modules append their MCP tools here (one import and one spread per module). */
export const EXTENSION_TOOLS: ToolDef[] = [...SOURCES_TOOLS];
