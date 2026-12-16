import { PLAN_TOOLS } from "./tools-plan.js";
import type { ToolDef } from "./tools.js";

/** Feature modules append their MCP tools here (one import and one spread per module). */
export const EXTENSION_TOOLS: ToolDef[] = [...PLAN_TOOLS];
