import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { findRepoRoot } from "@vibe-edit/server/live";
import { LEAN_TOOLS } from "../catalog.js";
import { TOOLS } from "../index.js";

const root = findRepoRoot();
const skillsDir = path.join(root, "skills");
const skills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith(".") && existsSync(path.join(skillsDir, d.name, "SKILL.md")))
  .map((d) => d.name)
  .sort();
const skillText = (name: string) => readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");
const byName = new Map(TOOLS.map((t) => [t.name, t]));

// Every Markdown file a person or an AI reads to learn the tools.
const docs = [
  ...skills.map((s) => path.join("skills", s, "SKILL.md")),
  "skills/README.md",
  "README.md",
  "AGENTS.md",
  ...readdirSync(path.join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => path.join("docs", f)),
];
const docText = (rel: string) => readFileSync(path.join(root, rel), "utf8");

/** Top-level keys of an inline object written as `{ a, b: 1, c: { d } }`. */
function objectKeys(body: string): { keys: string[]; values: Map<string, string> } {
  const keys: string[] = [];
  const values = new Map<string, string>();
  let depth = 0;
  let part = "";
  const flush = () => {
    const m = /^\s*([A-Za-z_][\w]*)\s*(?::\s*([\s\S]*))?$/.exec(part);
    if (m) {
      keys.push(m[1]);
      if (m[2] !== undefined) values.set(m[1], m[2].trim());
    }
    part = "";
  };
  for (const ch of body) {
    if (ch === "{" || ch === "[") depth++;
    if (ch === "}" || ch === "]") depth--;
    if (ch === "," && depth === 0) flush();
    else part += ch;
  }
  flush();
  return { keys, values };
}

test("every tool a skill or doc names is a registered tool", () => {
  const missing: string[] = [];
  for (const rel of docs) {
    for (const [, name] of docText(rel).matchAll(/\b(vibe_[a-z0-9_]+)\b(?!\*)/g)) {
      if (!byName.has(name)) missing.push(`${rel}: ${name}`);
    }
  }
  assert.deepEqual(missing, [], `Skills and docs name tools that do not exist:\n${missing.join("\n")}`);
});

test("arguments written inline in a skill are accepted by the tool", () => {
  const wrong: string[] = [];
  for (const rel of docs) {
    for (const [, name, body] of docText(rel).matchAll(/`(vibe_[a-z0-9_]+) \{([^`]*)\}`/g)) {
      const tool = byName.get(name);
      if (!tool) continue;
      const { keys, values } = objectKeys(body);
      const accepted = new Set(Object.keys(tool.inputSchema));
      for (const key of keys) if (!accepted.has(key)) wrong.push(`${rel}: ${name} has no input ${key}`);
      // vibe_call { name: "vibe_x", arguments: { ... } } is checked against the named tool.
      const inner = /^"(vibe_[a-z0-9_]+)"$/.exec(values.get("name") ?? "");
      const args = /^\{([\s\S]*)\}$/.exec(values.get("arguments") ?? "");
      if (name === "vibe_call" && inner && args) {
        const target = byName.get(inner[1]);
        if (!target) wrong.push(`${rel}: vibe_call names unknown tool ${inner[1]}`);
        else for (const key of objectKeys(args[1]).keys) {
          if (!(key in target.inputSchema)) wrong.push(`${rel}: ${inner[1]} has no input ${key}`);
        }
      }
    }
  }
  assert.deepEqual(wrong, [], wrong.join("\n"));
});

test("a skill that reads a whole transcript says to follow nextOffset", () => {
  const partial: string[] = [];
  for (const name of skills) {
    const text = skillText(name);
    for (const line of text.split("\n")) {
      if (line.startsWith("Core tools:")) continue;
      for (const [, body] of line.matchAll(/`vibe_get_transcript(?: \{([^`]*)\})?`/g)) {
        // A time window or the word format (every word unless limit is set) is one reply.
        if (body && objectKeys(body).keys.some((k) => ["startSec", "endSec", "format", "offset"].includes(k))) continue;
        if (!text.includes("nextOffset")) partial.push(`${name}: reads the transcript without paging`);
      }
    }
  }
  assert.deepEqual([...new Set(partial)], []);
});

