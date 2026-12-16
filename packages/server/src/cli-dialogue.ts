import { existsSync } from "node:fs";
import path from "node:path";
import { type CliCommand, flag, outJson, positionals } from "./cli-ext.js";
import { runEngine } from "./engine.js";

const enc = encodeURIComponent;
const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));

/** A project id talks to the Studio; a media file plus --ranges runs the engine directly. */
function fileMode(target: string, rest: string[]): string | undefined {
  const ranges = flag(rest, "ranges");
  return ranges && existsSync(target) ? path.resolve(ranges) : undefined;
}

export const DIALOGUE_COMMANDS: Record<string, CliCommand> = {
  review: {
    usage: "review <projectId | file --ranges cut_result.json>   pre-export review of joins, endings and pauses",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["ranges"]);
      if (!target) throw new Error("usage: vibe-edit review <projectId | file --ranges cut_result.json>");
      const rf = fileMode(target, rest);
      if (rf) return outJson(await runEngine(ctx.paths, "cut_engine", ["review", path.resolve(target), "--ranges", rf]));
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/cuts/review`, {}));
    },
  },
  "cut-words": {
    usage: "cut-words <projectId> (\"phrase\" [--occurrence N | --near S] | --words A[-B]) [--keep]   cut exact words, even inside one range",
    run: async (rest, ctx) => {
      const [target, ...phraseParts] = positionals(rest, ["occurrence", "near", "words"]);
      const range = flag(rest, "words");
      if (!target || (!phraseParts.length && !range)) {
        throw new Error('usage: vibe-edit cut-words <projectId> ("phrase" [--occurrence N | --near S] | --words A[-B]) [--keep]');
      }
      const [a, b] = (range ?? "").split("-").map((x) => (x === "" ? undefined : Number(x)));
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/cuts/words`, {
        phrase: phraseParts.length ? phraseParts.join(" ") : undefined,
        occurrence: num(flag(rest, "occurrence")), nearSec: num(flag(rest, "near")),
        startWord: a, endWord: b ?? a, keep: rest.includes("--keep") ? true : undefined,
      }));
    },
  },
  "cut-span": {
    usage: "cut-span <projectId> --from S --to E [--keep] [--snap-words]   cut or keep a source span, even inside one range",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["from", "to"]);
      const from = num(flag(rest, "from"));
      const to = num(flag(rest, "to"));
      if (!target || from === undefined || to === undefined) throw new Error("usage: vibe-edit cut-span <projectId> --from S --to E [--keep] [--snap-words]");
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/cuts/span`, {
        srcStart: from, srcEnd: to, kept: rest.includes("--keep"), ...(rest.includes("--snap-words") ? { snap: "words" } : {}),
      }));
    },
  },
  tighten: {
    usage: "tighten <projectId> [--from S] [--to E] [--max-pause S] [--preview]   cut pauses of 0.15 s or more in a source range (or shorten them to --max-pause)",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["from", "to", "max-pause", "ranges"]);
      if (!target) throw new Error("usage: vibe-edit tighten <projectId> [--from S] [--to E] [--max-pause S] [--preview]");
      const rf = fileMode(target, rest);
      if (rf) {
        const args = ["tighten", path.resolve(target), "--ranges", rf];
        if (flag(rest, "from")) args.push("--start", flag(rest, "from")!);
        if (flag(rest, "to")) args.push("--end", flag(rest, "to")!);
        if (flag(rest, "max-pause")) args.push("--max-pause", flag(rest, "max-pause")!);
        return outJson(await runEngine(ctx.paths, "cut_engine", args));
      }
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/cuts/tighten`, {
        startSec: num(flag(rest, "from")), endSec: num(flag(rest, "to")), maxPauseSec: num(flag(rest, "max-pause")),
        apply: !rest.includes("--preview"),
      }));
    },
  },
  fit: {
    usage: "fit <projectId> --seconds N [--keep-first 2] [--keep-last 1] [--apply]   fit the cut to a target length",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["seconds", "keep-first", "keep-last", "ranges"]);
      const seconds = num(flag(rest, "seconds"));
      if (!target || !seconds) throw new Error("usage: vibe-edit fit <projectId> --seconds N [--apply]");
      const rf = fileMode(target, rest) ?? (existsSync(target) && target.endsWith(".json") ? path.resolve(target) : undefined);
      if (rf) {
        const args = ["fit", "--ranges", rf, "--target", String(seconds)];
        if (flag(rest, "keep-first")) args.push("--keep-first", flag(rest, "keep-first")!);
        if (flag(rest, "keep-last")) args.push("--keep-last", flag(rest, "keep-last")!);
        return outJson(await runEngine(ctx.paths, "story", args));
      }
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/story/fit`, {
        targetSec: seconds, keepFirst: num(flag(rest, "keep-first")), keepLast: num(flag(rest, "keep-last")),
        apply: rest.includes("--apply"),
      }));
    },
  },
  hooks: {
    usage: "hooks <projectId | cut_result.json> [--count 5]   cold-open hook candidates",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, ["count"]);
      if (!target) throw new Error("usage: vibe-edit hooks <projectId | cut_result.json> [--count 5]");
      const count = flag(rest, "count") ?? "5";
      if (existsSync(target)) return outJson(await runEngine(ctx.paths, "story", ["hooks", "--ranges", path.resolve(target), "--count", count]));
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/story/hooks`, { count: Number(count) }));
    },
  },
  sponsor: {
    usage: "sponsor <projectId | cut_result.json>   find sponsor reads and segue points",
    run: async (rest, ctx) => {
      const [target] = positionals(rest, []);
      if (!target) throw new Error("usage: vibe-edit sponsor <projectId | cut_result.json>");
      if (existsSync(target)) return outJson(await runEngine(ctx.paths, "story", ["sponsor", "--ranges", path.resolve(target)]));
      outJson(await (await ctx.api()).request("POST", `/api/projects/${enc(target)}/story/sponsor`, {}));
    },
  },
};
