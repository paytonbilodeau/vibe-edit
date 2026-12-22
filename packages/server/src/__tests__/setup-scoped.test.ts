import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { CLIENT_IDS, connectClients, mcpCommand, repairClients, setupClients } from "../setup-clients.js";
import { verifiesSpeech } from "../setup-sample.js";
import { fullSetupPlan } from "../wf-setup.js";

const env = { platform: "linux" as const, envPath: "", env: {} };

function sandbox(t: TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-scoped-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = path.join(root, "home");
  const p = resolvePaths({ userHome: home, home: path.join(root, "library") });
  const cursor = path.join(home, ".cursor", "mcp.json");
  const codex = path.join(home, ".codex", "config.toml");
  mkdirSync(path.dirname(cursor), { recursive: true });
  mkdirSync(path.dirname(codex), { recursive: true });
  writeFileSync(cursor, '{"mcpServers":{"other":{"command":"preserve"}}}\n');
  writeFileSync(codex, '# keep this comment\n');
  const cli = (...args: string[]) => spawnSync(process.execPath, [p.cliPath, ...args], {
    encoding: "utf8", timeout: 30_000, env: {
      ...process.env, HOME: home, USERPROFILE: home, VIBE_EDIT_HOME: p.home, VIBE_EDIT_USER_HOME: home,
      VIBE_EDIT_APP_DATA: path.join(root, "data"), CODEX_HOME: "", XDG_CONFIG_HOME: "", GROK_HOME: "",
      APPDATA: "", LOCALAPPDATA: "", CLAUDE_CONFIG_DIR: "", COPILOT_HOME: "",
      VIBE_EDIT_TRANSCRIBER: "command", VIBE_EDIT_TRANSCRIBER_COMMAND: 'python3 -c "raise SystemExit(1)"',
      HF_HOME: path.join(root, "hf"), HF_HUB_CACHE: "", HF_HUB_OFFLINE: "1",
    },
  });
  return { p, root, home, cursor, codex, cli };
}

test("CLI-only setup verifies an offline sound cut without touching an installed client or running its transcriber", (t) => {
  const { p, home, root, cli } = sandbox(t);
  const dry = cli("setup", "--basic", "--json");
  assert.equal(dry.status, 0, dry.stderr);
  const { plan } = JSON.parse(dry.stdout);
  assert.equal(plan.client, "cli");
  assert.equal(plan.installs.toolId, "ffmpeg");
  assert.equal(plan.speechModel, null);
  assert.equal(plan.launcherChange, false);
  assert.deepEqual([plan.clients, plan.skills.names, plan.skills.dirs], [[], [], []]);
  assert.equal(existsSync(p.home), false);
  const run = cli("setup", "--basic", "--skip-installs", "--confirm", "--json");
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const r = JSON.parse(run.stdout);
  assert.deepEqual([r.mode, r.client, r.ok, r.basicReady, r.basicVerified, r.speechVerified],
    ["basic", "cli", true, true, true, false]);
  assert.deepEqual([r.connect, r.skills, r.launcher], [null, null, null]);
  assert.equal(r.sample.transcriber, "acoustic");
  assert.ok(r.sample.cuts > 0 && r.sample.inputSec > r.sample.outputSec && r.sample.outputSec > 0);
  assert.ok(existsSync(r.sample.outputPath));
  assert.deepEqual(readdirSync(path.join(home, ".codex")), ["config.toml"]);
  assert.deepEqual(readdirSync(path.join(home, ".cursor")), ["mcp.json"]);
  for (const file of [plan.launcher, path.join(home, ".agents"), path.join(root, "hf")]) assert.equal(existsSync(file), false);
  const doctor = cli("doctor", "--basic", "--json");
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).summary.speechVerified, false);
});

