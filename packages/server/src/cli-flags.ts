import { assertReadable } from "./folder-access.js";
import { probeMedia } from "./media.js";
import { checkTimes } from "./time-input.js";

// Each option before the slash takes a value. The rest are switches.
const flags: Record<string, string> = {
  serve: "port host / no-open",
  transcribe: "language out",
  cut: "language level out markers fade-ms line-offset retakes fillers / no-auto-retakes remove-fillers keep-fillers keep-repeats no-render",
  audit: "ranges", "check-repeats": "ranges min-silence min-clip",
  master: "mic out target video / declick dereverb use-auphonic",
  grade: "level out lut preset look from-log",
  "color-analyze": "at area / no-scopes no-skin",
  "color-match": "ref at ref-at out-lut", "create-lut": "out name preset look from-log",
  duck: "out depth fade-down fade-up min-gap music-gain words", beats: "min-bpm max-bpm",
  "contact-sheet": "out start end count mode focus columns", frame: "at out crop max-width",
  "punch-in": "out aspect zoom start end anchor-x anchor-y / no-face",
  pip: "out layout scale margin start end audio", transition: "out kind duration direction",
  "speed-ramp": "start end speed out / keep-audio", "split-edit": "mode offset out",
  multicam: "out switch-min master-idx / no-sync",
  captions: "srt out style font-size color accent / no-safe-zone",
  clips: "out-dir cut count min-sec max-sec aspect / burn-subs",
  "render-html": "out width height fps duration / opaque",
  "render-blender": "out blend script start-frame end-frame fps / alpha",
  qa: "mic", export: "preset source",
  levels: "version", "even-levels": "out max-boost max-cut strength version",
  review: "ranges", "cut-words": "occurrence near words / keep", "cut-span": "from to / keep snap-words",
  tighten: "from to max-pause ranges / preview", fit: "seconds keep-first keep-last ranges / apply",
  hooks: "count", migrate: "from / copy dry-run if-empty", diagnose: "out",
  plan: "mix", edit: "mix filter start end params label reason status note pad / output-time",
  render: "mix range height / preview include-proposed",
  compose: "source out wav range preview / include-proposed",
  mix: "name aspect width height from reframe platform",
  doctor: "/ all basic", sample: "/ basic",
  toolbox: "goal name page / refresh include-unrelated",
  setup: "method client / confirm dry-run yes basic skip-installs skip-clients no-skills all-skills skip-sample rebuild",
  "setup-mcp": "client / dry-run repair no-skills all-skills", "repair-mcp": "client / dry-run",
  weekly: "client model effort",
  update: "/ apply rollback",
  launcher: "/ dry-run", scaffold: "out project / render", "render-starter": "project",
  connect: "/ dry-run no-skills all-skills", "install-skills": "target / dry-run all",
  assets: "project kind", "asset-add": "project name kind license attribution source-url / reference",
  "asset-remove": "project / delete-file", "import-url": "project out-dir name max-mb",
  "watch-folder": "project / reference import-existing",
  "web-capture": "out project width height scale selector wait-ms name / full-page",
  "find-images": "limit type", "image-download": "out-dir project max-width",
  "fetch-clip": "start end out-dir project max-height name", "narration-voices": "/ include-cloud",
  narrate: "text script voice rate engine out project name",
  "captions-import": "project timebase offset name language",
  "captions-export": "project format start end track / no-rebase", "captions-parse": "offset",
  "premiere-xml": "project cut out name", chapters: "project words out-dir min-sec min-count max-count",
  "export-estimate": "project version / sample", "lut-convert": "out", "lut-import": "project name",
  make: "out level mic name / no-master", watch: "level / make once",
};

// These commands hand local files straight to the engine. Check access before stat or a media probe.
const singleMedia = new Set([
  "transcribe", "cut", "audit", "master", "grade", "color-analyze", "color-match", "beats", "loudness", "contact-sheet",
  "frame", "punch-in", "speed-ramp", "captions", "clips", "qa", "levels", "even-levels", "asset-add", "export-estimate", "make", "bench",
]);
const multipleMedia = new Set(["sync", "duck", "pip", "transition", "split-edit", "multicam"]);

/** The options one command accepts, without the leading dashes: those that take a value, then switches. */
export function commandFlags(cmd: string): { values: string[]; switches: string[] } {
  if (cmd === "connect-mcp") cmd = "connect";
  const spec = Object.hasOwn(flags, cmd) ? flags[cmd] : "";
  const [values, switches = ""] = spec.split("/");
  const names = (s: string) => s.split(" ").filter(Boolean);
  return { values: names(values), switches: names(switches) };
}

export async function validateFlags(cmd: string, args: string[]) {
  if (cmd === "connect-mcp") cmd = "connect";
  const accepted = commandFlags(cmd);
  const takesValue = accepted.values.map(n => "--" + n);
  const allowed = [...takesValue, ...accepted.switches.map(n => "--" + n), "--json"];
  const opts = new Map<string, string>();
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (cmd === "setup" && arg === "-y") continue;
    if (!/^-(?:-|[a-z])/i.test(arg)) { pos.push(arg); continue; }
    if (!allowed.includes(arg)) throw new Error(`Unknown flag ${arg}. Accepted: ${allowed.join(", ")}.`);
    if (!takesValue.includes(arg)) continue;
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
    if (arg === "--client" && value.startsWith("-")) throw new Error("--client needs a value.");
    if ((arg === "--client" || (cmd === "install-skills" && arg === "--target")) && opts.has(arg)) {
      throw new Error(`Choose a single ${arg} value.`);
    }
    opts.set(arg, value);
  }
  for (const name of ["--count", "--columns"]) {
    const n = Number(opts.get(name));
    if (opts.has(name) && (!Number.isInteger(n) || n < 1)) throw new Error(`${name} must be a positive integer.`);
  }
  const files = new Set<string>();
  if (multipleMedia.has(cmd)) pos.forEach((file) => files.add(file));
  if (pos[0] && (singleMedia.has(cmd) || (opts.has("--ranges") && ["review", "tighten"].includes(cmd)))) files.add(pos[0]);
  for (const flag of ["--ref", "--video", "--source", "--wav"]) {
    const file = opts.get(flag);
    // On export, --source names a result (active or plan), not a file.
    if (file && !(cmd === "export" && flag === "--source")) files.add(file);
  }
  await Promise.all([...files].map((file) => assertReadable(file)));

  if (!["color-analyze", "color-match", "contact-sheet", "speed-ramp", "punch-in", "pip"].includes(cmd)) return;
  const seconds = (name: string) => opts.has(name) ? Number(opts.get(name)) : undefined;
  const times = { atSec: seconds("--at"), startSec: seconds("--start"), endSec: seconds("--end"), focusSec: seconds("--focus") };
  if (pos[0] && Object.values(times).some(t => t !== undefined)) checkTimes(times, (await probeMedia(pos[0])).durationSec);
  const ref = opts.get("--ref");
  if (ref && opts.has("--ref-at")) checkTimes({ refAtSec: seconds("--ref-at") }, (await probeMedia(ref)).durationSec);
}
