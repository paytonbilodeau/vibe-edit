import path from "node:path";
import { interruptedJobsNote, recentlyInterrupted, type JobStatus } from "@vibe-edit/shared";
import type { CliCommand, CliContext } from "./cli-ext.js";
import { flag, outJson, positionals } from "./cli-ext.js";
import { runEngine } from "./engine.js";
import { readJobRecords } from "./jobs-store.js";
import { ensureLauncher } from "./launcher.js";
import { probeHealth } from "./live.js";
import { legacyHomeHint } from "./migrate.js";
import { getSkill, listSkills } from "./runners.js";
import { ProjectStore } from "./store.js";
import { startServer } from "./server.js";
import {
  CLIENT_IDS, connectClients, genericEntry, installClientSkills, listClients, repairClients, setupPrompt, setupTarget,
  type ConnectClientResult, type ConnectManyResult, type SkillsInstallResult,
} from "./setup-clients.js";
import { CORE_SKILLS } from "./skills-install.js";
import * as SW from "./wf-setup.js";
import { toolboxCommand } from "./cli-toolbox.js";

/** Setup lane CLI: doctor, the one-command setup, installs, starters, AI client connections and skills. */

const MARK: Record<string, string> = {
  ok: "ok", missing: "--", outdated: "old", broken: "!!", inactive: "off", not_applicable: "n/a",
};

function line(cells: Array<[string, number]>): string {
  return cells.map(([text, w]) => (w ? text.padEnd(w) : text)).join(" ").trimEnd();
}

function nextFix(s: SW.SetupSummary): string {
  return s.nextFix?.command ?? s.nextFix?.url ?? "vibe-edit setup --confirm";
}

function printDoctor(r: SW.SetupReport, verbose: boolean, notes: string[] = []): void {
  const platform = r.platform as { os?: string; arch?: string; python?: string };
  console.log(`Vibe Edit doctor  ${platform.os ?? ""} ${platform.arch ?? ""}  engine python: ${r.python}`);
  if (r.warning) console.log(`\n!! ${r.warning}`);
  if (r.error) {
    console.log(`\n!! ${r.error}\nFix: ${nextFix(r.summary)}`);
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
        console.log(`       Preview: vibe-edit setup ${t.id}${cmd ? `   (runs: ${cmd})` : url ? `   (download: ${url})` : ""}`);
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
  const tc = r.toolchain as { ffmpeg?: string; ffprobe?: string; file?: string } | undefined;
  if (tc?.ffmpeg) console.log(`\nFFmpeg for every job: ${tc.ffmpeg}${verbose && tc.file ? `   (${tc.file})` : ""}`);
  if (r.pinned?.ffmpeg) console.log(`Saved it in ${r.pinned.path ?? "toolchain.json"}, so AI apps and the CLI use the same FFmpeg.`);
  const shown = r.clients.filter((c) => c.detected || c.configured);
  console.log("\nAI clients");
  if (!shown.length) console.log("  -- no client listed. Use the CLI or preview one with vibe-edit setup-mcp --client <id> --dry-run.");
  for (const c of shown) {
    const state = c.current ? "ok" : c.stale ? "!!" : "--";
    const note = c.cliFallback ? `${c.problem} ${c.cliFallback}`
      : c.current ? c.configPath : c.stale ? (c.problem ?? "needs repair") : `connect: vibe-edit setup-mcp --client ${c.id}`;
    console.log("  " + line([[state, 4], [c.name, 30], [note, 0]]));
  }
  if (r.launcher.info) console.log(`  Info: ${r.launcher.info}`);
  if (r.repair && shown.some((c) => c.stale && !c.cliFallback)) console.log(`  Preview repair: ${r.repair}`);
  if (notes.length) console.log("");
  for (const note of notes) console.log(`!! ${note}`);
  const s = r.summary;
  const attention = Array.isArray(s.needsAttention) ? s.needsAttention : [];
  console.log("");
  if (s.ready) console.log(`Editing and speech prerequisites found. Verify a fresh transcript with vibe-edit setup --confirm. ${s.ok ?? 0} ok, ${s.missing ?? 0} not installed${attention.length ? `, needs attention: ${attention.join(", ")}` : ""}.`);
  else if (s.nextFix) {
    console.log(`${s.state === "sound_only" ? "Sound only" : "Not ready"}: ${s.nextFix.message}`);
  } else console.log(`Not ready: ${(s.requiredMissing ?? []).join(", ")} missing.`);
  if (s.recognizer) console.log(`Speech recognizer: ${s.recognizer}`);
  if (s.faceFraming) console.log(`${s.faceFraming.message} ${s.faceFraming.command}`);
  console.log("Full report: vibe-edit doctor --json");
  if (!s.ready) console.log(`Fix: ${nextFix(s)}`);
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
    if (r.note) console.log(`    note: ${r.note}`);
  };
  if ("results" in res) {
    for (const r of Object.values(res.results)) one(r);
    console.log(res.message);
    if (res.ok) printGeneric(res.genericEntry);
  } else one(res);
}

