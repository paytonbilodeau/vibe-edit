import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { commandFlags } from "../cli-flags.js";
import { knownCommands } from "../cli-help.js";
import { resolvePaths } from "../paths.js";
import { bundledSkillNames } from "../skills-install.js";

test("bundled skills use registered tools, CLI commands and flags", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-recipes-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home });
  const catalog = execFileSync(process.execPath, [paths.cliPath, "tools", "--json"], {
    encoding: "utf8", env: { ...process.env, VIBE_EDIT_HOME: home },
  });
  const tools = new Set(JSON.parse(catalog).tools.map((tool: { name: string }) => tool.name));
  const commands = new Set(knownCommands());
  const skills = await bundledSkillNames(paths);
  assert.ok(skills.length);
  const errors: string[] = [];
  for (const skill of skills) {
    const body = readFileSync(path.join(paths.skillsDir, skill, "SKILL.md"), "utf8");
    for (const [name] of body.matchAll(/\bvibe_\w+\b/g)) {
      if (!tools.has(name)) errors.push(`${skill}: unknown tool ${name}`);
    }
    for (const [, cmd, args] of body.matchAll(/\bvibe-edit[ \t]+([\w-]+)([^`\r\n]*)/g)) {
      if (cmd === "--help") continue;
      if (!commands.has(cmd)) errors.push(`${skill}: unknown command ${cmd}`);
      const { values, switches } = commandFlags(cmd);
      for (const [, flag] of args.matchAll(/--([\w-]+)/g)) {
        if (![...values, ...switches, "json", "help"].includes(flag)) errors.push(`${skill}: ${cmd} has no --${flag}`);
      }
    }
    if (skill !== "vibe-edit-final-review") {
      assert.match(body.trim().split(/^## /m).at(-1)!, /`vibe-edit-final-review`/, skill);
    }
  }
  assert.deepEqual(errors, []);
});