test("a single opt-in previews and writes the same config and skills, keeping user changes on retry", async (t) => {
  const { p, home, cursor, codex } = sandbox(t);
  const original = readFileSync(cursor);
  const opts = { env, client: "cursor", installs: false, basic: true };
  const plan = await fullSetupPlan(p, opts);
  assert.deepEqual(plan.clients.map((c) => c.configPath), [cursor]);
  assert.deepEqual(plan.skills.dirs, [path.join(home, ".cursor", "skills")]);
  assert.deepEqual(readFileSync(cursor), original);
  assert.equal(existsSync(plan.skills.dirs[0]), false);
  const first = await setupClients("cursor", p, { env });
  assert.equal(first.connect?.ok, true);
  assert.deepEqual(first.skills?.paths, plan.skills.dirs);
  assert.deepEqual(readFileSync(first.connect!.results.cursor.backupPath!), original);
  assert.equal(JSON.parse(readFileSync(cursor, "utf8")).mcpServers.other.command, "preserve");
  const file = path.join(plan.skills.dirs[0], "vibe-edit", "SKILL.md");
  writeFileSync(file, "local edit");
  const preview = await fullSetupPlan(p, opts);
  assert.equal(preview.clients[0].current, true);
  assert.deepEqual(preview.skills.results[0].kept, ["vibe-edit"]);
  const again = await setupClients("cursor", p, { env });
  assert.equal(again.connect?.results.cursor.changed, false);
  assert.equal(again.connect?.launcher?.changed, false);
  assert.equal(readFileSync(file, "utf8"), "local edit");
  assert.equal(readFileSync(codex, "utf8"), "# keep this comment\n");
  assert.equal(existsSync(path.join(home, ".agents")), false);
});

test("the CLI rejects ambiguous targets and preserves disabled or customized entries", (t) => {
  const { p, cli, cursor, home } = sandbox(t);
  for (const args of [["--client", "wrong"], ["--client", "all", "--client", "cursor"], ["--client", "cursor", "--skip-clients"]]) {
    const run = cli("setup", "--basic", "--confirm", ...args);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /Unknown client|Choose/);
  }
  assert.equal(existsSync(p.home), false);
  for (const entry of [{ command: "custom" }, { command: "custom", enabled: false }]) {
    const original = JSON.stringify({ mcpServers: { "vibe-edit": entry } });
    writeFileSync(cursor, original);
    const run = cli("setup", "--client", "cursor", "--basic", "--skip-sample", "--skip-installs", "--confirm", "--json");
    assert.equal(run.status, 1, run.stderr);
    const r = JSON.parse(run.stdout);
    assert.equal(r.ok, false);
    assert.match(r.message, /disabled|customized/);
    assert.equal(readFileSync(cursor, "utf8"), original);
    assert.equal(existsSync(path.join(home, ".cursor", "skills")), false);
  }
});

test("direct CLI commands keep custom settings and offer the CLI without installing skills", (t) => {
  const { cli, cursor, codex } = sandbox(t);
  const before = '{"mcpServers":{"vibe-edit":{"command":"custom","args":["private-argument"]}}}\n';
  writeFileSync(cursor, before);
  for (const args of [["setup-mcp", "--client", "cursor"], ["connect", "cursor"], ["repair-mcp", "--client", "cursor"]]) {
    const result = cli(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /customized/);
    assert.match(result.stdout, /--client cli/);
    assert.match(result.stdout, /tool vibe_status/);
    assert.doesNotMatch(result.stdout, /private-argument|add this entry|Restart/);
    assert.equal(readFileSync(cursor, "utf8"), before);
    assert.deepEqual(readdirSync(path.dirname(cursor)), ["mcp.json"]);
    assert.equal(readFileSync(codex, "utf8"), "# keep this comment\n");
  }
});