function printGeneric(entry: string): void {
  console.log("\nAny other MCP client: add this entry to its MCP config.");
  console.log(entry.split("\n").map((l) => `  ${l}`).join("\n"));
}

function printSkills(res: SkillsInstallResult): void {
  console.log(`${res.ok ? "ok" : "!!"}  ${res.message}`);
  for (const r of res.results) for (const b of r.backups) console.log(`    previous copy saved: ${b}`);
  for (const n of res.notes) console.log(`    note: ${n}`);
}

/** One progress number on a terminal; a line per step otherwise. */
function progressPrinter(): { progress: (pct: number, label: string) => void; log: (line: string) => void; done: () => void } {
  const tty = Boolean(process.stderr.isTTY);
  let last = "";
  let width = 0;
  return {
    progress: (pct, label) => {
      const text = `  ${String(Math.max(0, Math.min(100, Math.round(pct)))).padStart(3)}%  ${label}`;
      if (tty) {
        process.stderr.write(`\r${text.padEnd(width)}`);
        width = text.length;
      } else if (label !== last) process.stderr.write(`${text}\n`);
      last = label;
    },
    log: (l) => {
      if (/^(RUN YOURSELF|Engine now uses|FFmpeg now|Speech model:)/.test(l)) {
        if (tty && width) process.stderr.write("\n");
        width = 0;
        process.stderr.write(`  ${l}\n`);
      }
    },
    done: () => {
      if (tty && width) process.stderr.write("\n");
      width = 0;
    },
  };
}

/** What `setup <tool>` prints. A dry run lists the commands and every plan note, such as which Python changes. */
export function installLines(res: SW.InstallResult, toolId: string, method: string, rebuild: boolean): string[] {
  const out: string[] = [];
  if (res.dryRun && res.commandLines?.length) {
    out.push("Dry run. These commands would run:", ...res.commandLines.map((c) => `  ${c}`));
    const notes = Array.isArray(res.notes) ? res.notes.filter((n): n is string => typeof n === "string" && !!n) : [];
    out.push(...notes.map((n) => `Note: ${n}`));
  } else out.push(res.message);
  if (res.needsUser && res.userCommand) {
    if (res.userCommand.includes("\n")) out.push(`Run these commands in order:\n  ${res.userCommand.split("\n").join("\n  ")}`);
    out.push(`Fix: ${res.userCommand.split("\n")[0]}`);
  } else if (res.dryRun && res.commandLines?.length) {
    out.push(`Fix: vibe-edit setup ${toolId} --confirm${method !== "auto" ? ` --method ${method}` : ""}${rebuild ? " --rebuild" : ""}`);
  } else if (!res.skipped && (res.manual || !res.ok)) {
    out.push(`Fix: ${res.downloadUrl ?? res.tool?.docsUrl ?? "vibe-edit doctor"}`);
  }
  return out;
}

