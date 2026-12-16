import { existsSync } from "node:fs";
import path from "node:path";
import { type CliCommand, flag, outJson, positionals } from "./cli-ext.js";
import { runEngine } from "./engine.js";

const enc = encodeURIComponent;
const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));

export const AUDIO_COMMANDS: Record<string, CliCommand> = {
  levels: {
    usage: "levels <projectId | media file>   measure how even the spoken level is, phrase by phrase",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["version"]);
      if (!target) throw new Error("usage: vibe-edit levels <projectId | media file>");
      if (existsSync(target)) return outJson(await runEngine(ctx.paths, "levels", ["measure", path.resolve(target)]));
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/audio/levels`, { versionId: flag(rest, "version") }));
    },
  },
  "even-levels": {
    usage: "even-levels <projectId | media file --out file> [--max-boost 6] [--max-cut 6] [--strength 0.8]   ride each phrase to one level",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["out", "max-boost", "max-cut", "strength", "version"]);
      if (!target) throw new Error("usage: vibe-edit even-levels <projectId | media file --out file>");
      const opts = { maxBoostDb: num(flag(rest, "max-boost")), maxCutDb: num(flag(rest, "max-cut")), strength: num(flag(rest, "strength")) };
      if (existsSync(target)) {
        const out = flag(rest, "out");
        if (!out) throw new Error("--out is required for a media file");
        const args = ["even", path.resolve(target), "--out", path.resolve(out)];
        if (opts.maxBoostDb !== undefined) args.push("--max-boost", String(opts.maxBoostDb));
        if (opts.maxCutDb !== undefined) args.push("--max-cut", String(opts.maxCutDb));
        if (opts.strength !== undefined) args.push("--strength", String(opts.strength));
        return outJson(await runEngine(ctx.paths, "levels", args, ctx.logger));
      }
      const api = await ctx.api();
      const res = await api.request<{ job?: { id?: string } }>("POST", `/api/projects/${enc(target)}/audio/even-levels`, { ...opts, versionId: flag(rest, "version") });
      if (api.waitForJob && res.job?.id) {
        const job = await api.waitForJob(res.job.id);
        outJson({ job: { ...job, logs: job.logs.slice(-10) } });
        if (job.status !== "succeeded") process.exitCode = 1;
        return;
      }
      outJson(res);
    },
  },
};
