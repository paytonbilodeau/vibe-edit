import path from "node:path";
import type { JobStatus, Mix, PlanEdit } from "@vibe-edit/shared";
// cli-ext.js imports this module for its command table, so load commands through cli-ext.js
// (as cli.ts does). The helpers below are only called at run time, which keeps the cycle safe.
import { flag, outJson, positionals, type CliApi, type CliCommand, type CliContext } from "./cli-ext.js";
import { runEngine } from "./engine.js";

const enc = encodeURIComponent;
// Flags that take a value, per command, so positional arguments parse wherever the flags sit.
const PLAN_FLAGS = ["mix"];
const EDIT_FLAGS = ["mix", "filter", "start", "end", "params", "label", "reason", "status", "note", "pad"];
const RENDER_FLAGS = ["mix", "range", "height"];
const COMPOSE_FLAGS = ["source", "out", "wav", "range", "preview"];
const MIX_FLAGS = ["name", "aspect", "width", "height", "from", "reframe", "platform"];

function num(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
  return n;
}

function params(rest: string[]): Record<string, unknown> | undefined {
  const raw = flag(rest, "params");
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error(`--params must be a JSON object, for example '{"scale":1.2}'`);
  }
}

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

/** Poll a job until it finishes, printing progress lines. */
async function waitJob(api: CliApi, job: JobStatus, ctx: CliContext): Promise<JobStatus> {
  let last = "";
  for (;;) {
    const { job: now } = await api.request<{ job: JobStatus }>("GET", `/api/jobs/${enc(job.id)}`);
    const line = `${now.progressPct}% ${now.stageLabel}`;
    if (line !== last && ctx.logger) ctx.logger(line, { pct: now.progressPct, label: now.stageLabel });
    last = line;
    if (now.status === "succeeded") return now;
    if (now.status === "failed" || now.status === "cancelled") throw new Error(now.error ?? `job ${now.status}`);
    await new Promise((r) => setTimeout(r, 400));
  }
}

function editLine(e: PlanEdit): string {
  const span = e.srcEnd === undefined ? `${e.srcStart.toFixed(2)}s` : `${e.srcStart.toFixed(2)}-${e.srcEnd.toFixed(2)}s`;
  const flagText = e.needsReview && e.status !== "rejected" ? "  [needs review]" : "";
  return `  ${e.id.padEnd(14)} ${e.status.padEnd(9)} ${e.kind.padEnd(10)} ${span.padEnd(14)} ${e.label}${flagText}`;
}

const plan: CliCommand = {
  usage: "plan <projectId> [--mix id] | plan validate|undo|redo <projectId> [--mix id]",
  async run(rest, ctx) {
    const [first, second] = positionals(rest, PLAN_FLAGS);
    const sub = ["validate", "undo", "redo"].includes(first) ? first : null;
    const id = sub ? second : first;
    if (!id) throw new Error(`usage: vibe-edit ${plan.usage}`);
    const api = await ctx.api();
    const mixId = flag(rest, "mix");
    if (sub === "validate") return outJson(await api.request("POST", `/api/projects/${enc(id)}/plan/validate`, compact({ mixId })));
    if (sub) return outJson(await api.request("POST", `/api/projects/${enc(id)}/plan/${sub}`, {}));
    const res = await api.request<{ mix: Mix; mixes: Array<{ id: string; name: string; width: number; height: number; edits: number }>; media: string }>(
      "GET", `/api/projects/${enc(id)}/plan${mixId ? `?mixId=${enc(mixId)}` : ""}`);
    if (ctx.asJson) return outJson(res);
    console.log(`Mix ${res.mix.id} (${res.mix.name}, ${res.mix.width}x${res.mix.height}), renders from the ${res.media}`);
    console.log(`Mixes: ${res.mixes.map((m) => `${m.id} ${m.width}x${m.height} (${m.edits} edits)`).join(", ")}`);
    if (!res.mix.plan.edits.length) console.log("  No edits yet. Add one with: vibe-edit edit add <projectId> <kind> --start <sec>");
    for (const e of res.mix.plan.edits) console.log(editLine(e));
  },
};