test("HTTP connect, agent connect, repair and confirmed setup preserve the same disabled TOML entry", async (t) => {
  const { p, codex, home } = sandbox(t);
  const ctx = createContext(p, 4988);
  const app = createApp(ctx);
  const cmd = mcpCommand(p);
  const before = `[mcp_servers.vibe-edit]\ncommand = ${JSON.stringify(cmd.command)}\nargs = ${JSON.stringify(cmd.args)}\ndisabled = true\n`;
  writeFileSync(codex, before);
  for (const route of ["clients/codex/connect", "agents/codex/connect-mcp", "clients/repair", "run"]) {
    const body = route === "run" ? { basic: true, client: "codex", installs: false, sample: false, confirm: true }
      : route === "clients/repair" ? { target: "codex" } : {};
    const response = await app.request(`/api/setup/${route}`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(response.status, route === "run" ? 202 : 200);
    const data = await response.json() as { job?: { id: string }; ok: boolean };
    const result = data.job ? (await ctx.jobs.wait(data.job.id, 30_000)).result as { ok: boolean } : data;
    assert.equal(result.ok, false, route);
    assert.match(JSON.stringify(result), /disabled/);
    assert.match(JSON.stringify(result), /--client cli/);
    assert.equal(readFileSync(codex, "utf8"), before);
    assert.deepEqual(readdirSync(path.dirname(codex)), ["config.toml"]);
    assert.equal(existsSync(path.join(home, ".agents")), false);
  }
});

test("bulk connect and repair distinguish a real legacy command from a custom one", async (t) => {
  const { p, cursor, codex } = sandbox(t);
  const custom = JSON.stringify({ mcpServers: { "vibe-edit": { command: "node", args: ["/other/packages/server/dist/cli.js", "mcp"] } } });
  writeFileSync(cursor, custom);
  writeFileSync(codex, `[mcp_servers.vibe-edit]\ncommand = "node"\nargs = ${JSON.stringify([p.cliPath, "mcp"])}\n`);
  const preview = await repairClients(p, { env, dryRun: true });
  assert.equal(preview.repaired.cursor.ok, false);
  assert.equal(preview.repaired.codex.ok, true);
  const result = await connectClients("detected", p, { env, skills: false });
  assert.ok("results" in result);
  assert.equal(result.results.cursor.ok, false);
  assert.equal(result.results.codex.ok, true);
  assert.equal(readFileSync(cursor, "utf8"), custom);
  assert.ok(readFileSync(codex, "utf8").includes(JSON.stringify(mcpCommand(p, env.platform).command)));
});

test("OpenCode keeps a disabled flat entry even when the nested server map exists", async (t) => {
  const { p, home } = sandbox(t);
  const file = path.join(home, ".config", "opencode", "opencode.jsonc");
  const before = '// local preferences\n{"mcp":{"servers":{},"vibe-edit":{"type":"local","command":["custom"],"enabled":false}}}';
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, before);
  const { connect, skills } = await setupClients("opencode", p, { env });
  assert.equal(connect?.ok, false);
  assert.match(connect!.message, /disabled/);
  assert.equal(skills, null);
  assert.equal(readFileSync(file, "utf8"), before);
  const conflict = before.replace('"servers":{}', '"servers":{"vibe-edit":{"command":["other"]}}');
  writeFileSync(file, conflict);
  assert.equal((await connectClients("opencode", p, { env })).ok, false);
  assert.equal(readFileSync(file, "utf8"), conflict);
});

test("a safe OpenCode migration changes only the Node command, preserving comments and private options", async (t) => {
  const { p, home } = sandbox(t);
  const file = path.join(home, ".config", "opencode", "opencode.jsonc");
  const old = JSON.stringify(["node", p.cliPath, "mcp"]);
  const before = `{"mcp":{"vibe-edit":{"type":"local","command":${old}, /* keep */ "environment":{"KEY":"local-value"}}}}`;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, before);
  const res = await repairClients(p, { env, target: "opencode" });
  assert.equal(res.ok, true, res.message);
  assert.doesNotMatch(JSON.stringify(res), /local-value/);
  const after = readFileSync(file, "utf8");
  assert.ok(after.includes(mcpCommand(p, env.platform).command));
  assert.ok(after.includes('/* keep */ "environment":{"KEY":"local-value"}'));
  assert.equal(readFileSync(res.repaired.opencode.backupPath!, "utf8"), before);
});

test("a registered launcher can be refreshed without normalizing custom options or formatting", async (t) => {
  const { p, cursor } = sandbox(t);
  const before = JSON.stringify({ mcpServers: { "vibe-edit": { ...mcpCommand(p, env.platform), timeout: 120 } } });
  writeFileSync(cursor, before);
  const result = await connectClients("cursor", p, { env, skills: false });
  assert.equal(result.ok, true);
  assert.equal(result.launcher?.changed, true);
  assert.ok(existsSync(result.launcher!.path));
  assert.equal(readFileSync(cursor, "utf8"), before);
  assert.deepEqual(readdirSync(path.dirname(cursor)), ["mcp.json"]);
});

