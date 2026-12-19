import path from "node:path";
import { writeFile } from "node:fs/promises";
import { type CliCommand, flag, outJson, positionals } from "./cli-ext.js";
import { runEngine } from "./engine.js";

export const SPEECH_COMMANDS: Record<string, CliCommand> = {
  transcribe: {
    usage: "transcribe <file> [--language es] [--out words.json]   print timed words without cutting",
    run: async (rest, ctx) => {
      const [file] = positionals(rest, ["language", "out"]);
      if (!file) throw new Error("usage: vibe-edit transcribe <file> [--language es] [--out words.json]");
      const data = await runEngine(ctx.paths, "transcribe", [path.resolve(file), "--language", flag(rest, "language", "auto")!], ctx.logger);
      const out = flag(rest, "out");
      if (out) await writeFile(out, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
      outJson(data);
    },
  },
};