test("the main skill names every tool in the default list", () => {
  const main = skillText("vibe-edit");
  const absent = [...LEAN_TOOLS].filter((name) => !main.includes(`\`${name}\``));
  assert.deepEqual(absent, []);
});

test("each skill's name matches its folder and it has a description", () => {
  for (const name of skills) {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillText(name))?.[1] ?? "";
    assert.match(fm, new RegExp(`^name: ${name}$`, "m"), `${name}: frontmatter name`);
    assert.match(fm, /^description: \S.{40,}$/m, `${name}: description`);
  }
});

test("skills/README.md lists every bundled skill and nothing else", () => {
  const readme = readFileSync(path.join(skillsDir, "README.md"), "utf8");
  const listed = [...readme.matchAll(/\[`([\w-]+)`\]\(([\w-]+)\/SKILL\.md\)/g)];
  for (const [, label, folder] of listed) assert.equal(label, folder);
  assert.deepEqual([...new Set(listed.map((m) => m[2]))].sort(), skills);
});

test("the core skills install by name and are listed as core", async () => {
  const mod = await import(pathToFileURL(path.join(root, "packages/server/dist/skills-install.js")).href) as { CORE_SKILLS: readonly string[] };
  const readme = readFileSync(path.join(skillsDir, "README.md"), "utf8");
  const core = /## Core skills([\s\S]*?)\n## /.exec(readme)?.[1] ?? "";
  for (const name of mod.CORE_SKILLS) {
    assert.ok(skills.includes(name), `${name} is bundled`);
    assert.ok(core.includes(`[\`${name}\`]`), `${name} is in the core table`);
  }
  assert.equal([...core.matchAll(/\[`([\w-]+)`\]/g)].length, mod.CORE_SKILLS.length);
});

test("every editing recipe ends at the final review", () => {
  const notRecipes = new Set(["vibe-edit-final-review", "vibe-edit-creative-stack", "vibe-edit-style-lock", "vibe-edit-reverse-style"]);
  for (const name of skills.filter((s) => !notRecipes.has(s))) {
    const text = skillText(name);
    assert.match(text, /^#{2,3} (?:\d+\. )?Before you call it done\n\n[^\n]*`vibe-edit-final-review`/m, `${name} points at the final review`);
  }
});

test("skills and docs state one loudness target", () => {
  const off: string[] = [];
  for (const rel of docs) {
    const text = docText(rel);
    for (const [hit, value] of text.matchAll(/(-\d+(?:\.\d+)?)\s*LUFS/g)) if (Number(value) !== -16) off.push(`${rel}: ${hit}`);
    for (const [hit, value] of text.matchAll(/(-\d+(?:\.\d+)?)\s*dBTP/g)) if (Number(value) !== -1) off.push(`${rel}: ${hit}`);
  }
  assert.deepEqual(off, [], `Use -16 LUFS and -1 dBTP:\n${off.join("\n")}`);
});

test("the Short and final review export the selected mix and check overlapping cards", () => {
  const short = skillText("vibe-edit-short");
  assert.ok(short.indexOf("setup playwright --confirm") >= 0);
  assert.ok(short.indexOf("setup playwright --confirm") < short.indexOf("vibe_render_html_graphic"));
  for (const recipe of [short, skillText("vibe-edit-final-review")]) {
    assert.match(recipe, /vibe_export_deliverable \{[^}]*mixId/);
    assert.match(recipe, /inside every punch-in/);
    assert.match(recipe, /22 to 24 LU/);
    assert.match(recipe, /18 to 22 LU/);
  }
  for (const name of ["vibe-edit", "vibe-edit-short", "vibe-edit-music-duck"]) {
    assert.match(skillText(name), /vibe_list_sfx/);
  }
  for (const tool of ["vibe_mix_create", "vibe_edit_add"]) assert.match(byName.get(tool)!.description, /luUnderVoice/);
});
