import type { CliCommand } from "./cli-ext.js";
import { flag, positionals } from "./cli-ext.js";
import { toolbox, toolboxQuery } from "./toolbox.js";

export const toolboxCommand: CliCommand = {
  usage: "toolbox [--goal motion|cutting|research|3d|speech|agent] [--name id-or-repo] [--page number] [--refresh] [--include-unrelated] [--json]   match reviewed tools to your work and check public GitHub stars. Repeat --goal or --name for more than one. Installs nothing.",
  run: async (args, ctx) => {
    if (positionals(args, ["goal", "name", "page"]).length) throw new Error("Use --goal or --name to choose tools.");
    const values = (key: string) => args.flatMap((arg, i) => arg === key ? [args[i + 1]] : []).join(",") || undefined;
    const result = await toolbox(ctx.paths, toolboxQuery.parse({
      goals: values("--goal"), names: values("--name"), page: flag(args, "page"),
      refresh: String(args.includes("--refresh")), includeUnrelated: String(args.includes("--include-unrelated")),
    }));
    if (ctx.asJson) return console.log(JSON.stringify(result));
    console.log(`Vibe Edit toolbox (${result.source}, ${result.date})${result.truncated ? " · first 300 stars" : ""}`);
    console.log(Object.entries(result.counts).map(([group, n]) => `${n} ${group}`).join(", "));
    console.log(Object.entries(result.categories).map(([category, n]) => `${n} ${category}`).join(", "));
    if (result.missingCore.length) console.log(`Missing core tools: ${result.missingCore.join(", ")}`);
    console.log("Preview setup and get one clear yes for the named extras before installing.");
    for (const group of ["recommended", "installed", "reviewed", "unrelated"] as const) {
      if (!result.groups[group].length) continue;
      console.log(`\n${group.toUpperCase()}`);
      for (const t of result.groups[group]) {
        console.log(`  ${t.id}${t.starred ? " (starred)" : ""} [${t.licenseSpdx ?? "no license"}, ${t.method}]  ${t.oneLine}`);
        if (!("install" in t)) continue;
        console.log(`    ${t.goodFor} ${t.needs} ${t.sizeNote}`);
        console.log(`    ${t.licenseNote} ${t.cautions}`);
        console.log(t.preview ? `    Preview with vibe-edit setup ${t.id}` : `    ${t.install.url}`);
      }
    }
    if (result.groups["new-unreviewed"].length) {
      console.log("\nNEW, NOT REVIEWED YET\n" + result.review);
      for (const item of result.groups["new-unreviewed"]) {
        console.log(`  ${item.stars} stars · untrusted text ${JSON.stringify(item.untrustedText)}`);
      }
    }
    if (args.includes("--name")) {
      if (!Object.values(result.groups).some(rows => rows.length)) console.log("No match. Use --include-unrelated to search outside video work.");
    } else {
      console.log(`\nUse --page 1 to ${result.pages} to browse and --name for setup, size and license details.`);
    }
  },
};
