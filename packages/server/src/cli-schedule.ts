import { parseArgs } from "node:util";
import type { CliCommand } from "./cli-ext.js";
import { recordWeeklyState, weeklyStatus, weeklyTask } from "./update-schedule.js";

const usage = "weekly [status|verify|unsupported|blocked|pause|disable|enable] [--json]   verify takes session IDs and a JSON array on stdin";
const value = { type: "string" } as const;
const toggle = { type: "boolean" } as const;

// Keep task text out of arguments, files and diagnostics.
async function readTasks(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 16 * 1024) throw new Error("Cannot verify. The normalized task list exceeds 16 KiB.");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Cannot verify. Pipe the host's normalized task list as JSON on stdin."); }
}

export const SCHEDULE_COMMANDS: Record<string, CliCommand> = {
  weekly: {
    usage,
    async run(args, { paths }) {
      const { positionals, values, tokens } = parseArgs({
        args, allowPositionals: true, tokens: true, options: { client: value, model: value, effort: value, json: toggle },
      });
      const [action] = positionals;
      const flags = tokens.filter(t => t.kind === "option" && t.name !== "json").map(t => t.name);
      const { client, model, effort } = values;
      const fallback = action === "unsupported" || action === "blocked";
      if (positionals.length > 1 || new Set(flags).size !== flags.length ||
          (action !== undefined && action !== "verify" && flags.some(f => !fallback || f !== "client"))) {
        throw new Error("Usage: vibe-edit " + usage);
      }
      const print = (data: unknown) => console.log(JSON.stringify(data, null, 2));
      switch (action) {
        case undefined: return print(weeklyTask(paths, { client, model, effort }));
        case "status": return print(weeklyStatus(paths));
        case "verify":
          if (!client || !model || !effort || process.stdin.isTTY) {
            throw new Error("Cannot verify. Provide --client, --model, --effort and pipe the host's task list on stdin.");
          }
          return print(await recordWeeklyState(paths, { action, client, model, effort, tasks: await readTasks() }));
        case "blocked": case "unsupported":
          return print(await recordWeeklyState(paths, { action, client }));
        case "pause": case "disable": case "enable":
          return print(await recordWeeklyState(paths, { action }));
        default: throw new Error("Usage: vibe-edit " + usage);
      }
    },
  },
};