const edit: CliCommand = {
  usage: "edit add <projectId> <kind> --start s [--end e] [--params json] [--status kept] | edit keep|reject|reopen <projectId> <editId...> | edit list <projectId> [--filter needs_review] | edit preview <projectId> <editId>",
  async run(rest, ctx) {
    const [action, id, ...more] = positionals(rest, EDIT_FLAGS);
    if (!action || !id) throw new Error(`usage: vibe-edit ${edit.usage}`);
    const api = await ctx.api();
    const mixId = flag(rest, "mix");
    const base = `/api/projects/${enc(id)}/plan`;
    switch (action) {
      case "add": {
        const kind = more[0];
        const srcStart = num(flag(rest, "start"), "start");
        if (!kind || srcStart === undefined) throw new Error("usage: vibe-edit edit add <projectId> <kind> --start <sec> [--end <sec>] [--params json]");
        const body = compact({
          mixId, timeBase: rest.includes("--output-time") ? "output" : undefined,
          edits: [compact({
            kind, srcStart, srcEnd: num(flag(rest, "end"), "end"), params: params(rest) ?? {}, label: flag(rest, "label"),
            reason: flag(rest, "reason"), status: flag(rest, "status"),
          })],
        });
        return outJson(await api.request("POST", `${base}/edits`, body));
      }
      case "keep":
      case "reject":
      case "reopen": {
        if (!more.length) throw new Error(`usage: vibe-edit edit ${action} <projectId> <editId...>`);
        return outJson(await api.request("POST", `${base}/edits/review`, compact({ mixId, editIds: more, decision: action, note: flag(rest, "note") })));
      }
      case "update": {
        const editId = more[0];
        if (!editId) throw new Error("usage: vibe-edit edit update <projectId> <editId> [--start s] [--end e] [--params json] [--label text]");
        return outJson(await api.request("PATCH", `${base}/edits/${enc(editId)}`, compact({
          mixId, srcStart: num(flag(rest, "start"), "start"), srcEnd: num(flag(rest, "end"), "end"), params: params(rest),
          label: flag(rest, "label"), reason: flag(rest, "reason"),
        })));
      }
      case "list": {
        const q = new URLSearchParams(compact({ mixId, filter: flag(rest, "filter") }) as Record<string, string>);
        const res = await api.request<{ mixId: string; filter: string; edits: PlanEdit[] }>("GET", `${base}/edits?${q.toString()}`);
        if (ctx.asJson) return outJson(res);
        console.log(`${res.edits.length} edits (${res.filter}) in mix ${res.mixId}`);
        for (const e of res.edits) console.log(editLine(e));
        return;
      }
      case "preview": {
        const editId = more[0];
        if (!editId) throw new Error("usage: vibe-edit edit preview <projectId> <editId> [--pad 1]");
        const { job } = await api.request<{ job: JobStatus }>("POST", `${base}/edits/${enc(editId)}/preview`,
          compact({ mixId, padSec: num(flag(rest, "pad"), "pad") }));
        return outJson((await waitJob(api, job, ctx)).result);
      }
      default:
        throw new Error(`usage: vibe-edit ${edit.usage}`);
    }
  },
};

const render: CliCommand = {
  usage: "render <projectId> [--mix id] [--preview] [--range a-b] [--height 540] [--include-proposed]",
  async run(rest, ctx) {
    const [id] = positionals(rest, RENDER_FLAGS);
    if (!id) throw new Error(`usage: vibe-edit ${render.usage}`);
    const api = await ctx.api();
    const height = num(flag(rest, "height"), "height");
    const { job } = await api.request<{ job: JobStatus }>("POST", `/api/projects/${enc(id)}/plan/render`, compact({
      mixId: flag(rest, "mix"), mode: rest.includes("--preview") ? "preview" : "final", range: flag(rest, "range"),
      previewHeight: height, includeProposed: rest.includes("--include-proposed") ? true : undefined,
    }));
    outJson((await waitJob(api, job, ctx)).result);
  },
};

const compose: CliCommand = {
  usage: "compose <plan.json> --source <file> --out <file.mp4> [--wav mix.wav] [--range a-b] [--preview 540] [--include-proposed]",
  async run(rest, ctx) {
    const [planFile] = positionals(rest, COMPOSE_FLAGS);
    const out = flag(rest, "out");
    if (!planFile || !out) throw new Error(`usage: vibe-edit ${compose.usage}`);
    const args = ["render", path.resolve(planFile), "--out", path.resolve(out)];
    for (const name of ["source", "wav"]) {
      const v = flag(rest, name);
      if (v) args.push(`--${name}`, path.resolve(v));
    }
    const range = flag(rest, "range");
    if (range) args.push("--range", range);
    const preview = flag(rest, "preview");
    if (preview) args.push("--preview", String(num(preview, "preview")));
    if (rest.includes("--include-proposed")) args.push("--include-proposed");
    outJson(await runEngine(ctx.paths, "compose", args, ctx.logger));
  },
};

const mix: CliCommand = {
  usage: "mix list <projectId> | mix create <projectId> --name Short --aspect 9:16 [--platform shorts] | mix delete <projectId> <mixId>",
  async run(rest, ctx) {
    const [action, id, mixId] = positionals(rest, MIX_FLAGS);
    if (!action || !id) throw new Error(`usage: vibe-edit ${mix.usage}`);
    const api = await ctx.api();
    const base = `/api/projects/${enc(id)}/mixes`;
    if (action === "list") return outJson(await api.request("GET", base));
    if (action === "create") {
      const name = flag(rest, "name");
      const aspect = flag(rest, "aspect");
      if (!name || !aspect) throw new Error("usage: vibe-edit mix create <projectId> --name <name> --aspect 9:16|1:1|4:5|16:9|custom");
      return outJson(await api.request("POST", base, compact({
        name, aspect, width: num(flag(rest, "width"), "width"), height: num(flag(rest, "height"), "height"),
        fromMixId: flag(rest, "from"), reframe: flag(rest, "reframe"), platform: flag(rest, "platform"),
      })));
    }
    if (action === "delete" && mixId) return outJson(await api.request("DELETE", `${base}/${enc(mixId)}`));
    throw new Error(`usage: vibe-edit ${mix.usage}`);
  },
};

export const PLAN_COMMANDS: Record<string, CliCommand> = { plan, edit, render, compose, mix };
