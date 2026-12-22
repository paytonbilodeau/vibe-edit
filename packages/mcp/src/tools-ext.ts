import { REVIEW_TOOLS } from "./tools-review.js";
import { TIME_TOOLS } from "./tools-time.js";
import { JOB_TOOLS } from "./tools-job.js";
import { OPS_TOOLS } from "./tools-ops.js";
import { PLAN_TOOLS } from "./tools-plan.js";
import type { ToolDef } from "./tools.js";
import { DIALOGUE_TOOLS } from "./tools-dialogue.js";
import { AUDIO_TOOLS } from "./tools-audio.js";
import { SOURCES_TOOLS } from "./tools-sources.js";
import { SETUP_TOOLS } from "./tools-setup.js";
import { PACKAGE_TOOLS } from "./tools-package.js";
import { LEARNING_TOOLS } from "./tools-learning.js";
import { REFERENCE_TOOLS } from "./tools-reference.js";
import { MAKE_TOOLS } from "./tools-make.js";

/** Feature modules append their MCP tools here (one import and one spread per module). */
export const EXTENSION_TOOLS: ToolDef[] = [
  ...REVIEW_TOOLS,
  ...JOB_TOOLS,
  ...TIME_TOOLS,
  ...DIALOGUE_TOOLS,
  ...OPS_TOOLS,
  ...AUDIO_TOOLS,
  ...SOURCES_TOOLS,
  ...PLAN_TOOLS,
  ...SETUP_TOOLS,
  ...MAKE_TOOLS,
  ...PACKAGE_TOOLS,
  ...LEARNING_TOOLS,
  ...REFERENCE_TOOLS,
];
