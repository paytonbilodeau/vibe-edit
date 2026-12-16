import { OPS_TOOLS } from "./tools-ops.js";
import type { ToolDef } from "./tools.js";
import { DIALOGUE_TOOLS } from "./tools-dialogue.js";
import { AUDIO_TOOLS } from "./tools-audio.js";

/** Feature modules append their MCP tools here (one import and one spread per module). */
export const EXTENSION_TOOLS: ToolDef[] = [
  ...DIALOGUE_TOOLS,
  ...OPS_TOOLS,
  ...AUDIO_TOOLS,
];
