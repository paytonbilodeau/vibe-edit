import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { JobStatus } from "@vibe-edit/shared";
import { createApp, createContext, type AppContext } from "../app.js";
import { resolvePaths, type Paths } from "../paths.js";
import { appDataDir, defaultPython, pythonEnvDir, pythonEnvPython } from "../python-env.js";
import { CLIENT_IDS, connectClient, connectClients, listClients, mcpCommand, resolveClientId, setupPrompt, stableNodePath } from "../setup-clients.js";
import { hasInlineTomlEntry, parseJsonc, readJsonc, readTomlEntry, upsertJsonc, upsertTomlTable } from "../setup-config-edit.js";

let tmp: string;
let paths: Paths;
let ctx: AppContext;
let app: ReturnType<typeof createApp>;

const req = (p: string, init?: RequestInit) => app.request(p, init);
const send = (method: string, p: string, body?: unknown) =>
  req(p, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** Parse TOML with Python's tomllib (3.11+) to prove the file is valid; null when unavailable. */
function tomlParse(text: string): Record<string, unknown> | null {
  const r = spawnSync("python3", ["-c", "import sys, json, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"], { input: text });
  if (r.status !== 0) {
    if (/No module named 'tomllib'/.test(r.stderr.toString())) return null;
    throw new Error(`invalid TOML: ${r.stderr.toString()}`);
  }
  return JSON.parse(r.stdout.toString()) as Record<string, unknown>;
}

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-setup-test-"));
  paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  ctx = createContext(paths, 4998);
  app = createApp(ctx);
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("JSONC editing", () => {
  test("creates a document from nothing", () => {
    const r = upsertJsonc("", ["mcpServers", "vibe-edit"], { command: "node", args: ["cli.js", "mcp"] });
    assert.equal(r.changed, true);
    assert.deepEqual(JSON.parse(r.text), { mcpServers: { "vibe-edit": { command: "node", args: ["cli.js", "mcp"] } } });
  });

  test("adds an entry to strict JSON and keeps everything else byte for byte", () => {
    const src = `{\n  "numStartups": 4,\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    }\n  },\n  "tail": true\n}\n`;
    const r = upsertJsonc(src, ["mcpServers", "vibe-edit"], { command: "node", args: ["a"] });
    const doc = JSON.parse(r.text) as { mcpServers: Record<string, unknown>; numStartups: number; tail: boolean };
    assert.deepEqual(Object.keys(doc.mcpServers), ["other", "vibe-edit"]);
    assert.equal(doc.numStartups, 4);
    assert.ok(r.text.startsWith(`{\n  "numStartups": 4,\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    },\n    "vibe-edit": {`));
    assert.ok(r.text.endsWith(`  },\n  "tail": true\n}\n`));
    const again = upsertJsonc(r.text, ["mcpServers", "vibe-edit"], { command: "node", args: ["a"] });
    assert.equal(again.changed, false);
    assert.equal(again.text, r.text);
  });

  test("keeps comments and trailing commas in JSONC", () => {
    const src = `// user settings\n{\n  /* theme */ "theme": "One Dark", // keep me\n  "context_servers": {\n    "gh": { "command": "gh-mcp" }, // trailing comment\n  },\n}\n`;
    const r = upsertJsonc(src, ["context_servers", "vibe-edit"], { command: "node", args: [], env: {} });
    assert.match(r.text, /\/\/ user settings/);
    assert.match(r.text, /\/\* theme \*\//);
    assert.match(r.text, /\/\/ keep me/);
    assert.match(r.text, /\/\/ trailing comment/);
    const doc = readJsonc(r.text) as { theme: string; context_servers: Record<string, unknown> };
    assert.equal(doc.theme, "One Dark");
    assert.deepEqual(Object.keys(doc.context_servers), ["gh", "vibe-edit"]);
  });

  test("creates missing parents, fills empty objects, and replaces only the target value", () => {
    const empty = upsertJsonc(`{}`, ["mcp", "vibe-edit"], { type: "local" });
    assert.deepEqual(readJsonc(empty.text), { mcp: { "vibe-edit": { type: "local" } } });
    const tabbed = upsertJsonc(`{\n\t"servers": {}\n}`, ["servers", "vibe-edit"], { a: 1 });
    assert.match(tabbed.text, /\n\t\t"vibe-edit": \{\n\t\t\t"a": 1\n\t\t\}/);
    const src = `{"mcpServers": {"vibe-edit": {"command": "old"}, "z": {"command": "z"}}}`;
    const r = upsertJsonc(src, ["mcpServers", "vibe-edit"], { command: "new" });
    assert.deepEqual(readJsonc(r.text), { mcpServers: { "vibe-edit": { command: "new" }, z: { command: "z" } } });
    assert.deepEqual(r.previous, { command: "old" });
  });

  test("refuses broken files and non-object parents", () => {
    assert.throws(() => parseJsonc(`{"a": }`));
    assert.throws(() => upsertJsonc(`{"mcp": "text"}`, ["mcp", "vibe-edit"], {}));
    assert.throws(() => upsertJsonc(`[1, 2]`, ["a"], {}));
  });
});

describe("TOML editing", () => {
  const entry = { command: "/usr/bin/node", args: ["/opt/vibe/cli.js", "mcp"] };

  test("appends a table and keeps the rest", () => {
    const src = `model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n\n[profiles.fast]\nmodel = "mini"\n`;
    const r = upsertTomlTable(src, "mcp_servers", "vibe-edit", entry);
    assert.equal(r.changed, true);
    assert.ok(r.text.startsWith(src.trimEnd()));
    const parsed = tomlParse(r.text);
    if (parsed) {
      const servers = parsed.mcp_servers as Record<string, { command: string; args: string[] }>;
      assert.deepEqual(servers["vibe-edit"], entry);
      assert.equal((servers.other as { command: string }).command, "x");
      assert.equal(parsed.model, "gpt-5");
    }
    assert.equal(upsertTomlTable(r.text, "mcp_servers", "vibe-edit", entry).changed, false);
  });

  test("updates command and args in place, keeping env, timeouts and comments", () => {
    const src = [
      "[mcp_servers.vibe-edit]  # ours",
      'command = "/old/node"',
      "args = [",
      '  "/old/cli.js",',
      '  "mcp",',
      "]",
      "startup_timeout_sec = 30",
      "enabled = false",
      "",
      "[mcp_servers.vibe-edit.env]",
      'VIBE_EDIT_HOME = "/data/vibe"',
      "",
      "[mcp_servers.next]",
      'command = "n"',
      "",
    ].join("\n");
    assert.deepEqual(readTomlEntry(src, "mcp_servers", "vibe-edit"), { command: "/old/node", args: ["/old/cli.js", "mcp"], enabled: false });
    const r = upsertTomlTable(src, "mcp_servers", "vibe-edit", entry);
    assert.equal(r.changed, true);
    assert.match(r.text, /startup_timeout_sec = 30/);
    assert.match(r.text, /enabled = true/);
    assert.match(r.text, /VIBE_EDIT_HOME = "\/data\/vibe"/);
    assert.match(r.text, /# ours/);
    assert.equal(r.text.match(/\[mcp_servers\.vibe-edit\]/g)?.length, 1);
    const parsed = tomlParse(r.text);
    if (parsed) {
      const ours = (parsed.mcp_servers as Record<string, Record<string, unknown>>)["vibe-edit"];
      assert.equal(ours.command, entry.command);
      assert.deepEqual(ours.args, entry.args);
      assert.deepEqual(ours.env, { VIBE_EDIT_HOME: "/data/vibe" });
    }
  });

  test("detects inline definitions it should not rewrite", () => {
    assert.equal(hasInlineTomlEntry(`[mcp_servers]\nvibe-edit = { command = "x" }\n`, "mcp_servers", "vibe-edit"), true);
    assert.equal(hasInlineTomlEntry(`mcp_servers.vibe-edit = { command = "x" }\n`, "mcp_servers", "vibe-edit"), true);
    assert.equal(hasInlineTomlEntry(`[mcp_servers.vibe-edit]\ncommand = "x"\n`, "mcp_servers", "vibe-edit"), false);
  });
});

describe("AI client connections", () => {
  test("the Node path written to configs survives a versioned install folder", () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(path.join(tmp, "node-path-"));
    const versioned = path.join(root, "Cellar", "node", "99.0.0", "bin");
    const stable = path.join(root, "bin");
    const shim = path.join(root, "shim");
    for (const d of [versioned, stable, shim]) mkdirSync(d, { recursive: true });
    const real = path.join(versioned, "node");
    writeFileSync(real, "");
    chmodSync(real, 0o755);
    symlinkSync(real, path.join(stable, "node"));
    writeFileSync(path.join(shim, "node"), "#!/bin/sh\n");
    const envPath = [shim, stable, "/nonexistent"].join(path.delimiter);
    assert.equal(stableNodePath(real, envPath, "darwin"), path.join(stable, "node"));
    assert.equal(stableNodePath(real, shim, "darwin"), real);
    assert.equal(stableNodePath(path.join(root, "missing"), envPath, "darwin"), path.join(root, "missing"));
  });

  test("every client writes its documented format on each platform", async () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const home = path.join(tmp, `home-${platform}`);
      const p = { ...paths, userHome: home };
      mkdirSync(home, { recursive: true });
      for (const id of CLIENT_IDS) {
        const res = await connectClient(id, p, { skills: false, env: { platform, envPath: "" } });
        assert.equal(res.ok, true, `${platform} ${id}: ${res.message}`);
        assert.equal(res.action, "create");
        const file = res.configPath!;
        assert.ok(file.startsWith(home), `${platform} ${id} wrote outside the home: ${file}`);
        const text = readFileSync(file, "utf8");
        const { command, args } = mcpCommand(p, platform);
        assert.ok(command.includes(path.join(".vibe-edit", "bin")) || args.some((a) => a.includes(path.join(".vibe-edit", "bin"))), `${id} runs the launcher`);
        if (id === "codex" || id === "grok") {
          const parsed = tomlParse(text);
          if (parsed) {
            const ours = (parsed.mcp_servers as Record<string, Record<string, unknown>>)["vibe-edit"];
            assert.equal(ours.command, command);
            assert.deepEqual(ours.args, args);
            // Grok Build documents no enabled key; servers are switched with /mcps.
            if (id === "grok") assert.equal(ours.enabled, undefined);
          }
          continue;
        }
        const doc = JSON.parse(text) as Record<string, Record<string, Record<string, unknown>>>;
        if (id === "vscode") assert.deepEqual(doc.mcpServers["vibe-edit"], { command, args });
        else if (id === "zed") assert.deepEqual(doc.context_servers["vibe-edit"], { command, args, env: {} });
        else if (id === "opencode") assert.deepEqual(doc.mcp["vibe-edit"], { type: "local", command: [command, ...args], enabled: true });
        else if (id === "claude") assert.deepEqual(doc.mcpServers["vibe-edit"], { type: "stdio", command, args, env: {} });
        else if (id === "cursor") assert.deepEqual(doc.mcpServers["vibe-edit"], { type: "stdio", command, args });
        else assert.deepEqual(doc.mcpServers["vibe-edit"], { command, args });
      }
    }
    const mac = path.join(tmp, "home-darwin");
    assert.ok(existsSync(path.join(mac, "Library", "Application Support", "Claude", "claude_desktop_config.json")));
    assert.ok(existsSync(path.join(mac, ".copilot", "mcp-config.json")));
    assert.ok(existsSync(path.join(mac, ".config", "devin", "mcp_config.json")));
    assert.equal(existsSync(path.join(mac, "Library", "Application Support", "Code", "User", "mcp.json")), false, "the older VS Code file is only updated when it already has our entry");
    assert.ok(existsSync(path.join(mac, ".gemini", "config", "mcp_config.json")));
    assert.ok(existsSync(path.join(mac, ".grok", "config.toml")));
    assert.ok(existsSync(path.join(mac, ".config", "zed", "settings.json")));
    const win = path.join(tmp, "home-win32");
    assert.ok(existsSync(path.join(win, "AppData", "Roaming", "Claude", "claude_desktop_config.json")));
    assert.ok(existsSync(path.join(win, "AppData", "Roaming", "Zed", "settings.json")));
    assert.ok(existsSync(path.join(win, ".copilot", "mcp-config.json")));
    assert.ok(existsSync(path.join(win, "AppData", "Roaming", "devin", "mcp_config.json")));
    const linux = path.join(tmp, "home-linux");
    assert.ok(existsSync(path.join(linux, ".config", "Claude", "claude_desktop_config.json")));
    assert.ok(existsSync(path.join(linux, ".copilot", "mcp-config.json")));
  });

  test("idempotent, backs up before writing, keeps other servers and comments", async () => {
    const home = path.join(tmp, "home-idem");
    const p = { ...paths, userHome: home };
    const file = path.join(home, ".config", "zed", "settings.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const original = `// Zed settings\n{\n  "vim_mode": true,\n  "context_servers": {\n    "gh": { "command": "gh-mcp", "args": [] }, // GitHub\n  },\n}\n`;
    writeFileSync(file, original);
    chmodSync(file, 0o640);
    const first = await connectClient("zed", p, { env: { platform: "linux", envPath: "" } });
    assert.equal(first.ok, true);
    assert.equal(first.action, "update");
    assert.ok(first.backupPath && existsSync(first.backupPath));
    assert.equal(readFileSync(first.backupPath!, "utf8"), original);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    const text = readFileSync(file, "utf8");
    assert.match(text, /\/\/ Zed settings/);
    assert.match(text, /\/\/ GitHub/);
    const doc = readJsonc(text) as { vim_mode: boolean; context_servers: Record<string, unknown> };
    assert.equal(doc.vim_mode, true);
    assert.deepEqual(Object.keys(doc.context_servers), ["gh", "vibe-edit"]);

    const second = await connectClient("zed", p, { env: { platform: "linux", envPath: "" } });
    assert.equal(second.action, "unchanged");
    assert.equal(second.backupPath, undefined);
    assert.equal(readFileSync(file, "utf8"), text);
    assert.equal(readdirSync(path.dirname(file)).filter((f) => f.includes("vibe-edit-backup")).length, 1);
  });

  test("reconnecting leaves a disabled integration and its private settings intact", async () => {
    const home = path.join(tmp, "home-merge");
    const p = { ...paths, userHome: home };
    const file = path.join(home, ".claude.json");
    mkdirSync(home, { recursive: true });
    const before = JSON.stringify({ projects: { "/x": {} }, mcpServers: { "vibe-edit": { ...mcpCommand(p), env: { VIBE_EDIT_HOME: "/data" }, disabled: true } } });
    writeFileSync(file, before);
    const res = await connectClient("claude", p, { skills: false });
    assert.equal(res.ok, false);
    assert.match(res.message, /disabled/);
    assert.doesNotMatch(JSON.stringify(res), /VIBE_EDIT_HOME/);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.deepEqual(readdirSync(home), [".claude.json"]);
  });

  test("dry run writes nothing; broken files are left alone; links are followed", async () => {
    const home = path.join(tmp, "home-dry");
    const p = { ...paths, userHome: home };
    const dry = await connectClient("cursor", p, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.action, "create");
    assert.equal(existsSync(dry.configPath!), false);
    assert.equal(existsSync(path.join(home, ".cursor", "skills")), false);

    const bad = path.join(home, ".config", "devin", "mcp_config.json");
    mkdirSync(path.dirname(bad), { recursive: true });
    writeFileSync(bad, `{"mcpServers": {`);
    const broken = await connectClient("windsurf", p, { skills: false });
    assert.equal(broken.ok, false);
    assert.equal(readFileSync(bad, "utf8"), `{"mcpServers": {`);

    const real = path.join(home, "dotfiles", "mcp.json");
    mkdirSync(path.dirname(real), { recursive: true });
    writeFileSync(real, `{"mcpServers": {}}`);
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    symlinkSync(real, path.join(home, ".cursor", "mcp.json"));
    const linked = await connectClient("cursor", p, { skills: false });
    assert.equal(linked.ok, true);
    assert.ok(lstatSync(path.join(home, ".cursor", "mcp.json")).isSymbolicLink(), "the link stays a link");
    assert.ok((JSON.parse(readFileSync(real, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers["vibe-edit"]);
  });

  test("codex keeps a hand-written inline entry untouched", async () => {
    const home = path.join(tmp, "home-inline");
    const p = { ...paths, userHome: home };
    const file = path.join(home, ".codex", "config.toml");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `[mcp_servers]\nvibe-edit = { command = "x" }\n`);
    const res = await connectClient("codex", p, { skills: false });
    assert.equal(res.ok, false);
    assert.equal(readFileSync(file, "utf8"), `[mcp_servers]\nvibe-edit = { command = "x" }\n`);
  });

  test("skills land in each client's skills folder", async () => {
    const home = path.join(tmp, "home-skills");
    const p = { ...paths, userHome: home };
    const res = await connectClient("codex", p, {});
    assert.equal(res.ok, true);
    assert.equal(res.skills?.count, 6, "connect installs the core set");
    assert.ok(existsSync(path.join(home, ".agents", "skills", "vibe-edit-captions", "SKILL.md")));
    assert.equal(existsSync(path.join(home, ".agents", "skills", "vibe-edit-creative-stack")), false);
    const every = await connectClient("codex", p, { skillSet: "all" });
    assert.ok(every.skills && every.skills.count >= 25);
    assert.ok(existsSync(path.join(home, ".agents", "skills", "vibe-edit-creative-stack", "SKILL.md")));
    const desk = await connectClient("claude-desktop", p, {});
    assert.equal(desk.skills, null, "Claude Desktop has no skills folder");
    const statuses = await listClients(p, { envPath: "" });
    assert.equal(statuses.find((s) => s.id === "codex")!.skillsInstalled, true);
    assert.equal(statuses.find((s) => s.id === "codex")!.current, true);
  });

  test("detection, aliases and the detected target", async () => {
    const home = path.join(tmp, "home-detect");
    const p = { ...paths, userHome: home };
    const bin = path.join(home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "opencode"), "#!/bin/sh\n");
    chmodSync(path.join(bin, "opencode"), 0o755);
    mkdirSync(path.join(home, ".grok"), { recursive: true });
    const statuses = await listClients(p, { envPath: bin, platform: "linux" });
    assert.equal(statuses.length, CLIENT_IDS.length);
    assert.deepEqual(statuses.filter((s) => s.detected).map((s) => s.id).sort(), ["grok", "opencode"]);
    assert.equal(resolveClientId("claude-code"), "claude");
    assert.equal(resolveClientId("copilot"), "vscode");
    assert.equal(resolveClientId("devin"), "windsurf");
    assert.equal(resolveClientId("grok-build"), "grok");
    assert.equal(resolveClientId("nope"), null);
    const many = await connectClients("detected", p, { skills: false, env: { envPath: bin, platform: "linux" } });
    assert.ok("results" in many);
    assert.deepEqual(Object.keys(many.results).sort(), ["grok", "opencode"]);
    const oc = readJsonc(readFileSync(path.join(home, ".config", "opencode", "opencode.json"), "utf8")) as { mcp: Record<string, unknown> };
    assert.ok(oc.mcp["vibe-edit"]);
  });

  test("opencode v2 files get the entry under mcp.servers", async () => {
    const home = path.join(tmp, "home-oc2");
    const p = { ...paths, userHome: home };
    const file = path.join(home, ".config", "opencode", "opencode.jsonc");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `{\n  // v2\n  "mcp": { "servers": { "a": { "type": "local", "command": ["a"] } } }\n}\n`);
    const res = await connectClient("opencode", p, { skills: false, env: { platform: "linux" } });
    assert.equal(res.configPath, file);
    const doc = readJsonc(readFileSync(file, "utf8")) as { mcp: { servers: Record<string, unknown> } };
    assert.deepEqual(Object.keys(doc.mcp.servers), ["a", "vibe-edit"]);
  });

  test("the setup prompt names the real commands", () => {
    const prompt = setupPrompt(paths);
    for (const s of ["setup --confirm", "setup-mcp", "--repair", "doctor", "sample", "needsUser", "speechVerified", "weekly --json", "Sunday 08:00"]) assert.match(prompt, new RegExp(s));
    assert.doesNotMatch(prompt, /\u2014/);
  });
});

describe("managed python environment", () => {
  test("folders match the desktop shell on each platform", () => {
    assert.equal(appDataDir({}, "darwin", "/h"), path.join("/h", "Library", "Application Support", "com.vibeeditors.vibeedit"));
    assert.equal(appDataDir({ LOCALAPPDATA: "/la" }, "win32", "/h"), path.join("/la", "com.vibeeditors.vibeedit"));
    assert.equal(appDataDir({ XDG_DATA_HOME: "/xd" }, "linux", "/h"), path.join("/xd", "com.vibeeditors.vibeedit"));
    assert.equal(appDataDir({}, "linux", "/h"), path.join("/h", ".local", "share", "com.vibeeditors.vibeedit"));
    assert.equal(pythonEnvDir({ VIBE_EDIT_PYTHON_ENV: "/e" }, "linux", "/h"), path.resolve("/e"));
    assert.equal(pythonEnvPython("/e", "win32"), path.join("/e", "Scripts", "python.exe"));
    assert.equal(pythonEnvPython("/e", "linux"), path.join("/e", "bin", "python3"));
    assert.equal(defaultPython({ VIBE_EDIT_PYTHON: "/p/python" }, "linux"), "/p/python");
    const fake = path.join(tmp, "appdata");
    const py = pythonEnvPython(path.join(fake, "python-env"), process.platform);
    assert.equal(defaultPython({ VIBE_EDIT_APP_DATA: fake }), process.platform === "win32" ? "python" : "python3");
    mkdirSync(path.dirname(py), { recursive: true });
    writeFileSync(py, "");
    assert.equal(defaultPython({ VIBE_EDIT_APP_DATA: fake }), py);
  });
});

describe("setup routes", () => {
  test("setup previews without a job and a second confirmation follows the same job", async () => {
    const opts = { basic: true, installs: false, clients: false, skills: false, sample: false };
    const plan = await json<{ dryRun: boolean; plan: { launcher: string }; job?: unknown }>(
      await send("POST", "/api/setup/run", opts),
    );
    assert.equal(plan.dryRun, true);
    assert.equal(plan.job, undefined);
    assert.ok(plan.plan.launcher.startsWith(paths.home));
    const start = () => send("POST", "/api/setup/run", { ...opts, confirm: true });
    const first = await start();
    const second = await start();
    assert.equal((await send("POST", "/api/setup/run", { ...opts, clients: true, client: "zed", confirm: true })).status, 409);
    assert.equal(first.status, 202);
    assert.equal(second.status, 200);
    const { job } = await json<{ job: JobStatus }>(first);
    const duplicate = await json<{ job: JobStatus; alreadyRunning: boolean }>(second);
    assert.equal(duplicate.alreadyRunning, true);
    assert.equal(duplicate.job.id, job.id);
    assert.equal(job.kind, "setup_tool");
    assert.equal(job.projectId, "setup");
    const done = await ctx.jobs.wait(job.id, 30_000);
    assert.equal(done.progressPct, 100);
    assert.equal(done.status, "succeeded", done.error);
    assert.equal((done.result as { basicVerified: boolean }).basicVerified, false);
  });

  test("doctor report with groups, encoders, clients and prompt", async () => {
    const r = await json<{
      tools: Array<{ id: string; status: string; unlocks: string; group: string }>;
      groups: Array<{ id: string; title: string; tools: string[] }>;
      categories: unknown[];
      encoders: unknown[];
      clients: unknown[];
      setupPrompt: string;
      computeTips: Record<string, string>;
      recommended: { ids: string[] };
    }>(await req("/api/setup/tools"));
    assert.deepEqual(r.groups.map((g) => g.title), ["Core", "Speech and audio", "Motion and 3D", "Framing and sources"]);
    assert.equal(r.categories.length, 4);
    assert.equal(r.clients.length, CLIENT_IDS.length);
    assert.ok(r.tools.every((t) => t.unlocks.length > 0));
    assert.ok(r.tools.find((t) => t.id === "hw-encoders"));
    assert.ok(Array.isArray(r.encoders));
    assert.match(r.setupPrompt, /doctor/);
    assert.ok(r.recommended.ids.includes("ffmpeg"));
    const one = await json<{ tool: { id: string; status: string } }>(await req("/api/setup/tools/ffprobe"));
    assert.equal(one.tool.id, "ffprobe");
    assert.equal((await req("/api/setup/tools/not-a-tool")).status, 404);
  });

  test("install is a dry run unless confirmed", async () => {
    const plan = await json<{ ok: boolean; dryRun: boolean; commandLines: string[]; job?: unknown }>(
      await send("POST", "/api/setup/tools/whisperx/install", {}),
    );
    assert.equal(plan.dryRun, true);
    assert.equal(plan.job, undefined);
    assert.ok(Array.isArray(plan.commandLines));
    const ready = await json<{ skipped?: boolean; message: string; commandLines: string[] }>(
      await send("POST", "/api/setup/tools/python3/install", {}));
    assert.equal(ready.skipped, true);
    assert.match(ready.message, /already installed/);
    assert.deepEqual(ready.commandLines, []);
    const big = await json<{ manual?: boolean; downloadUrl?: string }>(await send("POST", "/api/setup/tools/blender/install", { method: "download" }));
    assert.equal(big.manual, true);
    assert.match(big.downloadUrl ?? "", /blender\.org/);
    assert.equal((await send("POST", "/api/setup/tools/bad.id/install", {})).status, 400);
    assert.equal((await send("POST", "/api/setup/tools/ffmpeg/install", { method: "teleport" })).status, 400);
    const unknown = await send("POST", "/api/setup/tools/not-a-tool/install", { confirm: true });
    assert.equal(unknown.status, 202);
    const done = await ctx.jobs.wait((await json<{ job: JobStatus }>(unknown)).job.id, 30_000);
    assert.equal(done.status, "failed");
    assert.match(done.error ?? "", /Unknown tool/);
  });

  test("clients, connect dry run, prompt and agents", async () => {
    const clients = await json<{ clients: Array<{ id: string }> }>(await req("/api/setup/clients"));
    assert.equal(clients.clients.length, CLIENT_IDS.length);
    const dry = await json<{ ok: boolean; dryRun: boolean; configPath: string }>(await send("POST", "/api/setup/clients/vscode/connect", { dryRun: true }));
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(dry.configPath), false);
    const prompt = await json<{ prompt: string }>(await req("/api/setup/prompt"));
    assert.match(prompt.prompt, /vibe-edit|cli\.js/);
    const agents = await json<{ agents: unknown[]; clients: unknown[] }>(await req("/api/setup/agents"));
    assert.equal(agents.agents.length, 6);
    assert.equal(agents.clients.length, CLIENT_IDS.length);
  });

  test("scaffold every template; render needs a manifest", async () => {
    for (const template of ["html", "threejs", "blender", "hyperframes", "remotion"]) {
      const res = await send("POST", "/api/setup/scaffold", { template, outDir: path.join(tmp, "starters", template) });
      assert.equal(res.status, 201);
      const sc = await json<{ ok: boolean; files: string[] }>(res);
      assert.equal(sc.ok, true);
      assert.ok(existsSync(path.join(tmp, "starters", template, "vibe-starter.json")));
    }
    assert.equal((await send("POST", "/api/setup/starters/render", { dir: path.join(tmp, "nowhere") })).status, 400);
  });

  // Rendering an HTML plate needs Playwright with Chromium; skipped when this machine has neither.
  const canRenderHtml = (() => {
    const repoRoot = resolvePaths().repoRoot;
    const r = spawnSync(defaultPython(), ["-m", "engine.setup_tools", "check", "--tool", "playwright"], { cwd: repoRoot, env: { ...process.env, PYTHONPATH: repoRoot } });
    try {
      return (JSON.parse(r.stdout.toString().trim().split("\n").pop() ?? "{}") as { status?: string }).status === "ok";
    } catch {
      return false;
    }
  })();

  test("an HTML starter renders a 3 second plate that imports into a project and composes", { skip: !canRenderHtml && "Playwright with Chromium is not installed" }, async () => {
    const clip = path.join(tmp, "talk.mp4");
    const ff = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=4",
      "-f", "lavfi", "-i", "sine=frequency=220:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
    assert.equal(ff.status, 0, ff.stderr.toString());
    const created = await json<{ project: { id: string } }>(await send("POST", "/api/projects", { name: "Plate", sourceVideoPath: clip }));
    const projectId = created.project.id;
    const res = await send("POST", "/api/setup/scaffold", { template: "html", outDir: path.join(tmp, "plate-html"), render: true, projectId });
    assert.equal(res.status, 202);
    const done = await ctx.jobs.wait((await json<{ job: JobStatus }>(res)).job.id, 240_000);
    assert.equal(done.status, "succeeded", done.error);
    const result = done.result as { ok: boolean; durationSec: number; alpha: boolean; importedPath: string };
    assert.equal(result.ok, true);
    assert.ok(Math.abs(result.durationSec - 3) <= 0.25);
    assert.equal(result.alpha, true);
    assert.ok(result.importedPath.includes(path.join(projectId, "exports")));
    const pip = await json<{ job: JobStatus }>(await send("POST", `/api/projects/${projectId}/ops/pip`, { overlayPath: result.importedPath, layout: "corner_br" }));
    const composed = await ctx.jobs.wait(pip.job.id, 240_000);
    assert.equal(composed.status, "succeeded", composed.error);
  });
});
