import { EXTENSION_COMMANDS } from "./cli-ext.js";
import { commandFlags } from "./cli-flags.js";

/** Usage text for the commands cli.ts handles itself. Feature modules describe theirs in EXTENSION_COMMANDS. */
export const BUILTIN_USAGE = `
Usage
  vibe-edit setup --basic --confirm                                  verify a sample edit with no speech download
  vibe-edit make <recording>                                         cut and master a recording for review
  vibe-edit serve [--port 4173] [--host 127.0.0.1]                   optional local API
  vibe-edit mcp                                                      MCP server on stdio (for any AI app that speaks MCP)
  vibe-edit export <projectId> [--preset review|phone] [--source active|plan]
                                                                     save MP4, mono review copy or phone copy under 30 MB
  vibe-edit tools [--json]                                           list every MCP tool callable via CLI
  vibe-edit tool <name> ['{"projectId":"..."}']                      call any MCP tool directly from the CLI

Setup, Creative Stack & AI Wiring
  Start with \`vibe-edit doctor\`. Setup commands (doctor, setup, sample, scaffold, render-starter, connect,
  clients, setup-prompt, skills, install-skills) are listed under More commands. Installs are dry runs
  unless you add --confirm. Add --help to any command for its options.

Direct Engine Commands (all support --json)
  vibe-edit cut <file> [--language es] [--level tight|balanced|conservative] [--out dir] [--no-auto-retakes] [--remove-fillers] [--keep-repeats] [--fade-ms 5]
  vibe-edit audit <file> --ranges <cut_result.json>
  vibe-edit check-repeats --ranges <cut_result.json>
  vibe-edit master <file> [--mic no_mic|wireless|dynamic|shotgun|podcast|broadcast|off] [--target -16] [--declick] [--dereverb] [--out file]
  vibe-edit grade <file> [--level off|light|normal|heavy|custom] [--preset <name>] [--look '<json>'] [--from-log <curve>] [--lut file.cube] [--out file]
  vibe-edit color-analyze <file> [--at sec] [--area l,t,r,b] [--no-scopes] [--no-skin]
  vibe-edit color-match <file> --ref <refFile> [--at sec] [--ref-at sec] [--out-lut file.cube]
  vibe-edit create-lut --out <file.cube> [--name "..."] [--preset <name>] [--look '<json>'] [--from-log <curve>]
  vibe-edit sync <refFile> <secondaryFile>
  vibe-edit duck <speechFile> <musicFile> --out <file> [--depth -18] [--music-gain -14] [--words file.json]
  vibe-edit beats <audioFile> [--min-bpm 70] [--max-bpm 175]
  vibe-edit loudness <file>
  vibe-edit contact-sheet <file> --out <sheet.jpg> [--mode uniform|scene|activity] [--count 9] [--columns 3]
  vibe-edit frame <file> --at <sec> --out <frame.jpg> [--crop l,t,r,b]
  vibe-edit punch-in <file> --out <file> [--aspect 9:16] [--zoom 1.05|1.12] [--start s] [--end s]
  vibe-edit pip <main> <overlay> --out <file> [--layout corner_br|split_lr|...] [--scale 0.28]
  vibe-edit transition <clipA> <clipB> --out <file> [--kind dissolve|dip|slide|push|wipe|whip|blur|zoom] [--duration 0.45]
  vibe-edit speed-ramp <file> --start <sec> --end <sec> [--speed 4] --out <file>
  vibe-edit split-edit <clipA> <clipB> --mode <j_cut|l_cut> [--offset 0.6] --out <file>
  vibe-edit multicam <cam1> <cam2> [cam3...] --out <file> [--switch-min 3]
  vibe-edit captions <file> --srt <subs.srt> --out <file> [--style clean|bold_pop|minimal|highlight]
  vibe-edit clips <file> --out-dir <dir> [--count 3] [--aspect 9:16] [--cut cut_result.json] [--burn-subs]
  vibe-edit render-html <graphic.html> --out <out.mov> [--width 1920] [--height 1080] [--fps 30] [--duration 3] [--opaque]
  vibe-edit render-blender [--blend file.blend] [--script scene.py] --out <out.mov> [--start-frame 1] [--end-frame 90] [--fps 30] [--alpha]
  vibe-edit qa <file> [--mic shotgun]
  vibe-edit --version
`;

/** Commands cli.ts handles itself (each has a line in BUILTIN_USAGE). */
export const BUILTIN_COMMANDS = [
  "mcp", "export", "tools", "tool", "cut", "audit", "check-repeats", "master", "grade", "color-analyze", "color-match",
  "create-lut", "sync", "duck", "beats", "loudness", "contact-sheet", "frame", "punch-in", "pip", "transition",
  "speed-ramp", "split-edit", "multicam", "captions", "clips", "render-html", "render-blender", "qa",
] as const;

/** Every command name the CLI accepts. */
export function knownCommands(): string[] {
  return [...new Set([...BUILTIN_COMMANDS, ...Object.keys(EXTENSION_COMMANDS), "help"])].sort();
}

/** The usage lines for one built-in command, with any continuation lines under it. */
function builtinUsage(cmd: string): string[] {
  const lines = BUILTIN_USAGE.split("\n");
  const out: string[] = [];
  const head = new RegExp(`^\\s*vibe-edit ${cmd.replace(/[-]/g, "\\-")}(\\s|$)`);
  for (let i = 0; i < lines.length; i++) {
    if (!head.test(lines[i])) continue;
    out.push(lines[i].trim());
    // A wrapped usage continues on deeper-indented lines that do not start a new command.
    for (let j = i + 1; j < lines.length && /^\s{6,}\S/.test(lines[j]) && !/^\s*vibe-edit /.test(lines[j]); j++) out.push(`  ${lines[j].trim()}`);
  }
  return out;
}

/** Help for one command: its usage and every option it accepts. Null for an unknown command. */
export function commandHelp(cmd: string): string | null {
  const ext = Object.hasOwn(EXTENSION_COMMANDS, cmd) ? EXTENSION_COMMANDS[cmd] : undefined;
  let usage: string[];
  if (ext) usage = ext.usage.split("\n").map((l, i) => (i === 0 ? `vibe-edit ${l.trim()}` : l.trim()));
  else if ((BUILTIN_COMMANDS as readonly string[]).includes(cmd)) usage = builtinUsage(cmd);
  else if (cmd === "help") usage = ["vibe-edit help <command>   show the usage and options of one command"];
  else return null;
  const { values, switches } = commandFlags(cmd);
  const options = [
    ...values.map((f) => `--${f} <value>`),
    ...switches.map((f) => `--${f}`),
    "--json            print the result as JSON",
    "--help, -h        show this help",
  ];
  return ["Usage", ...usage.map((l) => `  ${l}`), "", "Options", ...options.map((o) => `  ${o}`)].join("\n");
}

/** Up to three names close to a mistyped one: same prefix or a small edit distance. */
export function closestNames(name: string, names: readonly string[], max = 3): string[] {
  const distance = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return row[b.length];
  };
  const limit = Math.max(2, Math.floor(name.length / 3));
  return names
    .map((n) => ({ n, d: n.startsWith(name) || name.startsWith(n) ? Math.min(1, distance(name, n)) : distance(name, n) }))
    .filter((x) => x.d <= limit && x.n !== name)
    .sort((a, b) => a.d - b.d || a.n.localeCompare(b.n))
    .slice(0, max)
    .map((x) => x.n);
}
