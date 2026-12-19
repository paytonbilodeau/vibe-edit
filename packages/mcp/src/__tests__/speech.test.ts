import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS } from "../tools.js";
import { z } from "zod";

test("project creation and config changes accept language codes", () => {
  for (const name of ["vibe_create_project", "vibe_update_config"]) {
    const schema = z.object(TOOLS.find(t => t.name === name)!.inputSchema).partial();
    assert.equal(schema.parse({ language: "es" }).language, "es");
    assert.equal(schema.safeParse({ language: "invalid" }).success, false);
  }
});