test("setup, direct connect and repair do not bypass a disabled legacy integration", async (t) => {
  const { p, home } = sandbox(t);
  const legacy = path.join(home, ".codeium", "windsurf", "mcp_config.json");
  const original = '{"mcpServers":{"vibe-edit":{"command":"custom","disabled":true}}}';
  mkdirSync(path.dirname(legacy), { recursive: true });
  writeFileSync(legacy, original);
  for (const dryRun of [true, false]) {
    const { connect, skills } = await setupClients("windsurf", p, { env, dryRun });
    assert.equal(connect?.ok, false);
    assert.match(connect!.message, /disabled/);
    assert.equal(skills, null);
    const direct = await connectClients("windsurf", p, { env, dryRun });
    assert.equal(direct.ok, false);
    assert.match(direct.message, /disabled/);
    const repair = await repairClients(p, { env, dryRun, target: "windsurf" });
    assert.equal(repair.ok, false);
    assert.match(repair.repaired.windsurf.message, /disabled/);
    assert.equal(existsSync(connect!.results.windsurf.configPath!), false);
    assert.equal(readFileSync(legacy, "utf8"), original);
  }
});

test("unscoped connection, repair and skills commands make no writes", (t) => {
  const { p, cli, cursor, home } = sandbox(t);
  const before = '{"mcpServers":{"vibe-edit":{"command":"custom","enabled":false}}}';
  writeFileSync(cursor, before);
  for (const args of [["setup-mcp"], ["setup-mcp", "--repair"]]) {
    const result = cli(...args, "--json");
    assert.equal(result.status, args.includes("--repair") ? 1 : 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).dryRun, true);
  }
  assert.match(cli("install-skills", "all").stderr, /--target/);
  assert.equal(readFileSync(cursor, "utf8"), before);
  assert.equal(existsSync(path.join(home, ".agents")), false);
  assert.equal(existsSync(p.home), false);
});

test("detected and all are distinct opt-ins, and a client without a skills directory gets no fallback", async (t) => {
  const { p } = sandbox(t);
  const plan = (client: string, skills = true) => fullSetupPlan(p, { client, env, skills, basic: true, installs: false });
  assert.deepEqual((await plan("detected")).clients.map((r) => r.id).sort(), ["codex", "cursor"]);
  assert.deepEqual((await plan("all")).clients.map((r) => r.id), CLIENT_IDS);
  assert.deepEqual((await plan("zed")).skills.dirs, []);
  assert.deepEqual((await plan("cursor", false)).skills.dirs, []);
  const missing = await plan("gemini");
  assert.equal(missing.clients[0].id, "gemini");
  assert.equal(existsSync(missing.clients[0].configPath), false);
  assert.equal(existsSync(p.home), false);
});

test("HTTP rejects unknown targets before a job and does not expand a CLI-only preview", async (t) => {
  const { p, cursor } = sandbox(t);
  const app = createApp(createContext(p, 4988));
  const send = (fields: object) => app.request("/api/setup/run", {
    method: "POST", body: JSON.stringify({ installs: false, basic: true, ...fields }),
  });
  assert.equal((await send({ client: "unknown", confirm: true })).status, 400);
  assert.equal((await send({ clients: false, client: "all", confirm: true })).status, 400);
  const none = await (await send({ clients: true })).json() as { plan: { clients: unknown[] } };
  assert.deepEqual(none.plan.clients, []);
  const one = await (await send({ client: "cursor", skills: false })).json() as { plan: { clients: { configPath: string }[] } };
  assert.deepEqual(one.plan.clients.map((c) => c.configPath), [cursor]);
});

test("speech requires words from the actual sample and a fresh speech run", () => {
  const words = ["Watch", "happens", "talking.", "hear", "word!"].map((word, start) => ({ word, start, end: start + 1 }));
  const result = { words, transcriber: "faster-whisper" };
  assert.equal(verifiesSpeech(result), true);
  assert.equal(verifiesSpeech({ ...result, transcriptCached: true }), false);
  assert.equal(verifiesSpeech({ ...result, transcriber: "acoustic" }), false);
  assert.equal(verifiesSpeech({ ...result, words: [] }), false);
  assert.equal(verifiesSpeech({ ...result, words: words.map((w) => ({ ...w, word: "noise" })) }), false);
});

test("a failed full sample preserves basic readiness and never reports speech success", (t) => {
  const { cli } = sandbox(t);
  // A missing or broken recognizer must not pass just because the prerequisites were detected.
  const run = cli("setup", "--skip-installs", "--confirm", "--json");
  assert.equal(run.status, 1, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.ok, false);
  assert.equal(result.speechVerified, false);
  assert.equal(result.basicReady, true);
  assert.equal(result.engineReady, false);
  assert.match(result.message, /Fix:/);
});
