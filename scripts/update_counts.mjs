#!/usr/bin/env node
// Run npm run counts after changing tools or bundled skills.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { skillPrompts, TOOLS } from "../packages/mcp/dist/index.js";
import { advertised } from "../packages/mcp/dist/catalog.js";

const path = name => fileURLToPath(new URL("../" + name, import.meta.url));
const tools = TOOLS.length;
const skills = skillPrompts(path("skills")).length;
const lean = advertised(TOOLS, "lean").length;
const check = process.argv.includes("--check");

function update(name, render) {
  const current = readFileSync(path(name), "utf8");
  const next = render(current);
  if (next === current) return;
  if (check) {
    console.error(`${name} has stale counts. Run npm run counts.`);
    process.exitCode = 1;
  } else {
    writeFileSync(path(name), next);
  }
}

function numbers(text) {
  return text.replace(/\b\d+(?= MCP tools\b|-tool MCP\b| Tools\))/g, String(tools))
    .replace(/\b\d+(?= (?:portable (?:Markdown )?)?skills\b)/g, String(skills));
}

for (const name of ["package.json", "packages/mcp/package.json"]) {
  update(name, text => {
    const { description } = JSON.parse(text);
    const next = numbers(description);
    if (!next.includes(`${tools} MCP tools`) || !next.includes(`${skills} portable skills`)) {
      throw new Error(`Keep the tool and skill counts in the ${name} description.`);
    }
    return text.replace(description, next);
  });
}

update("README.md", text => {
  const block = /<!-- vibe-counts:start -->[\s\S]*?<!-- vibe-counts:end -->/;
  if (!block.test(text)) throw new Error("Restore the count markers in README.md.");
  return numbers(text).replace(block, [
    "<!-- vibe-counts:start -->",
    `Vibe Edit includes ${tools} MCP tools and ${skills} portable skills. The default list shows ${lean} tools, including \`vibe_list_tools\` and \`vibe_call\`. Every tool works by name in MCP and the CLI. Set \`VIBE_EDIT_MCP=full\` to list them all.`,
    "<!-- vibe-counts:end -->",
  ].join("\n"));
});
update("docs/API_CONTRACT.md", numbers);
console.log(`${tools} tools, ${lean} listed by default, ${skills} skills`);
