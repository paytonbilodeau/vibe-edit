#!/usr/bin/env node
import { startStdioServer } from "./index.js";

startStdioServer().catch((err: Error) => {
  process.stderr.write(`vibe-edit-mcp: ${err.message}\n`);
  process.exit(1);
});
