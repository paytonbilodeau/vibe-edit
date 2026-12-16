import path from "node:path";
import type { JobStatus } from "@vibe-edit/shared";
import type { CliCommand, CliContext } from "./cli-ext.js";
import { flag, outJson, positionals } from "./cli-ext.js";
import { runEngine } from "./engine.js";
import { getSkill, installSkills, listSkills, SKILL_TARGETS } from "./runners.js";
import { CLIENT_IDS, connectClients, listClients, setupPrompt, type ConnectClientResult, type ConnectManyResult } from "./setup-clients.js";
import * as SW from "./wf-setup.js";

/** Setup lane CLI: doctor, installs, starters, AI client connections and skills. */

const MARK: Record<string, string> = {
  ok: "ok", missing: "--", outdated: "old", broken: "!!", inactive: "off", not_applicable: "n/a",
};

function line(cells: Array<[string, number]>): string {
  return cells.map(([text, w]) => (w ? text.padEnd(w) : text)).join(" ").trimEnd();
}

function printDoctor(r: SW.SetupReport, verbose: boolean): void {
  const platform = r.platform as { os?: string; arch?: string; python?: string };
  console.log(`Vibe Edit doctor  ${platform.os ?? ""} ${platform.arch ?? ""}  engine python: ${r.python}`);
  if (r.error) {
    console.log(`\n!! ${r.error}`);
    return;
  }
  const byId = new Map(r.tools.map((t) => [t.id, t]));
  for (const g of r.groups) {
    const rows = g.tools.map((id) => byId.get(id)).filter((t): t is SW.SetupToolRow => Boolean(t));
    const shown = verbose ? rows : rows.filter((t) => t.status !== "not_applicable");
    if (!shown.length) continue;
    console.log(`\n${g.title}`);
    for (const t of shown) {
      const version = t.status === "ok" || t.status === "outdated" || t.status === "inactive" ? (t.version ?? "") : "";
      console.log("  " + line([[MARK[t.status] ?? t.status, 4], [t.name, 30], [version, 16], [t.unlocks, 0]]));
      if (t.status !== "ok" && t.status !== "not_applicable") {
        if (t.detail) console.log(`       ${t.detail}`);
        const cmd = (t.install as { commandLines?: string[] } | null)?.commandLines?.[0];
        const url = (t.install as { downloadUrl?: string } | null)?.downloadUrl;
        console.log(`       fix: vibe-edit setup ${t.id}${cmd ? `   (runs: ${cmd})` : url ? `   (download: ${url})` : ""}`);
      }
      if (verbose && t.path) console.log(`       ${t.path}`);
    }
  }
  const encoders = r.encoders as Array<{ name: string; compiled: string[]; usable: boolean; detail?: string }>;
  if (encoders.length) {
    console.log("\nHardware encoders");
    for (const e of encoders) {
      const state = e.usable ? "ok" : e.compiled.length ? "!!" : "--";
      console.log("  " + line([[state, 4], [e.name, 30], [e.compiled.join(", ") || "not in this FFmpeg build", 0]]));
      if (!e.usable && e.compiled.length && e.detail) console.log(`       ${e.detail}`);
    }
  }
  const detected = r.clients.filter((c) => c.detected);
  console.log("\nAI clients");
  if (!detected.length) console.log("  -- none found. Use the setup prompt: vibe-edit setup-prompt");
  for (const c of detected) {
    const state = c.current ? "ok" : c.configured ? "old" : "--";
    const note = c.current ? c.configPath : c.configured ? "points at another install: vibe-edit connect " + c.id : `connect: vibe-edit connect ${c.id}`;
    console.log("  " + line([[state, 4], [c.name, 30], [note, 0]]));
  }
  const s = r.summary as { ready?: boolean; requiredMissing?: string[]; ok?: number; missing?: number; needsAttention?: string[] };
  const missing = r.recommended.missing;
  const attention = s.needsAttention ?? [];
  console.log(`\n${s.ready ? "Ready to edit." : `Not ready: ${(s.requiredMissing ?? []).join(", ")} missing.`} ${s.ok ?? 0} ok, ${s.missing ?? 0} not installed${attention.length ? `, needs attention: ${attention.join(", ")}` : ""}.`);
  if (missing.length) console.log(`Install the recommended core set: vibe-edit setup recommended   (dry run first, then --confirm)`);
  console.log("Full report: vibe-edit doctor --json");
}

