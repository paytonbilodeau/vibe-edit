import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { findRepoRoot } from "@vibe-edit/server/live";
import { skillPrompts, TOOL_NAMES } from "../index.js";

const root = findRepoRoot();

test("published counts match the compiled registry and every bundled skill", () => {
  execFileSync(process.execPath, [path.join(root, "scripts/update_counts.mjs"), "--check"]);
  const dir = path.join(root, "skills");
  const files = readdirSync(dir).filter(name => !name.startsWith("."))
    .map(name => path.join(dir, name, "SKILL.md")).filter(file => existsSync(file));
  const prompts = skillPrompts(dir);
  assert.ok(files.length);
  assert.deepEqual(prompts.map(s => s.file).sort(), files.sort());
  assert.equal(new Set(prompts.map(s => s.name)).size, files.length);
});

test("each registered tool has exactly one smoke case", () => {
  const smoke = readFileSync(path.join(root, "scripts/smoke_all_tools.mjs"), "utf8");
  const names = [...smoke.matchAll(/^\s*\["(vibe_\w+)", async/gm)].map(match => match[1]);
  assert.deepEqual(names.sort(), [...TOOL_NAMES].sort());
});
