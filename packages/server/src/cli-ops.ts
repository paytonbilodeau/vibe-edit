import path from "node:path";
import type { CliCommand } from "./cli-ext.js";
import { migrateHome } from "./migrate.js";
import type { DiagnosticsResult } from "./wf-ops.js";

// Type-only import of cli-ext: cli-ext imports this module, so runtime helpers stay local.
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}

const print = (data: unknown) => console.log(JSON.stringify(data, null, 2));

export const OPS_COMMANDS: Record<string, CliCommand> = {
  migrate: {
    usage: "migrate --from <old library or projects folder> [--copy] [--dry-run] [--if-empty]   bring projects into the shared library",
    async run(rest, ctx) {
      const from = flag(rest, "from");
      if (!from) throw new Error("usage: vibe-edit migrate --from <dir> [--copy] [--dry-run] [--if-empty]");
      const report = await migrateHome(path.resolve(from), ctx.paths.home, {
        copy: rest.includes("--copy"),
        dryRun: rest.includes("--dry-run"),
        ifEmpty: rest.includes("--if-empty"),
      });
      if (ctx.asJson) return print(report);
      const verb = report.dryRun ? "Would migrate" : report.mode === "copy" ? "Copied" : "Moved";
      console.log(`From: ${report.from}\nTo:   ${report.to}`);
      if (report.status === "nothing_to_migrate") return console.log("No projects found to migrate.");
      if (report.reason) console.log(report.reason);
      if (report.migrated.length) console.log(`${verb} ${report.migrated.length} project(s): ${report.migrated.join(", ")}`);
      for (const s of report.skipped) console.log(`Skipped ${s.id}: ${s.reason}`);
      for (const f of report.failed) console.log(`Failed ${f.id}: ${f.error}`);
      if (report.referencedFiles) console.log(`${verb} ${report.referencedFiles} imported source file(s) the projects use.`);
      if (report.styles.length) console.log(`${verb} ${report.styles.length} style pack item(s).`);
      if (report.rulesMerged) console.log(`Added ${report.rulesMerged} rule(s) to rules.md.`);
      if (report.failed.length) process.exitCode = 1;
    },
  },
  diagnose: {
    usage: "diagnose [--out report.zip] [--json]   write a problem report zip (no media, no transcripts)",
    async run(rest, ctx) {
      const out = flag(rest, "out");
      const api = await ctx.api();
      const res = await api.request<DiagnosticsResult>("POST", "/api/diagnostics", out ? { outPath: path.resolve(out) } : {});
      if (ctx.asJson) return print(res);
      console.log(`Problem report: ${res.path} (${Math.ceil(res.bytes / 1024)} KB)`);
      console.log(`Contains: ${res.files.join(", ")}. No media, transcripts or project names.`);
      if (res.summary.missingRequired.length) console.log(`Missing required tools: ${res.summary.missingRequired.join(", ")}`);
      if (res.summary.failedJobs) console.log(`Recent failed jobs: ${res.summary.failedJobs} (see errors.txt)`);
    },
  },
};
