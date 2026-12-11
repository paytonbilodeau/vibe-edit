#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import type { ToolCheckResult } from "@vibe-edit/shared";
import { VERSION } from "./app.js";
import { runEngine } from "./engine.js";
import { resolvePaths } from "./paths.js";
import { connectMcp } from "./runners.js";
import { startServer } from "./server.js";

const HELP = `Vibe Edit ${VERSION}: free, local AI video editor

Usage
  vibe-edit [serve] [--port 4173] [--host 127.0.0.1] [--no-open]   start the Studio and open the browser
  vibe-edit mcp                                                      MCP server on stdio (for Claude, Codex, Cursor...)
  vibe-edit doctor                                                   check the free editing tools
  vibe-edit cut <file> [--level tight|balanced|conservative] [--out dir]
  vibe-edit master <file> [--mic no_mic|wireless|dynamic|shotgun|off] [--out file]
  vibe-edit connect-mcp <claude|claude-desktop|codex|antigravity|cursor|opencode>
  vibe-edit --version
`;

function flag(args: string[], name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
}

const progressLine = (line: string, p?: { pct: number; label: string }) =>
  process.stderr.write(p ? `  ${String(p.pct).padStart(3)}%  ${p.label}\n` : `  ${line}\n`);

async function main(argv: string[]): Promise<void> {
  const [cmd = "serve", ...rest] = argv;
  const paths = resolvePaths();
  switch (cmd) {
    case "--version":
    case "-v":
      console.log(VERSION);
      return;
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    case "mcp": {
      const specifier = "@vibe-edit/mcp";
      const mod = (await import(specifier)) as { startStdioServer: () => Promise<void> };
      await mod.startStdioServer();
      return;
    }
    case "doctor": {
      const { tools } = await runEngine<{ tools: ToolCheckResult[] }>(paths, "setup_tools", ["check"]);
      for (const t of tools) {
        const mark = t.installed ? "ok " : t.required ? "MISSING" : "-- ";
        console.log(`${mark.padEnd(8)} ${t.name.padEnd(36)} ${t.installed ? (t.version ?? "") : t.installHint}`);
      }
      const missing = tools.filter((t) => t.required && !t.installed);
      if (missing.length) process.exitCode = 1;
      return;
    }
    case "cut": {
      const file = rest.find((a) => !a.startsWith("--"));
      if (!file) throw new Error("usage: vibe-edit cut <file> [--level balanced] [--out dir]");
      const out = flag(rest, "out", path.join(path.dirname(path.resolve(file)), `${path.parse(file).name}-vibe-cut`))!;
      const res = await runEngine<{ outputPath: string; outputDurationSec: number; joinMetrics: Record<string, number>; transcriber: string }>(
        paths, "cut_engine", ["cut", path.resolve(file), "--level", flag(rest, "level", "balanced")!, "--out", out], progressLine,
      );
      console.log(`Cut written: ${res.outputPath} (${res.outputDurationSec.toFixed(2)}s, ${res.joinMetrics.joins} joins, transcriber ${res.transcriber})`);
      console.log(`Cut map:     ${path.join(out, "cut_result.json")}`);
      return;
    }
    case "master": {
      const file = rest.find((a) => !a.startsWith("--") && a !== flag(rest, "mic") && a !== flag(rest, "out"));
      if (!file) throw new Error("usage: vibe-edit master <file> [--mic shotgun] [--out file]");
      const parsed = path.parse(path.resolve(file));
      const out = flag(rest, "out", path.join(parsed.dir, `${parsed.name}-master${[".mp4", ".mov", ".m4v"].includes(parsed.ext.toLowerCase()) ? ".mp4" : ".m4a"}`))!;
      const res = await runEngine<{ integratedLufs: number; truePeakDbtp: number; denoiser: string; passed: boolean; outputPath: string }>(
        paths, "audio_master", [path.resolve(file), "--mic", flag(rest, "mic", "shotgun")!, "--out", path.resolve(out)], progressLine,
      );
      console.log(`Master written: ${res.outputPath}`);
      console.log(`Loudness ${res.integratedLufs} LUFS, true peak ${res.truePeakDbtp} dBTP, denoiser ${res.denoiser}: ${res.passed ? "PASS" : "CHECK"}`);
      return;
    }
    case "connect-mcp": {
      const target = rest[0];
      if (!target) throw new Error("usage: vibe-edit connect-mcp <claude|claude-desktop|codex|antigravity|cursor|opencode>");
      const res = await connectMcp(target, paths);
      console.log(res.message);
      if (res.backupPath) console.log(`Backup: ${res.backupPath}`);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    case "serve":
    default: {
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
