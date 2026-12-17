import { promises as fs } from "node:fs";
import path from "node:path";
import type { JobStatus } from "@vibe-edit/shared";
import { flag, outJson, positionals, type CliApi, type CliCommand, type CliContext } from "./cli-ext.js";
import { assertReadable } from "./folder-access.js";
import { runEngine } from "./engine.js";

const enc = encodeURIComponent;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function num(args: string[], name: string): number | undefined {
  const v = flag(args, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
  return n;
}

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function needProject(args: string[], usage: string): string {
  const id = flag(args, "project");
  if (!id) throw new Error(`usage: vibe-edit ${usage}`);
  return id;
}

/** Follow a background job to the end, printing progress, and return its result. */
async function follow(api: CliApi, start: { job: JobStatus }, ctx: CliContext): Promise<unknown> {
  let last = "";
  for (;;) {
    const { job } = await api.request<{ job: JobStatus }>("GET", `/api/jobs/${enc(start.job.id)}`);
    const line = `${Math.round(job.progressPct)} ${job.stageLabel}`;
    if (ctx.logger && line !== last) ctx.logger("", { pct: Math.round(job.progressPct), label: job.stageLabel });
    last = line;
    if (job.status === "succeeded") return job.result ?? { status: job.status, logs: job.logs.slice(-5) };
    if (job.status === "failed" || job.status === "cancelled") {
      throw new Error(job.error ?? job.logs.at(-1) ?? `job ${job.status}`);
    }
    await sleep(400);
  }
}

async function scratch(ctx: CliContext, label: string): Promise<string> {
  await fs.mkdir(ctx.paths.home, { recursive: true });
  return fs.mkdtemp(path.join(ctx.paths.home, `.${label}-`));
}

export const SOURCES_COMMANDS: Record<string, CliCommand> = {
  // ------------------------------------------------------------------ assets
  assets: {
    usage: "assets --project <id> [--kind video|audio|image|lut|font|doc]",
    run: async (args, ctx) => {
      const id = needProject(args, SOURCES_COMMANDS.assets.usage);
      const kind = flag(args, "kind");
      const api = await ctx.api();
      outJson(await api.request("GET", `/api/projects/${enc(id)}/assets${kind ? `?kind=${enc(kind)}` : ""}`));
    },
  },
  "asset-add": {
    usage: "asset-add <file> --project <id> [--reference] [--name n] [--kind k] [--license l] [--attribution a] [--source-url u]",
    run: async (args, ctx) => {
      const [file] = positionals(args, ["project", "name", "kind", "license", "attribution", "source-url"]);
      const id = needProject(args, SOURCES_COMMANDS["asset-add"].usage);
      if (!file) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["asset-add"].usage}`);
      const api = await ctx.api();
      outJson(await api.request("POST", `/api/projects/${enc(id)}/assets`, compact({
        path: path.resolve(file), mode: args.includes("--reference") ? "reference" : "copy",
        name: flag(args, "name"), kind: flag(args, "kind"), license: flag(args, "license"),
        attribution: flag(args, "attribution"), sourceUrl: flag(args, "source-url"),
      })));
    },
  },
  "asset-remove": {
    usage: "asset-remove <assetId> --project <id> [--delete-file]",
    run: async (args, ctx) => {
      const [assetId] = positionals(args, ["project"]);
      const id = needProject(args, SOURCES_COMMANDS["asset-remove"].usage);
      if (!assetId) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["asset-remove"].usage}`);
      const api = await ctx.api();
      outJson(await api.request("DELETE", `/api/projects/${enc(id)}/assets/${enc(assetId)}${args.includes("--delete-file") ? "?deleteFile=1" : ""}`));
    },
  },

  // ------------------------------------------------------------------ links, folders, the web
  "import-url": {
    usage: "import-url <url> [--project <id> | --out-dir dir] [--name n] [--max-mb 2048]",
    run: async (args, ctx) => {
      const [url] = positionals(args, ["project", "out-dir", "name", "max-mb"]);
      if (!url) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["import-url"].usage}`);
      const maxMb = num(args, "max-mb");
      const outDir = flag(args, "out-dir");
      if (outDir) {
        const engineArgs = ["import-url", url, "--out-dir", path.resolve(outDir)];
        if (maxMb) engineArgs.push("--max-bytes", String(Math.floor(maxMb * 1024 * 1024)));
        if (flag(args, "name")) engineArgs.push("--name", flag(args, "name")!);
        outJson(await runEngine(ctx.paths, "sources", engineArgs, ctx.logger));
        return;
      }
      const api = await ctx.api();
      const body = compact({ url, name: flag(args, "name"), maxMb });
      const project = flag(args, "project");
      const started = await api.request<{ job: JobStatus }>("POST", project ? `/api/projects/${enc(project)}/assets/import-url` : "/api/import-url", body);
      outJson(await follow(api, started, ctx));
    },
  },
  "watch-folder": {
    usage: "watch-folder --project <id> [set <dir> | clear | status | scan] [--reference] [--import-existing]",
    run: async (args, ctx) => {
      const id = needProject(args, SOURCES_COMMANDS["watch-folder"].usage);
      const [action = "status", dir] = positionals(args, ["project"]);
      if (!["set", "clear", "status", "scan"].includes(action)) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["watch-folder"].usage}`);
      const api = await ctx.api();
      outJson(await api.request("POST", `/api/projects/${enc(id)}/watch-folder`, compact({
        action, path: dir ? path.resolve(dir) : undefined, mode: args.includes("--reference") ? "reference" : "copy",
        importExisting: args.includes("--import-existing"),
      })));
    },
  },
  "web-capture": {
    usage: "web-capture <url> (--out file.png | --project <id>) [--width 1920] [--height 1080] [--scale 1] [--full-page] [--selector css] [--wait-ms 500]",
    run: async (args, ctx) => {
      const [url] = positionals(args, ["out", "project", "width", "height", "scale", "selector", "wait-ms", "name"]);
      if (!url) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["web-capture"].usage}`);
      const opts = {
        width: num(args, "width") ?? 1920, height: num(args, "height") ?? 1080, scale: num(args, "scale") ?? 1,
        fullPage: args.includes("--full-page"), selector: flag(args, "selector"), waitMs: num(args, "wait-ms") ?? 500,
      };
      const out = flag(args, "out");
      if (out) {
        const engineArgs = ["capture-web", url, "--out", path.resolve(out), "--width", String(opts.width), "--height", String(opts.height),
          "--scale", String(opts.scale), "--wait-ms", String(opts.waitMs)];
        if (opts.fullPage) engineArgs.push("--full-page");
        if (opts.selector) engineArgs.push("--selector", opts.selector);
        outJson(await runEngine(ctx.paths, "sources", engineArgs, ctx.logger));
        return;
      }
      const id = needProject(args, SOURCES_COMMANDS["web-capture"].usage);
      const api = await ctx.api();
      const started = await api.request<{ job: JobStatus }>("POST", `/api/projects/${enc(id)}/assets/web-capture`, compact({ url, ...opts, name: flag(args, "name") }));
      outJson(await follow(api, started, ctx));
    },
  },
  "find-images": {
    usage: "find-images <query words> [--limit 12] [--type photo|any]",
    run: async (args, ctx) => {
      const query = positionals(args, ["limit", "type"]).join(" ").trim();
      if (!query) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["find-images"].usage}`);
      outJson(await runEngine(ctx.paths, "sources", ["commons-search", query, "--limit", String(num(args, "limit") ?? 12), "--type", flag(args, "type", "photo")!]));
    },
  },
  "image-download": {
    usage: "image-download <File:title | commons url> (--out-dir dir | --project <id>) [--max-width 3840]",
    run: async (args, ctx) => {
      const [title] = positionals(args, ["out-dir", "project", "max-width"]);
      if (!title) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["image-download"].usage}`);
      const maxWidth = num(args, "max-width") ?? 3840;
      const outDir = flag(args, "out-dir");
      if (outDir) {
        outJson(await runEngine(ctx.paths, "sources", ["commons-download", title, "--out-dir", path.resolve(outDir), "--max-width", String(maxWidth)], ctx.logger));
        return;
      }
      const id = needProject(args, SOURCES_COMMANDS["image-download"].usage);
      const api = await ctx.api();
      outJson(await api.request("POST", `/api/projects/${enc(id)}/assets/commons`, { title, maxWidth }));
    },
  },
  "fetch-clip": {
    usage: "fetch-clip <url> --start <sec|mm:ss> --end <sec|mm:ss> (--out-dir dir | --project <id>) [--max-height 1080]",
    run: async (args, ctx) => {
      const [url] = positionals(args, ["start", "end", "out-dir", "project", "max-height", "name"]);
      const start = flag(args, "start");
      const end = flag(args, "end");
      if (!url || start === undefined || end === undefined) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["fetch-clip"].usage}`);
      const maxHeight = num(args, "max-height") ?? 1080;
      const outDir = flag(args, "out-dir");
      if (outDir) {
        outJson(await runEngine(ctx.paths, "sources", ["fetch-clip", url, "--start", start, "--end", end, "--out-dir", path.resolve(outDir), "--max-height", String(maxHeight)], ctx.logger));
        return;
      }
      const toSec = (t: string) => t.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
      const id = needProject(args, SOURCES_COMMANDS["fetch-clip"].usage);
      const api = await ctx.api();
      const started = await api.request<{ job: JobStatus }>("POST", `/api/projects/${enc(id)}/assets/clip`, compact({
        url, startSec: toSec(start), endSec: toSec(end), maxHeight, name: flag(args, "name"),
      }));
      outJson(await follow(api, started, ctx));
    },
  },

  // ------------------------------------------------------------------ narration
  "narration-voices": {
    usage: "narration-voices [--include-cloud]",
    run: async (args, ctx) => {
      const engineArgs = ["voices", "--voices-dir", path.join(ctx.paths.home, "voices")];
      if (args.includes("--include-cloud")) engineArgs.push("--include-cloud");
      outJson(await runEngine(ctx.paths, "narration", engineArgs));
    },
  },
  narrate: {
    usage: "narrate (--text \"...\" | --script file.txt) (--out file.wav | --project <id>) [--voice v] [--rate 175] [--engine auto|say|piper|espeak|sapi|elevenlabs]",
    run: async (args, ctx) => {
      const text = flag(args, "text");
      const script = flag(args, "script");
      if (!text === !script) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS.narrate.usage}`);
      const voice = flag(args, "voice");
      const rate = num(args, "rate");
      const engine = flag(args, "engine", "auto")!;
      const out = flag(args, "out");
      if (out) {
        const engineArgs = ["generate", "--out", path.resolve(out), "--engine", engine, "--voices-dir", path.join(ctx.paths.home, "voices")];
        if (text) engineArgs.push("--text", text);
        if (script) engineArgs.push("--text-file", path.resolve(script));
        if (voice) engineArgs.push("--voice", voice);
        if (rate !== undefined) engineArgs.push("--rate", String(rate));
        outJson(await runEngine(ctx.paths, "narration", engineArgs, ctx.logger));
        return;
      }
      const id = needProject(args, SOURCES_COMMANDS.narrate.usage);
      const api = await ctx.api();
      const started = await api.request<{ job: JobStatus }>("POST", `/api/projects/${enc(id)}/narration`, compact({
        text, scriptPath: script ? path.resolve(script) : undefined, voice, rate, engine, name: flag(args, "name"),
      }));
      outJson(await follow(api, started, ctx));
    },
  },

  // ------------------------------------------------------------------ captions
  "captions-import": {
    usage: "captions-import <file.srt|vtt> --project <id> [--timebase source|output] [--offset sec] [--name n] [--language en]",
    run: async (args, ctx) => {
      const [file] = positionals(args, ["project", "timebase", "offset", "name", "language"]);
      const id = needProject(args, SOURCES_COMMANDS["captions-import"].usage);
      if (!file) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["captions-import"].usage}`);
      const api = await ctx.api();
      outJson(await api.request("POST", `/api/projects/${enc(id)}/captions/import`, compact({
        path: path.resolve(file), timebase: flag(args, "timebase"), offsetSec: num(args, "offset"),
        name: flag(args, "name"), language: flag(args, "language"),
      })));
    },
  },
  "captions-export": {
    usage: "captions-export --project <id> [--format srt|vtt] [--start sec] [--end sec] [--track <trackId>] [--no-rebase]",
    run: async (args, ctx) => {
      const id = needProject(args, SOURCES_COMMANDS["captions-export"].usage);
      const api = await ctx.api();
      outJson(await api.request("POST", `/api/projects/${enc(id)}/captions/export`, compact({
        format: flag(args, "format"), startSec: num(args, "start"), endSec: num(args, "end"),
        trackId: flag(args, "track"), rebase: !args.includes("--no-rebase"),
      })));
    },
  },
  "captions-parse": {
    usage: "captions-parse <file.srt|vtt> [--offset sec]",
    run: async (args, ctx) => {
      const [file] = positionals(args, ["offset"]);
      if (!file) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["captions-parse"].usage}`);
      const engineArgs = ["parse-captions", path.resolve(file)];
      if (flag(args, "offset")) engineArgs.push("--offset", flag(args, "offset")!);
      outJson(await runEngine(ctx.paths, "deliver", engineArgs));
    },
  },

  // ------------------------------------------------------------------ exports
  "premiere-xml": {
    usage: "premiere-xml (--project <id> | <source> --cut cut_result.json --out file.xml) [--name sequence]",
    run: async (args, ctx) => {
      const project = flag(args, "project");
      if (project) {
        const api = await ctx.api();
        const started = await api.request<{ job: JobStatus }>("POST", `/api/projects/${enc(project)}/export/premiere-xml`, compact({ sequenceName: flag(args, "name") }));
        outJson(await follow(api, started, ctx));
        return;
      }
      const [source] = positionals(args, ["cut", "out", "name"]);
      const cut = flag(args, "cut");
      const out = flag(args, "out");
      if (!source || !cut || !out) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["premiere-xml"].usage}`);
      await assertReadable(source);
      outJson(await runEngine(ctx.paths, "deliver", ["premiere-xml", "--cut", path.resolve(cut), "--source", path.resolve(source),
        "--out", path.resolve(out), "--name", flag(args, "name", path.parse(source).name)!]));
    },
  },
  chapters: {
    usage: "chapters (--project <id> | --words words.json [--out-dir dir]) [--min-sec 10] [--min-count 3] [--max-count n]",
    run: async (args, ctx) => {
      const opts = { minSec: num(args, "min-sec") ?? 10, minCount: num(args, "min-count") ?? 3, maxCount: num(args, "max-count") };
      const project = flag(args, "project");
      if (project) {
        const api = await ctx.api();
        outJson(await api.request("POST", `/api/projects/${enc(project)}/export/chapters`, compact(opts)));
        return;
      }
      const words = flag(args, "words");
      if (!words) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS.chapters.usage}`);
      const engineArgs = ["chapters", "--words", path.resolve(words), "--min-sec", String(opts.minSec), "--min-count", String(opts.minCount)];
      if (opts.maxCount) engineArgs.push("--max-count", String(opts.maxCount));
      if (flag(args, "out-dir")) engineArgs.push("--out-dir", path.resolve(flag(args, "out-dir")!));
      outJson(await runEngine(ctx.paths, "deliver", engineArgs));
    },
  },
  "export-estimate": {
    usage: "export-estimate (--project <id> [--version vN] | <file>) [--sample]",
    run: async (args, ctx) => {
      const sample = args.includes("--sample");
      const project = flag(args, "project");
      if (project) {
        const api = await ctx.api();
        outJson(await api.request("POST", `/api/projects/${enc(project)}/export/estimate`, compact({ versionId: flag(args, "version"), sample })));
        return;
      }
      const [file] = positionals(args, []);
      if (!file) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["export-estimate"].usage}`);
      const dir = await scratch(ctx, "estimate");
      try {
        outJson(await runEngine(ctx.paths, "deliver", ["estimate", "--source", path.resolve(file), "--free-dir", dir, ...(sample ? ["--sample"] : [])]));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },

  // ------------------------------------------------------------------ LUTs
  "lut-convert": {
    usage: "lut-convert <in.3dl> [--out out.cube]",
    run: async (args, ctx) => {
      const [file] = positionals(args, ["out"]);
      if (!file) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["lut-convert"].usage}`);
      const parsed = path.parse(path.resolve(file));
      const out = flag(args, "out", path.join(parsed.dir, `${parsed.name}.cube`))!;
      outJson(await runEngine(ctx.paths, "lut_io", ["convert", path.resolve(file), "--out", path.resolve(out), "--title", parsed.name]));
    },
  },
  "lut-import": {
    usage: "lut-import <file.cube|3dl> --project <id> [--name n]",
    run: async (args, ctx) => {
      const [file] = positionals(args, ["project", "name"]);
      const id = needProject(args, SOURCES_COMMANDS["lut-import"].usage);
      if (!file) throw new Error(`usage: vibe-edit ${SOURCES_COMMANDS["lut-import"].usage}`);
      const api = await ctx.api();
      outJson(await api.request("POST", `/api/projects/${enc(id)}/luts/import`, compact({ path: path.resolve(file), name: flag(args, "name") })));
    },
  },
};