function setupOptions(rest: string[]): SW.FullSetupOptions {
  return {
    installs: !rest.includes("--skip-installs"),
    basic: rest.includes("--basic"),
    client: setupTarget(flag(rest, "client"), !rest.includes("--skip-clients")),
    skills: !rest.includes("--no-skills"),
    skillSet: rest.includes("--all-skills") ? "all" : "core",
    sample: !rest.includes("--skip-sample"),
    rebuild: rest.includes("--rebuild"),
    method: flag(rest, "method", "auto"),
  };
}

function printPlan(plan: SW.FullSetupPlan): void {
  console.log(`Vibe Edit ${plan.mode} setup`);
  console.log(`  Tools: ${plan.installs.message}`);
  for (const c of plan.installs.commandLines ?? []) console.log(`    ${c}`);
  const notes = Array.isArray(plan.installs.notes) ? plan.installs.notes : [];
  const tools = Array.isArray(plan.installs.tools) ? plan.installs.tools : [];
  for (const n of new Set([...notes, ...tools.flatMap((t) => t.notes ?? [])])) console.log(`    ${n}`);
  if (plan.launcherChange) console.log(`  Write launcher: ${plan.launcher}`);
  if (!plan.clients.length) console.log("  CLI only. No AI config or skill files will change.");
  for (const c of plan.clients) console.log(`  ${c.message}`);
  if (plan.sample) {
    console.log(`  Make a real first cut in the "${SW.SAMPLE_PROJECT_NAME}" sample project.`);
    const model = plan.speechModel;
    if (plan.mode === "basic") console.log("  Use sound only. No speech model download.");
    else if (model && !model.complete) {
      const size = model.approxMb ? ` (about ${model.approxMb} MB)` : "";
      console.log(`  Speech verification may download ${model.repo}${size}. Use --basic to defer it.`);
    } else console.log("  Verify speech with a fresh transcript.");
  }
}

async function runSetup(rest: string[], ctx: CliContext): Promise<void> {
  const opts = setupOptions(rest);
  if (rest.includes("--dry-run") || !(rest.includes("--confirm") || rest.includes("--yes"))) {
    const plan = await SW.fullSetupPlan(ctx.paths, opts);
    if (ctx.asJson) outJson({ dryRun: true, plan });
    else {
      printPlan(plan);
      const flags = rest.filter((v) => !["--dry-run", "--confirm", "--yes", "--json"].includes(v));
      console.log("\nDry run. Nothing changed.");
      if (plan.clients.every((c) => c.ok)) console.log(`Fix: ${["vibe-edit setup --confirm", ...flags].join(" ")}`);
    }
    if (plan.installs.ok === false || plan.clients.some((c) => !c.ok)) process.exitCode = 1;
    return;
  }
  const bar = progressPrinter();
  const res = await SW.runFullSetup(ctx.paths, opts, ctx.asJson ? { progress: () => undefined, log: () => undefined } : bar);
  bar.done();
  if (ctx.asJson) {
    outJson(res);
  } else {
    if (res.installs) console.log(`${res.installs.ok ? "ok" : "!!"}  ${res.installs.message}`);
    if (res.installs?.needsUser && res.installs.userCommand?.includes("\n")) console.log(`Run these in order:\n  ${res.installs.userCommand.split("\n").join("\n  ")}`);
    for (const entry of Object.values(res.connect?.results ?? {})) {
      if (entry.ok) printConnect(entry);
      else if (entry.backupPath) console.log(`    backup: ${entry.backupPath}`);
    }
    if (res.sample) console.log(`${res.sample.ok ? "ok" : "!!"}  ${res.sample.message}`);
    console.log(`\n${res.message}`);
  }
  if (!res.ok) process.exitCode = 1;
}