async function waitJob(ctx: CliContext, job: JobStatus): Promise<JobStatus> {
  const api = await ctx.api();
  let seen = 0;
  for (;;) {
    const { job: j } = await api.request<{ job: JobStatus }>("GET", `/api/jobs/${job.id}`);
    if (!ctx.asJson) {
      for (const l of j.logs.slice(seen)) process.stderr.write(`  ${l}\n`);
      seen = j.logs.length;
    }
    if (j.status === "succeeded" || j.status === "failed" || j.status === "cancelled") return j;
    await new Promise((r) => setTimeout(r, 500));
  }
}

function printConnect(res: ConnectManyResult | ConnectClientResult): void {
  const one = (r: ConnectClientResult) => {
    console.log(`${r.ok ? "ok" : "!!"}  ${r.message}`);
    if (r.backupPath) console.log(`    backup: ${r.backupPath}`);
  };
  if ("results" in res) {
    for (const r of Object.values(res.results)) one(r);
    console.log(res.message);
  } else one(res);
}

export const SETUP_COMMANDS: Record<string, CliCommand> = {
  doctor: {
    usage: "doctor [--json] [--all]                      check the editing stack, encoders and AI clients",
    run: async (rest, ctx) => {
      const r = await SW.setupReport(ctx.paths);
      if (ctx.asJson) outJson(r);
      else printDoctor(r, rest.includes("--all"));
      if (r.error || !(r.summary as { ready?: boolean }).ready) process.exitCode = 1;
    },
  },
  setup: {
    usage: "setup <tool|recommended> [--confirm] [--method auto|package_manager|pip|npm|node_tools|download]   dry run unless --confirm",
    run: async (rest, ctx) => {
      const [toolId] = positionals(rest, ["method"]);
      if (!toolId) throw new Error("usage: vibe-edit setup <tool|recommended> [--confirm]. Tool ids: vibe-edit doctor --json");
      const method = flag(rest, "method", "auto")!;
      const args = ["install", toolId, "--method", method, ...(rest.includes("--confirm") && !rest.includes("--dry-run") ? ["--confirm"] : [])];
      const res = await runEngine<SW.InstallResult>(ctx.paths, "setup_tools", args, ctx.logger);
      if (ctx.asJson) {
        outJson(res);
      } else {
        if (res.dryRun && res.commandLines?.length) {
          console.log("Dry run. These commands would run:");
          for (const c of res.commandLines) console.log(`  ${c}`);
          console.log(`Run them with: vibe-edit setup ${toolId} --confirm${method !== "auto" ? ` --method ${method}` : ""}`);
        } else console.log(res.message);
        if (res.downloadUrl) console.log(`Download: ${res.downloadUrl}`);
        if (res.needsUser && res.userCommand) console.log(`Run this yourself:\n  ${res.userCommand.split("\n").join("\n  ")}`);
      }
      if (!res.ok) process.exitCode = 1;
    },
  },
  scaffold: {
    usage: "scaffold <html|threejs|blender|hyperframes|remotion> [--out dir] [--render] [--project id]",
    run: async (rest, ctx) => {
      const [tpl] = positionals(rest, ["out", "project"]);
      if (!tpl || !(SW.STARTER_TEMPLATES as readonly string[]).includes(tpl)) {
        throw new Error(`usage: vibe-edit scaffold <${SW.STARTER_TEMPLATES.join("|")}> [--out dir] [--render]`);
      }
      const out = path.resolve(flag(rest, "out", path.join(process.cwd(), `vibe-${tpl}-starter`))!);
      const res = await SW.scaffoldStarter(ctx.paths, tpl as SW.StarterTemplate, out);
      if (!rest.includes("--render") && !flag(rest, "project")) {
        if (ctx.asJson) outJson(res);
        else {
          console.log(`Scaffolded the ${tpl} starter in ${res.outDir}`);
          for (const w of (res.warnings as string[] | undefined) ?? []) console.log(`Note: ${w}`);
          console.log(`Next: ${res.nextCommand}`);
        }
        return;
      }
      await SETUP_COMMANDS["render-starter"].run([out, ...(flag(rest, "project") ? ["--project", flag(rest, "project")!] : []), ...(ctx.asJson ? ["--json"] : [])], ctx);
    },
  },
  "render-starter": {
    usage: "render-starter <dir> [--project id]          render a starter's 3 second test plate (and import it)",
    run: async (rest, ctx) => {
      const [dir] = positionals(rest, ["project"]);
      if (!dir) throw new Error("usage: vibe-edit render-starter <dir> [--project id]");
      const projectId = flag(rest, "project");
      if (!projectId) {
        const res = await runEngine<Record<string, unknown>>(ctx.paths, "setup_tools", ["render-starter", path.resolve(dir)], ctx.logger);
        if (ctx.asJson) outJson(res);
        else console.log(`${res.ok ? "Plate ready" : "Plate check failed"}: ${res.outputPath} (${res.durationSec}s, ${res.alpha ? "alpha" : "opaque"}). ${res.message}`);
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const api = await ctx.api();
      const { job } = await api.request<{ job: JobStatus }>("POST", "/api/setup/starters/render", { dir: path.resolve(dir), projectId });
      const done = await waitJob(ctx, job);
      if (ctx.asJson) outJson(done);
      else if (done.status === "succeeded") {
        const r = done.result as { outputPath: string; importedPath?: string };
        console.log(`Plate ready: ${r.outputPath}\nImported into project ${projectId}: ${r.importedPath}`);
      } else console.log(`Render failed: ${done.error}`);
      if (done.status !== "succeeded") process.exitCode = 1;
    },
  },
  connect: {
    usage: `connect <${["all", "detected", ...CLIENT_IDS].join("|")}> [--dry-run] [--no-skills]`,
    run: async (rest, ctx) => {
      const [target] = positionals(rest, []);
      if (!target) throw new Error(`usage: vibe-edit connect <all|detected|${CLIENT_IDS.join("|")}> [--dry-run] [--no-skills]`);
      const res = await connectClients(target, ctx.paths, { dryRun: rest.includes("--dry-run"), skills: !rest.includes("--no-skills") });
      if (ctx.asJson) outJson(res);
      else printConnect(res);
      if (!res.ok) process.exitCode = 1;
    },
  },
  clients: {
    usage: "clients [--json]                             AI clients found here and whether vibe-edit is connected",
    run: async (_rest, ctx) => {
      const clients = await listClients(ctx.paths);
      if (ctx.asJson) return outJson({ clients });
      for (const c of clients) {
        const state = c.current ? "ok" : c.configured ? "old" : c.detected ? "--" : "  ";
        console.log("  " + line([[state, 4], [c.id, 16], [c.detected ? "found" : "not found", 10], [c.configPath, 0]]));
      }
    },
  },
  "setup-prompt": {
    usage: "setup-prompt                                 print a setup prompt any AI with a terminal can run",
    run: async (_rest, ctx) => {
      if (ctx.asJson) outJson({ prompt: setupPrompt(ctx.paths) });
      else console.log(setupPrompt(ctx.paths));
    },
  },
  skills: {
    usage: "skills [list|show <name>] [--json]",
    run: async (rest, ctx) => {
      const [sub = "list", name] = positionals(rest, []);
      if (sub === "show") {
        if (!name) throw new Error("usage: vibe-edit skills show <skill-name>");
        const skill = await getSkill(ctx.paths, name);
        if (!skill) throw new Error(`skill ${name} not found`);
        if (ctx.asJson) outJson(skill);
        else console.log(skill.content);
        return;
      }
      const skills = await listSkills(ctx.paths);
      if (ctx.asJson) outJson({ skills });
      else for (const s of skills) console.log(`${s.name.padEnd(28)} ${s.description}`);
    },
  },
  "install-skills": {
    usage: `install-skills <${[...SKILL_TARGETS, "all"].join("|")}>`,
    run: async (rest, ctx) => {
      const [target = "all"] = positionals(rest, []);
      const res = await installSkills(target, ctx.paths);
      if (ctx.asJson) outJson(res);
      else console.log(res.message);
      if (!res.ok) process.exitCode = 1;
    },
  },
};

// Older name kept so existing scripts keep working.
SETUP_COMMANDS["connect-mcp"] = { ...SETUP_COMMANDS.connect, usage: "connect-mcp <client|all> (same as connect)" };
