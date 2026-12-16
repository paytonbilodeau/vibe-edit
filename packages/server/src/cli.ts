#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import type { ToolCategory, ToolCheckResult } from "@vibe-edit/shared";
import { createApp, createContext, VERSION } from "./app.js";
import { runEngine } from "./engine.js";
import { resolvePaths } from "./paths.js";
import { connectMcp, getSkill, installSkills, listSkills } from "./runners.js";
import { startServer } from "./server.js";
import { EXTENSION_COMMANDS, extensionHelp } from "./cli-ext.js";

const HELP = `Vibe Edit ${VERSION}: free, local AI video editor (Studio + CLI + 65 MCP tools)

Usage
  vibe-edit [serve] [--port 4173] [--host 127.0.0.1] [--no-open]   start Studio and open the browser
  vibe-edit mcp                                                      MCP server on stdio (for Claude, Codex, Antigravity, Cursor, Grok...)
  vibe-edit tools [--json]                                           list all 65 MCP tools callable via CLI
  vibe-edit tool <name> ['{"projectId":"..."}']                      call any MCP tool directly from the CLI

Setup, Creative Stack & AI Wiring
  vibe-edit doctor [--json]                                          check all 18 Creative Stack tools (FFmpeg, Python, Remotion, HyperFrames, Three.js, Blender...)
  vibe-edit setup <toolId> [--dry-run] [--json]                      install a Creative Stack tool safely without sudo
  vibe-edit scaffold <html|threejs|blender|hyperframes|remotion> [--out dir]
  vibe-edit connect-mcp <claude|claude-desktop|codex|antigravity|cursor|opencode|grok|all>
  vibe-edit install-skills <claude|agents|codex|cursor|opencode|antigravity|all>
  vibe-edit skills [list|show <name>] [--json]

Direct Engine Commands (all support --json)
  vibe-edit cut <file> [--level tight|balanced|conservative] [--out dir] [--no-auto-retakes] [--remove-fillers] [--fade-ms 5]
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
  vibe-edit punch-in <file> --out <file> [--aspect 9:16] [--zoom 1.12] [--start s] [--end s]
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

function flag(args: string[], name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
}

function positionals(args: string[], valueFlags: string[]): string[] {
  const vf = new Set(valueFlags.map((f) => `--${f}`));
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (vf.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
}

const progressLine = (line: string, p?: { pct: number; label: string }) =>
  process.stderr.write(p ? `  ${String(p.pct).padStart(3)}%  ${p.label}\n` : `  ${line}\n`);

function outJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

async function createCliApi(paths: ReturnType<typeof resolvePaths>) {
  const baseUrl = process.env.VIBE_EDIT_URL ?? `http://127.0.0.1:${process.env.VIBE_EDIT_PORT ?? "4173"}`;
  let live = false;
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) });
    live = res.ok;
  } catch {
    live = false;
  }
  if (live) {
    return {
      async request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T> {
        const res = await fetch(`${baseUrl}${apiPath}`, {
          method,
          headers: body === undefined ? undefined : { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        });
        const text = await res.text();
        const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
        if (!res.ok) throw new Error(data.error ?? `${method} ${apiPath} failed with ${res.status}`);
        return data;
      },
    };
  }
  const ctx = createContext(paths, 0);
  const app = createApp(ctx);
  return {
    async request<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T> {
      const res = await app.request(apiPath, {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
      if (!res.ok) throw new Error(data.error ?? `${method} ${apiPath} failed with ${res.status}`);
      return data;
    },
  };
}

async function main(argv: string[]): Promise<void> {
  const [cmd = "serve", ...rest] = argv;
  const asJson = rest.includes("--json");
  const paths = resolvePaths();
  const logger = asJson ? undefined : progressLine;

  switch (cmd) {
    case "--version":
    case "-v":
      console.log(VERSION);
      return;
    case "help":
    case "--help":
    case "-h":
      console.log(HELP + extensionHelp());
      return;
    case "mcp": {
      const specifier = "@vibe-edit/mcp";
      const mod = (await import(specifier)) as { startStdioServer: () => Promise<void> };
      await mod.startStdioServer();
      return;
    }
    case "tools": {
      const specifier = "@vibe-edit/mcp";
      const mod = (await import(specifier)) as { TOOLS: Array<{ name: string; description: string; annotations: { readOnlyHint: boolean } }> };
      if (asJson) {
        outJson({ count: mod.TOOLS.length, tools: mod.TOOLS.map((t) => ({ name: t.name, readOnly: t.annotations.readOnlyHint, description: t.description })) });
      } else {
        for (const t of mod.TOOLS) {
          console.log(`${t.name.padEnd(30)} ${t.annotations.readOnlyHint ? "[read] " : "[write]"} ${t.description.slice(0, 88)}`);
        }
      }
      return;
    }
    case "tool": {
      const toolName = rest[0];
      if (!toolName) throw new Error("usage: vibe-edit tool <tool_name> ['{\"key\":\"val\"}']");
      const specifier = "@vibe-edit/mcp";
      const mod = (await import(specifier)) as {
        TOOLS: Array<{ name: string; handler: (api: unknown, args: Record<string, unknown>) => Promise<unknown> }>;
      };
      const tool = mod.TOOLS.find((t) => t.name === toolName);
      if (!tool) throw new Error(`unknown tool ${toolName}; run \`vibe-edit tools\` to see all available tools`);
      const rawArg = rest[1] && !rest[1].startsWith("--") ? rest[1] : "{}";
      const parsed = JSON.parse(rawArg) as Record<string, unknown>;
      const api = await createCliApi(paths);
      const result = await tool.handler(api, parsed);
      outJson(result);
      return;
    }
    case "doctor": {
      const res = await runEngine<{ tools: ToolCheckResult[]; categories?: Record<string, string>; aiPrompts?: Record<string, string> }>(
        paths, "setup_tools", ["check", "--grouped"],
      );
      const groups: ToolCategory[] = [
        { id: "core", title: "Core Engine", description: "Required local media and runtime tools.", tools: [] },
        { id: "audio_speech", title: "Speech & Audio AI", description: "Local transcription, VAD, denoise, and SFX.", tools: [] },
        { id: "motion_3d", title: "Motion Graphics & 3D", description: "HyperFrames, Remotion, Three.js, Blender, Playwright, Chromium.", tools: [] },
        { id: "pro_media", title: "Pro Framing & NLE Handoff", description: "OpenCV, Pillow, yt-dlp, DaVinci Resolve.", tools: [] },
      ];
      const catMap = res.categories ?? {};
      for (const t of res.tools) {
        const cid = catMap[t.id] ?? "core";
        (groups.find((g) => g.id === cid) ?? groups[0]).tools.push(t.id);
      }
      if (asJson) {
        outJson({ tools: res.tools, categories: groups, aiPrompts: res.aiPrompts ?? {} });
      } else {
        const byId = new Map(res.tools.map((t) => [t.id, t]));
        for (const cat of groups) {
          if (!cat.tools.length) continue;
          console.log(`\n${cat.title}`);
          for (const tid of cat.tools) {
            const t = byId.get(tid);
            if (!t) continue;
            const mark = t.installed ? "ok " : t.required ? "MISSING" : "-- ";
            console.log(`  ${mark.padEnd(8)} ${t.id.padEnd(14)} ${t.name.padEnd(36)} ${t.installed ? (t.version ?? "") : t.installHint}`);
          }
        }
      }
      if (res.tools.some((t) => t.required && !t.installed)) process.exitCode = 1;
      return;
    }
    case "setup": {
      const toolId = rest.find((a) => !a.startsWith("--"));
      if (!toolId) throw new Error("usage: vibe-edit setup <toolId> [--dry-run]");
      const args = ["install", toolId, ...(rest.includes("--dry-run") ? ["--dry-run"] : [])];
      const res = await runEngine<{ ok: boolean; message: string; commands?: string[][] }>(paths, "setup_tools", args, logger);
      if (asJson) outJson(res);
      else console.log(res.message);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case "scaffold": {
      const tpl = rest.find((a) => !a.startsWith("--"));
      if (!tpl) throw new Error("usage: vibe-edit scaffold <html|threejs|blender|hyperframes|remotion> [--out dir]");
      const out = flag(rest, "out", path.join(process.cwd(), `vibe-${tpl}-starter`))!;
      const res = await runEngine<{ ok: boolean; outDir: string; files: string[]; nextCommand: string }>(
        paths, "setup_tools", ["scaffold", tpl, "--out", path.resolve(out)],
      );
      if (asJson) outJson(res);
      else {
        console.log(`Scaffolded ${tpl} starter in ${res.outDir}`);
        console.log(`Next: ${res.nextCommand}`);
      }
      return;
    }
    case "skills": {
      const sub = rest[0] && !rest[0].startsWith("--") ? rest[0] : "list";
      if (sub === "show") {
        const name = rest[1];
        if (!name) throw new Error("usage: vibe-edit skills show <skill-name>");
        const skill = await getSkill(paths, name);
        if (!skill) throw new Error(`skill ${name} not found`);
        if (asJson) outJson(skill);
        else console.log(skill.content);
        return;
      }
      const skills = await listSkills(paths);
      if (asJson) outJson({ skills });
      else {
        for (const s of skills) console.log(`${s.name.padEnd(28)} ${s.description}`);
      }
      return;
    }
    case "install-skills": {
      const target = rest[0] ?? "all";
      const res = await installSkills(target, paths);
      if (asJson) outJson(res);
      else console.log(res.message);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case "connect-mcp": {
      const target = rest[0];
      if (!target) throw new Error("usage: vibe-edit connect-mcp <claude|claude-desktop|codex|antigravity|cursor|opencode|grok|all>");
      const res = await connectMcp(target, paths);
      if (asJson) outJson(res);
      else {
        console.log(res.message);
        if (res.backupPath) console.log(`Backup: ${res.backupPath}`);
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case "cut": {
      const [file] = positionals(rest, ["level", "out", "markers", "fade-ms", "line-offset"]);
      if (!file) throw new Error("usage: vibe-edit cut <file> [--level balanced] [--out dir]");
      const out = flag(rest, "out", path.join(path.dirname(path.resolve(file)), `${path.parse(file).name}-vibe-cut`))!;
      const args = ["cut", path.resolve(file), "--level", flag(rest, "level", "balanced")!, "--out", path.resolve(out)];
      const markers = flag(rest, "markers");
      if (markers) args.push("--markers", markers);
      if (rest.includes("--no-auto-retakes")) args.push("--no-auto-retakes");
      if (rest.includes("--remove-fillers")) args.push("--remove-fillers");
      if (rest.includes("--keep-fillers")) args.push("--keep-fillers");
      if (rest.includes("--no-render")) args.push("--no-render");
      const fadeMs = flag(rest, "fade-ms");
      if (fadeMs) args.push("--fade-ms", fadeMs);
      const res = await runEngine<{ outputPath: string; outputDurationSec: number; joinMetrics: Record<string, number>; transcriber: string; takeGroups?: unknown[] }>(
        paths, "cut_engine", args, logger,
      );
      if (asJson) outJson(res);
      else {
        console.log(`Cut written: ${res.outputPath} (${res.outputDurationSec.toFixed(2)}s, ${res.joinMetrics.joins} joins, ${res.takeGroups?.length ?? 0} take group(s), transcriber ${res.transcriber})`);
        console.log(`Cut map:     ${path.join(path.resolve(out), "cut_result.json")}`);
      }
      return;
    }
    case "audit": {
      const [file] = positionals(rest, ["ranges"]);
      const ranges = flag(rest, "ranges");
      if (!file || !ranges) throw new Error("usage: vibe-edit audit <file> --ranges <cut_result.json>");
      const res = await runEngine(paths, "cut_engine", ["audit", path.resolve(file), "--ranges", path.resolve(ranges)]);
      outJson(res);
      return;
    }
    case "check-repeats": {
      const ranges = flag(rest, "ranges");
      if (!ranges) throw new Error("usage: vibe-edit check-repeats --ranges <cut_result.json>");
      const args = ["check-repeats", "--ranges", path.resolve(ranges)];
      if (flag(rest, "min-silence")) args.push("--min-silence", flag(rest, "min-silence")!);
      if (flag(rest, "min-clip")) args.push("--min-clip", flag(rest, "min-clip")!);
      outJson(await runEngine(paths, "cut_engine", args));
      return;
    }
    case "master": {
      const [file] = positionals(rest, ["mic", "out", "target", "video"]);
      if (!file) throw new Error("usage: vibe-edit master <file> [--mic shotgun] [--out file]");
      const parsed = path.parse(path.resolve(file));
      const out = flag(rest, "out", path.join(parsed.dir, `${parsed.name}-master${[".mp4", ".mov", ".m4v"].includes(parsed.ext.toLowerCase()) ? ".mp4" : ".m4a"}`))!;
      const args = [path.resolve(file), "--mic", flag(rest, "mic", "shotgun")!, "--out", path.resolve(out)];
      if (flag(rest, "target")) args.push("--target", flag(rest, "target")!);
      if (flag(rest, "video")) args.push("--video", path.resolve(flag(rest, "video")!));
      if (rest.includes("--declick")) args.push("--declick");
      if (rest.includes("--dereverb")) args.push("--dereverb");
      if (rest.includes("--use-auphonic")) args.push("--use-auphonic");
      const res = await runEngine<{ integratedLufs: number; truePeakDbtp: number; denoiser: string; passed: boolean; outputPath: string }>(
        paths, "audio_master", args, logger,
      );
      if (asJson) outJson(res);
      else {
        console.log(`Master written: ${res.outputPath}`);
        console.log(`Loudness ${res.integratedLufs} LUFS, true peak ${res.truePeakDbtp} dBTP, denoiser ${res.denoiser}: ${res.passed ? "PASS" : "CHECK"}`);
      }
      return;
    }
    case "grade": {
      const [file] = positionals(rest, ["level", "out", "lut", "preset", "look", "from-log"]);
      if (!file) throw new Error("usage: vibe-edit grade <file> [--level normal] [--preset warm_editorial] [--out file]");
      const parsed = path.parse(path.resolve(file));
      const out = flag(rest, "out", path.join(parsed.dir, `${parsed.name}-graded.mp4`))!;
      const args = [path.resolve(file), "--level", flag(rest, "level", "light")!, "--out", path.resolve(out)];
      if (flag(rest, "lut")) args.push("--lut", path.resolve(flag(rest, "lut")!));
      if (flag(rest, "preset")) args.push("--preset", flag(rest, "preset")!);
      if (flag(rest, "look")) args.push("--look", flag(rest, "look")!);
      if (flag(rest, "from-log")) args.push("--from-log", flag(rest, "from-log")!);
      const res = await runEngine(paths, "color_grade", args, logger);
      outJson(res);
      return;
    }
    case "color-analyze": {
      const [file] = positionals(rest, ["at", "area"]);
      if (!file) throw new Error("usage: vibe-edit color-analyze <file> [--at sec] [--area l,t,r,b]");
      const args = [path.resolve(file), "--analyze"];
      if (!rest.includes("--no-scopes")) args.push("--scopes");
      if (!rest.includes("--no-skin")) args.push("--skin");
      if (flag(rest, "at")) args.push("--at", flag(rest, "at")!);
      if (flag(rest, "area")) args.push("--area", flag(rest, "area")!);
      outJson(await runEngine(paths, "color_grade", args));
      return;
    }
    case "color-match": {
      const [file] = positionals(rest, ["ref", "at", "ref-at", "out-lut"]);
      const ref = flag(rest, "ref");
      if (!file || !ref) throw new Error("usage: vibe-edit color-match <file> --ref <refFile> [--out-lut match.cube]");
      const args = [path.resolve(file), "--match", path.resolve(ref)];
      if (flag(rest, "at")) args.push("--at", flag(rest, "at")!);
      if (flag(rest, "ref-at")) args.push("--ref-at", flag(rest, "ref-at")!);
      if (flag(rest, "out-lut")) args.push("--out-lut", path.resolve(flag(rest, "out-lut")!));
      outJson(await runEngine(paths, "color_grade", args));
      return;
    }
    case "create-lut": {
      const out = flag(rest, "out");
      if (!out) throw new Error("usage: vibe-edit create-lut --out <file.cube> [--preset warm_editorial] [--look '<json>']");
      const args = ["--create-lut", "--out", path.resolve(out), "--name", flag(rest, "name", "Vibe Edit Look")!];
      if (flag(rest, "preset")) args.push("--preset", flag(rest, "preset")!);
      if (flag(rest, "look")) args.push("--look", flag(rest, "look")!);
      if (flag(rest, "from-log")) args.push("--from-log", flag(rest, "from-log")!);
      outJson(await runEngine(paths, "color_grade", args));
      return;
    }
    case "sync": {
      const [ref, sec] = positionals(rest, []);
      if (!ref || !sec) throw new Error("usage: vibe-edit sync <refFile> <secondaryFile>");
      outJson(await runEngine(paths, "audio_tools", ["sync", path.resolve(ref), path.resolve(sec)]));
      return;
    }
    case "duck": {
      const [speech, music] = positionals(rest, ["out", "depth", "fade-down", "fade-up", "min-gap", "music-gain", "words"]);
      const out = flag(rest, "out");
      if (!speech || !music || !out) throw new Error("usage: vibe-edit duck <speech> <music> --out <file>");
      const args = ["duck", path.resolve(speech), path.resolve(music), "--out", path.resolve(out)];
      for (const k of ["depth", "fade-down", "fade-up", "min-gap", "music-gain"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      if (flag(rest, "words")) args.push("--words", path.resolve(flag(rest, "words")!));
      outJson(await runEngine(paths, "audio_tools", args, logger));
      return;
    }
    case "beats": {
      const [audio] = positionals(rest, ["min-bpm", "max-bpm"]);
      if (!audio) throw new Error("usage: vibe-edit beats <audioFile>");
      const args = ["beats", path.resolve(audio)];
      if (flag(rest, "min-bpm")) args.push("--min-bpm", flag(rest, "min-bpm")!);
      if (flag(rest, "max-bpm")) args.push("--max-bpm", flag(rest, "max-bpm")!);
      outJson(await runEngine(paths, "audio_tools", args));
      return;
    }
    case "loudness": {
      const [file] = positionals(rest, []);
      if (!file) throw new Error("usage: vibe-edit loudness <file>");
      outJson(await runEngine(paths, "audio_tools", ["loudness", path.resolve(file)]));
      return;
    }
    case "contact-sheet": {
      const [file] = positionals(rest, ["out", "start", "end", "count", "mode", "focus", "columns"]);
      const out = flag(rest, "out");
      if (!file || !out) throw new Error("usage: vibe-edit contact-sheet <file> --out <sheet.jpg>");
      const args = ["sheet", path.resolve(file), "--out", path.resolve(out)];
      for (const k of ["start", "end", "count", "mode", "focus", "columns"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      outJson(await runEngine(paths, "inspect_media", args));
      return;
    }
    case "frame": {
      const [file] = positionals(rest, ["at", "out", "crop", "max-width"]);
      const at = flag(rest, "at");
      const out = flag(rest, "out");
      if (!file || !at || !out) throw new Error("usage: vibe-edit frame <file> --at <sec> --out <frame.jpg>");
      const args = ["frame", path.resolve(file), "--at", at, "--out", path.resolve(out)];
      if (flag(rest, "crop")) args.push("--crop", flag(rest, "crop")!);
      if (flag(rest, "max-width")) args.push("--max-width", flag(rest, "max-width")!);
      outJson(await runEngine(paths, "inspect_media", args));
      return;
    }
    case "punch-in": {
      const [file] = positionals(rest, ["out", "aspect", "zoom", "start", "end", "anchor-x", "anchor-y"]);
      const out = flag(rest, "out");
      if (!file || !out) throw new Error("usage: vibe-edit punch-in <file> --out <file>");
      const args = ["punch-in", path.resolve(file), "--out", path.resolve(out)];
      for (const k of ["aspect", "zoom", "start", "end", "anchor-x", "anchor-y"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      if (rest.includes("--no-face")) args.push("--no-face");
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "pip": {
      const [mainVid, ov] = positionals(rest, ["out", "layout", "scale", "margin", "start", "end", "audio"]);
      const out = flag(rest, "out");
      if (!mainVid || !ov || !out) throw new Error("usage: vibe-edit pip <main> <overlay> --out <file>");
      const args = ["pip", path.resolve(mainVid), path.resolve(ov), "--out", path.resolve(out)];
      for (const k of ["layout", "scale", "margin", "start", "end", "audio"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "transition": {
      const [a, b] = positionals(rest, ["out", "kind", "duration", "direction"]);
      const out = flag(rest, "out");
      if (!a || !b || !out) throw new Error("usage: vibe-edit transition <clipA> <clipB> --out <file>");
      const args = ["transition", path.resolve(a), path.resolve(b), "--out", path.resolve(out)];
      for (const k of ["kind", "duration", "direction"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "speed-ramp": {
      const [file] = positionals(rest, ["start", "end", "speed", "out"]);
      const start = flag(rest, "start");
      const end = flag(rest, "end");
      const out = flag(rest, "out");
      if (!file || !start || !end || !out) throw new Error("usage: vibe-edit speed-ramp <file> --start <s> --end <s> --out <file>");
      const args = ["speed-ramp", path.resolve(file), "--start", start, "--end", end, "--speed", flag(rest, "speed", "4")!, "--out", path.resolve(out)];
      if (rest.includes("--keep-audio")) args.push("--keep-audio");
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "split-edit": {
      const [a, b] = positionals(rest, ["mode", "offset", "out"]);
      const out = flag(rest, "out");
      if (!a || !b || !out) throw new Error("usage: vibe-edit split-edit <clipA> <clipB> --mode j_cut|l_cut --out <file>");
      const args = ["split-edit", path.resolve(a), path.resolve(b), "--mode", flag(rest, "mode", "j_cut")!, "--offset", flag(rest, "offset", "0.6")!, "--out", path.resolve(out)];
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "multicam": {
      const cams = positionals(rest, ["out", "switch-min", "master-idx"]);
      const out = flag(rest, "out");
      if (cams.length < 2 || !out) throw new Error("usage: vibe-edit multicam <cam1> <cam2> [cam3...] --out <file>");
      const args = ["multicam", ...cams.map((c) => path.resolve(c)), "--out", path.resolve(out)];
      if (flag(rest, "switch-min")) args.push("--switch-min", flag(rest, "switch-min")!);
      if (flag(rest, "master-idx")) args.push("--master-idx", flag(rest, "master-idx")!);
      if (rest.includes("--no-sync")) args.push("--no-sync");
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "captions": {
      const [file] = positionals(rest, ["srt", "out", "style", "font-size", "color", "accent"]);
      const srt = flag(rest, "srt");
      const out = flag(rest, "out");
      if (!file || !srt || !out) throw new Error("usage: vibe-edit captions <file> --srt <subs.srt> --out <file>");
      const args = ["captions", path.resolve(file), "--srt", path.resolve(srt), "--out", path.resolve(out)];
      for (const k of ["style", "font-size", "color", "accent"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      if (rest.includes("--no-safe-zone")) args.push("--no-safe-zone");
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "clips": {
      const [file] = positionals(rest, ["out-dir", "cut", "count", "min-sec", "max-sec", "aspect"]);
      const outDir = flag(rest, "out-dir");
      if (!file || !outDir) throw new Error("usage: vibe-edit clips <file> --out-dir <dir>");
      const args = ["clips", path.resolve(file), "--out-dir", path.resolve(outDir)];
      if (flag(rest, "cut")) args.push("--cut", path.resolve(flag(rest, "cut")!));
      for (const k of ["count", "min-sec", "max-sec", "aspect"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      if (rest.includes("--burn-subs")) args.push("--burn-subs");
      outJson(await runEngine(paths, "video_ops", args, logger));
      return;
    }
    case "render-html": {
      const [html] = positionals(rest, ["out", "width", "height", "fps", "duration"]);
      const out = flag(rest, "out");
      if (!html || !out) throw new Error("usage: vibe-edit render-html <graphic.html> --out <out.mov>");
      const args = ["html-graphic", path.resolve(html), "--out", path.resolve(out)];
      for (const k of ["width", "height", "fps", "duration"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      if (rest.includes("--opaque")) args.push("--opaque");
      outJson(await runEngine(paths, "motion_render", args, logger));
      return;
    }
    case "render-blender": {
      const out = flag(rest, "out");
      if (!out) throw new Error("usage: vibe-edit render-blender [--blend file.blend] [--script scene.py] --out <out.mov>");
      const args = ["blender", "--out", path.resolve(out)];
      if (flag(rest, "blend")) args.push("--blend", path.resolve(flag(rest, "blend")!));
      if (flag(rest, "script")) args.push("--script", path.resolve(flag(rest, "script")!));
      for (const k of ["start-frame", "end-frame", "fps"]) {
        if (flag(rest, k)) args.push(`--${k}`, flag(rest, k)!);
      }
      if (rest.includes("--alpha")) args.push("--alpha");
      outJson(await runEngine(paths, "motion_render", args, logger));
      return;
    }
    case "qa": {
      const [file] = positionals(rest, ["mic"]);
      if (!file) throw new Error("usage: vibe-edit qa <file> [--mic shotgun]");
      const mic = flag(rest, "mic");
      const args = [path.resolve(file), ...(mic ? ["--mic", mic] : ["--skip-loudness"])];
      outJson(await runEngine(paths, "qa_checks", args));
      return;
    }
    case "serve":
    default: {
      const ext = EXTENSION_COMMANDS[cmd];
      if (ext) {
        await ext.run(rest, { paths, logger, asJson, api: () => createCliApi(paths) });
        return;
      }
      const args = cmd === "serve" ? rest : argv;
      if (cmd !== "serve" && !cmd.startsWith("--")) {
        console.error(`Unknown command: ${cmd}\n\n${HELP}`);
        process.exitCode = 2;
        return;
      }
      const server = await startServer({ port: Number(flag(args, "port", process.env.PORT ?? "4173")), host: flag(args, "host", "127.0.0.1"), paths });
      console.log(`Vibe Edit Studio: ${server.url}`);
      console.log(`Workspace:        ${paths.home}`);
      if (!args.includes("--no-open")) openBrowser(server.url);
      const stop = () => server.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    }
  }
}

main(process.argv.slice(2)).catch((err: Error) => {
  console.error(`vibe-edit: ${err.message}`);
  process.exit(1);
});