/** Start the optional local API or print its address when already running. */
async function runServe(rest: string[], ctx: CliContext): Promise<void> {
  const port = Number(flag(rest, "port", process.env.PORT ?? "4173"));
  const host = flag(rest, "host", "127.0.0.1")!;
  let server: Awaited<ReturnType<typeof startServer>>;
  try {
    server = await startServer({ port, host, paths: ctx.paths });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const url = `http://${probeHost.includes(":") ? `[${probeHost}]` : probeHost}:${port}`;
    const health = await probeHealth(url);
    if (!health) {
      throw new Error(`Port ${port} is in use by another program. Start Vibe Edit on a free port: vibe-edit serve --port ${port + 1}`);
    }
    const same = path.resolve(health.workspaceRoot) === path.resolve(ctx.paths.home);
    if (!same) {
      console.log(`A Vibe Edit API for another library (${health.workspaceRoot}) is already running at ${url}.`);
      console.log(`Start this library on another port: vibe-edit serve --port ${port + 1}`);
      return;
    }
    console.log(`Vibe Edit API is already running: ${url}`);
    console.log(`Library:          ${health.workspaceRoot}`);
    return;
  }
  console.log(`Vibe Edit API: ${server.url}`);
  console.log(`Library:          ${ctx.paths.home}`);
  const hint = await legacyHomeHint(ctx.paths.home);
  if (hint) console.log(hint);
  const stop = () => server.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export const SETUP_COMMANDS: Record<string, CliCommand> = {
  toolbox: toolboxCommand,
  serve: {
    usage: "serve [--port 4173] [--host 127.0.0.1] [--no-open]  start the local API or show its address",
    run: runServe,
  },
  doctor: {
    usage: "doctor [--basic] [--json] [--all]            check editing prerequisites without running a sample",
    run: async (rest, ctx) => {
      const basic = rest.includes("--basic");
      const r = await SW.setupReport(ctx.paths, basic ? "cli" : "all");
      const ok = !r.error && (basic ? r.summary.basicReady : r.summary.ready);
      const store = new ProjectStore(ctx.paths);
      await store.list();
      // Jobs a restart cut short, so the person learns of them where they look first.
      const recorded = readJobRecords(ctx.paths.home);
      const note = interruptedJobsNote(recorded);
      const interruptedJobs = note
        ? { note, jobs: recentlyInterrupted(recorded).map(({ id, kind, projectId, startedAt, finishedAt }) => ({ id, kind, projectId, startedAt, finishedAt })) }
        : undefined;
      if (ctx.asJson) outJson({ ...r, ok, mode: basic ? "basic" : "full", projectWarnings: Object.fromEntries(store.damage), ...(interruptedJobs ? { interruptedJobs } : {}) });
      else {
        if (basic && ok) {
          if (rest.includes("--all")) {
            for (const t of r.tools.filter((t) => t.required)) console.log(`${t.name} ${t.version ?? t.status}`);
            if (!r.summary.captionsReady) console.log("Caption filters are unavailable for full edits.");
          }
          console.log("Basic editing prerequisites found. Run vibe-edit setup --basic --confirm to verify a sample cut.");
          if (note) console.log(`!! ${note}`);
        } else printDoctor(r, rest.includes("--all"), note ? [note] : []);
        for (const warning of store.damage.values()) console.log(`!! ${warning}`);
      }
      if (!ok) process.exitCode = 1;
    },
  },
  setup: {
    usage: "setup [--basic] [--client <id|cli|detected|all>] [--confirm] [--skip-sample] [--all-skills]   preview or verify a sample. CLI only by default. --basic skips speech and vision.\n"
      + "  vibe-edit setup <tool|recommended> [--confirm] [--rebuild] [--method auto|package_manager|pip|npm|node_tools|download]   one tool; dry run unless --confirm",
    run: async (args, ctx) => {
      // -y is short for --yes; normalize it before positionals so it never becomes a tool id.
      const rest = args.map((a) => (a === "-y" ? "--yes" : a));
      const [toolId, extra] = positionals(rest, ["method", "client"]);
      if (extra || (toolId && (rest.includes("--basic") || rest.includes("--client")))) {
        throw new Error("Use --basic or --client on setup without a tool id.");
      }
      if (!(SW.INSTALL_METHODS as readonly string[]).includes(flag(rest, "method", "auto")!)) {
        throw new Error(`Use --method with one of ${SW.INSTALL_METHODS.join(", ")}.`);
      }
      const rebuilding = toolId === "python-env" && rest.includes("--rebuild");
      const paths = rebuilding ? SW.enginePaths(ctx.paths, { probe: true }).paths : ctx.paths;
      if ((!rest.includes("--skip-installs") || toolId) && !SW.pythonWorks(paths.python)) {
        const message = "The configured Python could not start.";
        const fix = SW.pythonNextStep(ctx.paths);
        if (ctx.asJson) outJson({ ok: false, message, nextFix: fix });
        else console.log(`${message}\nFix: ${fix}`);
        process.exitCode = 1;
        return;
      }
      if (!toolId) return runSetup(rest, ctx);
      const method = flag(rest, "method", "auto")!;
      const confirm = (rest.includes("--confirm") || rest.includes("--yes")) && !rest.includes("--dry-run");
      const engineArgs = ["install", toolId, "--method", method, ...(confirm ? ["--confirm"] : []), ...(rest.includes("--rebuild") ? ["--rebuild"] : [])];
      const res = await runEngine<SW.InstallResult>(paths, "setup_tools", engineArgs, ctx.logger);
      if (confirm && res.ok) SW.adoptInstalled(ctx.paths, toolId);
      if (ctx.asJson) outJson(res);
      else for (const l of installLines(res, toolId, method, rest.includes("--rebuild"))) console.log(l);
      if (!res.ok) process.exitCode = 1;
    },
  },
  sample: {
    usage: `sample [--basic] [--json]                    make the "${SW.SAMPLE_PROJECT_NAME}" sample project and run a real first cut on it`,
    run: async (rest, ctx) => {
      const bar = progressPrinter();
      const res = await SW.sampleCheck(ctx.paths, ctx.asJson ? undefined : (l, p) => (p ? bar.progress(p.pct, p.label) : bar.log(l)), undefined, { basic: rest.includes("--basic") || undefined });
      bar.done();
      if (ctx.asJson) outJson(res);
      else console.log(`${res.ok ? "ok" : "!!"}  ${res.message}`);
      if (!res.ok) process.exitCode = 1;
    },
  },
  "setup-mcp": {
    usage: `setup-mcp [--client <${CLIENT_IDS.join("|")}|detected|all>] [--repair] [--dry-run] [--no-skills] [--all-skills]
  Select one client to apply changes. Without --client this only previews. Repair keeps disabled and customized entries unchanged.
  Use vibe-edit setup --client cli for CLI-only setup.`,
    run: async (rest, ctx) => {
      const dryRun = rest.includes("--dry-run");
      const target = flag(rest, "client");
      if (rest.includes("--repair")) {
        const res = await repairClients(ctx.paths, { dryRun: !target || dryRun, target });
        if (!target) res.message += " Preview only. Choose --client <id> to apply an eligible repair.";
        if (ctx.asJson) {
          outJson(res);
          if (!res.ok) process.exitCode = 1;
          return;
        }
        for (const [id, problem] of Object.entries(res.found)) {
          if (res.repaired[id]?.ok !== false) console.log(`--  ${id}: ${problem}`);
        }
        for (const r of Object.values(res.repaired)) {
          if (r.ok) console.log(`ok  ${r.message}`);
          if (r.backupPath) console.log(`    backup: ${r.backupPath}`);
        }
        console.log(res.message);
        if (!res.ok) process.exitCode = 1;
        return;
      }
      if (!target) {
        const entry = genericEntry(ctx.paths);
        const message = "No client selected. Use vibe-edit setup-mcp --client <id> for one client or vibe-edit setup --client cli for CLI-only setup.";
        if (ctx.asJson) outJson({ dryRun: true, message, genericEntry: entry });
        else { console.log(message); printGeneric(entry); }
        return;
      }
      const res = await connectClients(target, ctx.paths, { dryRun, skills: !rest.includes("--no-skills"), skillSet: rest.includes("--all-skills") ? "all" : "core" });
      if (!res.ok) process.exitCode = 1;
      if (ctx.asJson) return outJson("results" in res ? res : { ...res, genericEntry: genericEntry(ctx.paths) });
      printConnect(res);
      if (res.ok && !("results" in res)) printGeneric(genericEntry(ctx.paths));
    },
  },
  launcher: {
    usage: "launcher [--dry-run]                         write or refresh the launcher every AI app runs",
    run: async (rest, ctx) => {
      const res = await ensureLauncher(ctx.paths, { dryRun: rest.includes("--dry-run") });
      if (ctx.asJson) return outJson(res);
      console.log(`${res.changed ? (res.dryRun ? "Would write" : "Wrote") : "Up to date:"} ${res.path}`);
      console.log(`It runs ${res.cliPath}`);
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
    usage: `connect <${["all", "detected", ...CLIENT_IDS].join("|")}> [--dry-run] [--no-skills] [--all-skills]
  Keeps disabled and customized entries unchanged. Use vibe-edit setup --client cli for CLI-only setup.`,
    run: async (rest, ctx) => {
      const [target] = positionals(rest, []);
      if (!target) throw new Error(`usage: vibe-edit connect <all|detected|${CLIENT_IDS.join("|")}> [--dry-run] [--no-skills]`);
      const res = await connectClients(target, ctx.paths, {
        dryRun: rest.includes("--dry-run"), skills: !rest.includes("--no-skills"), skillSet: rest.includes("--all-skills") ? "all" : "core",
      });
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
        const state = c.current ? "ok" : c.stale ? "!!" : c.detected ? "--" : "  ";
        console.log("  " + line([[state, 4], [c.id, 16], [c.detected ? "found" : "not found", 10], [c.configPath, 0]]));
        if (c.stale && c.problem) console.log(`       ${c.problem} ${c.cliFallback ?? `Preview: vibe-edit setup-mcp --repair --client ${c.id} --dry-run`}`);
      }
    },
  },
  "setup-prompt": {
    usage: "setup-prompt                                 print the setup prompt for an AI with terminal access",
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
      if (ctx.asJson) outJson({ skills, core: CORE_SKILLS });
      else for (const s of skills) console.log(`${(CORE_SKILLS as readonly string[]).includes(path.basename(path.dirname(s.filePath))) ? "core " : "     "}${s.name.padEnd(28)} ${s.description}`);
    },
  },
  "install-skills": {
    usage: `install-skills [all] --target detected|agents|${CLIENT_IDS.join("|")} [--dry-run]   choose a target. all installs every skill`,
    run: async (rest, ctx) => {
      const pos = positionals(rest, ["target"]);
      // `install-skills all` installs every skill; `install-skills <client>` keeps working as a target.
      const set = pos.includes("all") || rest.includes("--all") ? "all" : "core";
      const target = flag(rest, "target") ?? pos.find((p) => p !== "all" && p !== "core");
      if (!target) throw new Error("Choose --target <id>, --target agents or --target detected to install skills.");
      const res = await installClientSkills(ctx.paths, { target, set, dryRun: rest.includes("--dry-run") });
      if (ctx.asJson) outJson(res);
      else printSkills(res);
      if (!res.ok) process.exitCode = 1;
    },
  },
};

// Older names kept so existing scripts keep working.
SETUP_COMMANDS["connect-mcp"] = { ...SETUP_COMMANDS.connect, usage: "connect-mcp <client|all> (same as connect)" };
SETUP_COMMANDS["repair-mcp"] = {
  usage: "repair-mcp [--client <id>] [--dry-run]       preview unless a client is selected. Keeps disabled and customized entries unchanged.",
  run: (rest, ctx) => SETUP_COMMANDS["setup-mcp"].run([...rest, "--repair"], ctx),
};
