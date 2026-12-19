import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, promises as fsp, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { runEngine, treeKillCommand } from "../engine.js";
import { launcherEntry } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { connectClient, listClients, repairClients } from "../setup-clients.js";
import { upsertTomlTable } from "../setup-config-edit.js";
import { CORE_SKILLS, installSkillSet } from "../skills-install.js";
import { prepareSkillUpgrade } from "./skill-upgrade-fixture.js";
import * as SW from "../wf-setup.js";

/**
 * Setup must never lose a user's settings: client config repair, TOML edits, private values in results, the
 * repair scope, cancellation, skill upgrades, honest results and the CLI entry points. Every test runs in a
 * throwaway home with injected file errors; no real client config, installed app or network is used.
 */

let tmp: string;
let base: Paths;
const posix = process.platform !== "win32";
const LINUX = { platform: "linux" as const, envPath: "" };
const CELLAR = "/opt/homebrew/Cellar/node/26.14.0_2/bin/node";

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-setup-safety-"));
  base = resolvePaths({ home: path.join(tmp, "lib"), userHome: path.join(tmp, "home") });
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let n = 0;
/** A fresh library and user home for one test. */
function sandbox(): Paths {
  n++;
  const p = { ...base, home: path.join(tmp, `lib-${n}`), userHome: path.join(tmp, `home-${n}`) };
  mkdirSync(p.userHome, { recursive: true });
  return p;
}

function write(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const backups = (file: string) => readdirSync(path.dirname(file)).filter((f) => f.startsWith(`${path.basename(file)}.vibe-edit-backup-`));

/** Swap one fs.promises method for the length of `fn`. */
async function patched<K extends keyof typeof fsp>(name: K, impl: (typeof fsp)[K], fn: () => Promise<void>): Promise<void> {
  const orig = fsp[name];
  (fsp as Record<string, unknown>)[name] = impl;
  try {
    await fn();
  } finally {
    (fsp as Record<string, unknown>)[name] = orig;
  }
}

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

/** Parse TOML with Python's tomllib to prove a file is valid. */
function tomlParse(text: string): Record<string, unknown> {
  const r = spawnSync("python3", ["-c", "import sys, json, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))"], { input: text });
  if (r.status !== 0) throw new Error(`invalid TOML: ${r.stderr.toString()}`);
  return JSON.parse(r.stdout.toString()) as Record<string, unknown>;
}

function cursorFile(p: Paths, servers: Record<string, unknown>): string {
  return write(path.join(p.userHome, ".cursor", "mcp.json"), `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
}

describe("client repair keeps user settings", () => {
  test("a read error other than a missing file stops the repair and changes nothing", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const original = readFileSync(file);
    const real = fsp.readFile;
    let reads = 0;
    await patched("readFile", (async (f: unknown, ...rest: unknown[]) => {
      if (String(f) === file && ++reads >= 2) throw errno("EIO");
      return (real as (...a: unknown[]) => Promise<unknown>)(f, ...rest);
    }) as typeof fsp.readFile, async () => {
      const res = await repairClients(p, { env: LINUX });
      assert.equal(res.ok, false, res.message);
      assert.match(JSON.stringify(res), /EIO/);
    });
    assert.ok(reads >= 2, "the file was read twice");
    assert.deepEqual(readFileSync(file), original, "the file is unchanged");
    assert.deepEqual(backups(file), [], "no backup of an empty read");
  });

  test("a file that cannot be read is reported in the status, not treated as empty", async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const real = fsp.readFile;
    await patched("readFile", (async (f: unknown, ...rest: unknown[]) => {
      if (String(f) === file) throw errno("EACCES");
      return (real as (...a: unknown[]) => Promise<unknown>)(f, ...rest);
    }) as typeof fsp.readFile, async () => {
      const st = (await listClients(p, LINUX)).find((c) => c.id === "cursor")!;
      assert.match(st.configError ?? "", /EACCES/);
      const res = await connectClient("cursor", p, { skills: false, env: LINUX });
      assert.equal(res.ok, false);
      assert.match(res.message, /Nothing was changed/);
    });
    assert.match(readFileSync(file, "utf8"), new RegExp(CELLAR.replace(/[/.]/g, "\\$&")));
  });

  test("a server another program adds during the repair is kept, and the backup holds the exact bytes", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const real = fsp.writeFile;
    let raced = false;
    let added = "";
    await patched("writeFile", (async (f: unknown, data: unknown, ...rest: unknown[]) => {
      const name = path.basename(String(f));
      if (!raced && name.startsWith(".mcp.json.vibe-edit-") && name.endsWith(".tmp")) {
        raced = true;
        const doc = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
        doc.mcpServers.added = { command: "/usr/bin/false", args: [] };
        added = `${JSON.stringify(doc, null, 2)}\n`;
        writeFileSync(file, added);
      }
      return (real as (...a: unknown[]) => Promise<unknown>)(f, data, ...rest);
    }) as typeof fsp.writeFile, async () => {
      const res = await repairClients(p, { env: LINUX });
      assert.equal(res.ok, true, res.message);
      const cursor = res.repaired.cursor;
      assert.ok(cursor?.backupPath, "backed up");
      assert.equal(readFileSync(cursor.backupPath!, "utf8"), added, "the backup holds the bytes the repair changed");
    });
    assert.ok(raced);
    const doc = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, { command: string }> };
    assert.deepEqual(Object.keys(doc.mcpServers).sort(), ["added", "other", "vibe-edit"]);
    assert.equal(doc.mcpServers["vibe-edit"].command, launcherEntry(p).command);
    assert.equal(backups(file).length, 1, "a backup that was never used is removed");
  });

  test("an entry removed after the check is not added back by a repair", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const without = `${JSON.stringify({ mcpServers: { other: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`;
    const real = fsp.readFile;
    let reads = 0;
    await patched("readFile", (async (f: unknown, ...rest: unknown[]) => {
      const out = await (real as (...a: unknown[]) => Promise<unknown>)(f, ...rest);
      if (String(f) === file && ++reads === 1) writeFileSync(file, without);
      return out;
    }) as typeof fsp.readFile, async () => {
      const res = await repairClients(p, { env: LINUX });
      assert.equal(res.repaired.cursor?.ok, false);
      assert.match(res.repaired.cursor!.message, /no longer has a vibe-edit entry/);
    });
    assert.equal(readFileSync(file, "utf8"), without);
  });

  test("connections to one file run one at a time", async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const results = await Promise.all([1, 2, 3].map(() => connectClient("cursor", p, { skills: false, env: LINUX, launcher: false })));
    assert.deepEqual(results.map((r) => r.ok), [true, true, true]);
    assert.deepEqual(results.map((r) => r.action).sort(), ["unchanged", "unchanged", "update"]);
    assert.equal(backups(file).length, 1);
  });
});

describe("TOML repair", () => {
  const entry = { command: "/launcher", args: ["mcp"] };

  test("a quoted key is replaced, not duplicated", () => {
    const src = `[mcp_servers.vibe-edit]\n"command" = "old"\nargs = ["x"]\n`;
    const r = upsertTomlTable(src, "mcp_servers", "vibe-edit", entry);
    const ours = (tomlParse(r.text).mcp_servers as Record<string, Record<string, unknown>>)["vibe-edit"];
    assert.deepEqual(ours, { command: "/launcher", args: ["mcp"] });
  });

  test("a comment inside a multi-line args array keeps the lines after it", () => {
    const src = `[mcp_servers.vibe-edit]\ncommand = "old"\nargs = [\n  "a", # first\n  "b",\n]\nstartup_timeout_sec = 30\n\n[other]\nx = 1\n`;
    const r = upsertTomlTable(src, "mcp_servers", "vibe-edit", entry);
    const parsed = tomlParse(r.text);
    assert.deepEqual((parsed.mcp_servers as Record<string, unknown>)["vibe-edit"], { command: "/launcher", args: ["mcp"], startup_timeout_sec: 30 });
    assert.deepEqual(parsed.other, { x: 1 });
  });

  test("text that only looks like our table inside a string is left alone", () => {
    const src = `notes = """\n[mcp_servers.vibe-edit]\ncommand = "fake"\n"""\n\n[mcp_servers.vibe-edit]\ncommand = "old"\nargs = []\n`;
    const r = upsertTomlTable(src, "mcp_servers", "vibe-edit", entry);
    const parsed = tomlParse(r.text);
    assert.equal(parsed.notes, `[mcp_servers.vibe-edit]\ncommand = "fake"\n`);
    assert.deepEqual((parsed.mcp_servers as Record<string, unknown>)["vibe-edit"], entry);
  });

  test("forms it cannot edit safely are refused and the file is untouched", async () => {
    assert.throws(() => upsertTomlTable(`[mcp_servers]\nvibe-edit.command = "x"\n`, "mcp_servers", "vibe-edit", entry), /cannot|defined/);
    assert.throws(() => upsertTomlTable(`a = 1\na = 2\n`, "mcp_servers", "vibe-edit", entry), /line 2/);
    const p = sandbox();
    const codex = write(path.join(p.userHome, ".codex", "config.toml"), `[mcp_servers]\nvibe-edit.command = "${CELLAR}"\n`);
    const res = await connectClient("codex", p, { skills: false, env: LINUX, launcher: false });
    assert.equal(res.ok, false);
    assert.match(res.message, /Nothing was changed/);
    assert.equal(readFileSync(codex, "utf8"), `[mcp_servers]\nvibe-edit.command = "${CELLAR}"\n`);
  });

  test("codex setup adds missing timeouts once and respects custom limits", async () => {
    const p = sandbox();
    const opts = { skills: false, env: LINUX, launcher: false };
    const file = path.join(p.userHome, ".codex", "config.toml");
    assert.equal((await connectClient("codex", p, opts)).ok, true);
    const fresh = readFileSync(file, "utf8");
    assert.match(fresh, /tool_timeout_sec = 300/);
    assert.match(fresh, /startup_timeout_sec = 60/);
    const custom = fresh.replace("= 300", "= 450 # custom").replace("= 60", "= 90");
    writeFileSync(file, custom);
    assert.equal((await connectClient("codex", p, opts)).ok, true);
    assert.equal(readFileSync(file, "utf8"), custom);
    assert.equal((await connectClient("grok", p, opts)).ok, true);
    assert.doesNotMatch(readFileSync(path.join(p.userHome, ".grok", "config.toml"), "utf8"), /timeout_sec/);
  });

  test("a codex repair keeps every unrelated key", async () => {
    const p = sandbox();
    const text = `# mine\nmodel = "x"\n\n[mcp_servers.vibe-edit]\n"command" = "${CELLAR}"\nargs = [\n  "${p.cliPath}", # cli\n  "mcp",\n]\nstartup_timeout_sec = 30\n\n[mcp_servers.vibe-edit.env]\nKEY = "v"\n\n[profiles.fast]\nmodel = "mini"\n`;
    const codex = write(path.join(p.userHome, ".codex", "config.toml"), text);
    const res = await repairClients(p, { env: LINUX });
    assert.equal(res.ok, true, res.message);
    const parsed = tomlParse(readFileSync(codex, "utf8"));
    const launcher = launcherEntry(p);
    assert.deepEqual((parsed.mcp_servers as Record<string, unknown>)["vibe-edit"], { ...launcher, startup_timeout_sec: 30, tool_timeout_sec: 300, env: { KEY: "v" } });
    assert.deepEqual(parsed.profiles, { fast: { model: "mini" } });
    assert.equal(parsed.model, "x");
  });
});

describe("results never carry private values", () => {
  test("repair and connect results hold only the generated command, not env values or other keys", async () => {
    const p = sandbox();
    const SECRET = "sentinel-value-7f3a";
    cursorFile(p, { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"], env: { TOKEN: SECRET }, headers: { auth: SECRET } } });
    const dry = await repairClients(p, { dryRun: true, env: LINUX });
    assert.ok(dry.repaired.cursor, "cursor needs a repair");
    assert.doesNotMatch(JSON.stringify(dry), new RegExp(SECRET));
    const res = await repairClients(p, { env: LINUX });
    assert.doesNotMatch(JSON.stringify(res), new RegExp(SECRET));
    const again = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false, dryRun: true });
    assert.doesNotMatch(JSON.stringify(again), new RegExp(SECRET));
    const onDisk = JSON.parse(readFileSync(path.join(p.userHome, ".cursor", "mcp.json"), "utf8")) as { mcpServers: Record<string, { env: unknown }> };
    assert.deepEqual(onDisk.mcpServers["vibe-edit"].env, { TOKEN: SECRET }, "the user's values stay on disk");
  });
});

describe("repair scope", () => {
  async function staleTwo(p: Paths) {
    const cursor = cursorFile(p, { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const codex = write(path.join(p.userHome, ".codex", "config.toml"), `[mcp_servers.vibe-edit]\ncommand = "${CELLAR}"\nargs = ["${p.cliPath}", "mcp"]\n`);
    return { cursor, codex, codexText: readFileSync(codex, "utf8") };
  }

  test("a named client limits the repair to that client", async () => {
    const p = sandbox();
    const { cursor, codex, codexText } = await staleTwo(p);
    const dry = await repairClients(p, { dryRun: true, env: LINUX, target: "cursor" });
    assert.deepEqual(Object.keys(dry.repaired), ["cursor"]);
    const res = await repairClients(p, { env: LINUX, target: "cursor" });
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(Object.keys(res.repaired), ["cursor"]);
    assert.equal(readFileSync(codex, "utf8"), codexText, "the other client's file is untouched");
    assert.deepEqual(backups(codex), []);
    assert.equal(backups(cursor).length, 1);
    await assert.rejects(repairClients(p, { env: LINUX, target: "nope" }), /Unknown client nope/);
  });

  test("the repair route and the CLI pass the client through", async () => {
    const { createApp, createContext } = await import("../app.js");
    const p = sandbox();
    const { codex, codexText } = await staleTwo(p);
    const app = createApp(createContext(p, 4997));
    const r = await app.request("/api/setup/clients/repair", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target: "cursor" }),
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { repaired: Record<string, unknown> };
    assert.deepEqual(Object.keys(body.repaired), ["cursor"]);
    assert.equal(readFileSync(codex, "utf8"), codexText);
    const bad = await app.request("/api/setup/clients/repair", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target: "nope" }),
    });
    assert.equal(bad.status, 400);

    const q = sandbox();
    const two = await staleTwo(q);
    const { EXTENSION_COMMANDS } = await import("../cli-ext.js");
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await EXTENSION_COMMANDS["setup-mcp"].run(["--client", "cursor", "--repair", "--json"],
        { paths: q, asJson: true, api: async () => { throw new Error("unused"); } });
    } finally {
      console.log = log;
    }
    assert.deepEqual(Object.keys((JSON.parse(lines.join("\n")) as { repaired: object }).repaired), ["cursor"]);
    assert.equal(readFileSync(two.codex, "utf8"), two.codexText);
  });
});

describe("cancelled setup", () => {
  test("cancelling as setup starts connecting AI apps writes no client file and no skill", async () => {
    const p = sandbox();
    const cursor = cursorFile(p, { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const before = readFileSync(cursor);
    mkdirSync(path.join(p.userHome, ".claude"), { recursive: true });
    const ctrl = new AbortController();
    const rep = { progress: (pct: number) => void (pct >= 72 && ctrl.abort(new Error("Job cancelled"))), log: () => undefined };
    await assert.rejects(SW.runFullSetup(p, { installs: false, sample: false, env: LINUX }, rep, ctrl.signal), /cancel/i);
    assert.deepEqual(readFileSync(cursor), before);
    assert.equal(existsSync(path.join(p.userHome, ".claude", "skills")), false);
    assert.equal(existsSync(path.join(p.userHome, ".agents", "skills")), false);
  });

  test("a cancel during a config write leaves the file as it was and reports what finished", async () => {
    const p = sandbox();
    const cursor = cursorFile(p, { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } });
    const before = readFileSync(cursor);
    const ctrl = new AbortController();
    const real = fsp.writeFile;
    await patched("writeFile", (async (f: unknown, ...rest: unknown[]) => {
      if (String(f).endsWith(".tmp")) ctrl.abort(new Error("Job cancelled"));
      return (real as (...a: unknown[]) => Promise<unknown>)(f, ...rest);
    }) as typeof fsp.writeFile, async () => {
      await assert.rejects(connectClient("cursor", p, { skills: false, env: LINUX, launcher: false, signal: ctrl.signal }), /cancel/i);
    });
    assert.deepEqual(readFileSync(cursor), before);
    assert.deepEqual(readdirSync(path.dirname(cursor)).filter((f) => f.endsWith(".tmp")), [], "no temporary file left");
  });

  test("a cancel between skills stops before the next skill and names the ones installed", async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, "skills");
    const ctrl = new AbortController();
    const real = fsp.rename;
    let renames = 0;
    await patched("rename", (async (a: unknown, b: unknown) => {
      await (real as (x: unknown, y: unknown) => Promise<void>)(a, b);
      if (path.dirname(String(b)) === dir && ++renames === 2) ctrl.abort(new Error("Job cancelled"));
    }) as typeof fsp.rename, async () => {
      await assert.rejects(installSkillSet(p, dir, { signal: ctrl.signal }), (err: Error) => {
        assert.match(err.message, /cancel/i);
        assert.match(err.message, new RegExp(`${CORE_SKILLS[0]}, ${CORE_SKILLS[1]}`));
        return true;
      });
    });
    assert.deepEqual(readdirSync(dir).filter((f) => !f.startsWith(".")).sort(), [CORE_SKILLS[0], CORE_SKILLS[1]].sort());
  });
});

describe("cancelled installers", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    const st = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    return Boolean(st) && !st.startsWith("Z");
  };

  test("a cancelled setup engine gets the time it needs to stop its installers", { skip: !posix && "POSIX process groups", timeout: 30_000 }, async () => {
    const root = mkdtempSync(path.join(tmp, "engine-"));
    write(path.join(root, "engine", "__init__.py"), "");
    // Stands in for the setup engine: an installer in its own session, and a cancel that takes 3 s to stop it.
    write(path.join(root, "engine", "setup_tools.py"), [
      "import os, signal, subprocess, sys, time",
      "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'], start_new_session=True)",
      "open(sys.argv[1], 'w').write(str(child.pid))",
      "def stop(signum, frame):",
      "    time.sleep(3)",
      "    os.killpg(child.pid, signal.SIGKILL)",
      "    child.wait()",
      "    os._exit(143)",
      "signal.signal(signal.SIGTERM, stop)",
      "print('PROGRESS 1 started', file=sys.stderr, flush=True)",
      "time.sleep(60)",
    ].join("\n"));
    const pidfile = path.join(root, "installer.pid");
    const ctrl = new AbortController();
    const p = { ...base, repoRoot: root, python: "python3" };
    let installer = 0;
    try {
      await assert.rejects(runEngine(p, "setup_tools", [pidfile], (_line, prog) => {
        if (prog) ctrl.abort();
      }, {}, ctrl.signal), /cancelled/);
      installer = Number(readFileSync(pidfile, "utf8"));
      const deadline = Date.now() + 3000;
      while (alive(installer) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.equal(alive(installer), false, "the installer kept running after the cancel");
    } finally {
      if (installer && alive(installer)) process.kill(installer, "SIGKILL");
    }
  });

  test("on Windows a cancel ends the whole process tree", () => {
    assert.deepEqual(treeKillCommand(42, false, "win32"), ["taskkill", ["/PID", "42", "/T"]]);
    assert.deepEqual(treeKillCommand(42, true, "win32"), ["taskkill", ["/PID", "42", "/T", "/F"]]);
    assert.equal(treeKillCommand(42, true, "darwin"), null);
  });
});

describe("skill upgrades", () => {
  test("a failed copy keeps the installed skill and the error names the backup", async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, ".claude", "skills");
    const mine = await prepareSkillUpgrade(p, dir, "vibe-edit-captions", "my notes");
    const real = fsp.cp;
    await patched("cp", (async (src: unknown, dest: unknown, opts?: unknown) => {
      if (String(src).startsWith(p.skillsDir) && String(dest).startsWith(dir)) throw errno("ENOSPC");
      return (real as (...a: unknown[]) => Promise<void>)(src, dest, opts);
    }) as typeof fsp.cp, async () => {
      await assert.rejects(installSkillSet(p, dir, { set: "core" }), (err: Error) => {
        assert.match(err.message, /ENOSPC/);
        const saved = /saved at (\S+?)\.?(?:\s|$)/.exec(err.message)?.[1];
        assert.ok(saved && existsSync(path.join(saved, "SKILL.md")), err.message);
        assert.equal(readFileSync(path.join(saved, "SKILL.md"), "utf8"), "my notes");
        return true;
      });
    });
    assert.equal(readFileSync(mine, "utf8"), "my notes", "the installed copy is still there");
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith(".")), [], "no staging folder left");
  });

  test("a failed swap puts the installed skill back", async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, ".agents", "skills");
    const mine = await prepareSkillUpgrade(p, dir, "vibe-edit", "edited");
    const real = fsp.rename;
    await patched("rename", (async (a: unknown, b: unknown) => {
      if (String(b) === path.join(dir, "vibe-edit") && path.basename(String(a)).includes("new")) throw errno("EXDEV");
      return (real as (x: unknown, y: unknown) => Promise<void>)(a, b);
    }) as typeof fsp.rename, async () => {
      await assert.rejects(installSkillSet(p, dir, { set: "core" }), /EXDEV/);
    });
    assert.equal(readFileSync(mine, "utf8"), "edited");
  });
});

describe("honest results", () => {
  test("a switched-off entry is switched on and checked after the write", async () => {
    const p = sandbox();
    const launcher = launcherEntry(p);
    cursorFile(p, { "vibe-edit": { type: "stdio", ...launcher, enabled: false } });
    const res = await repairClients(p, { env: LINUX });
    assert.equal(res.ok, true, res.message);
    assert.ok(res.repaired.cursor?.ok);
    const st = (await listClients(p, LINUX)).find((c) => c.id === "cursor")!;
    assert.equal(st.current, true, st.problem);
  });

  test("a malformed config is reported, not called working", async () => {
    const p = sandbox();
    cursorFile(p, {});
    writeFileSync(path.join(p.userHome, ".cursor", "mcp.json"), `{"mcpServers": {"vibe-edit": `);
    const res = await repairClients(p, { env: LINUX });
    assert.equal(res.ok, false);
    assert.doesNotMatch(res.message, /already works/);
    assert.ok(res.errors?.cursor, JSON.stringify(res));
  });

  test("full setup is not ok when a client fails, even with a ready engine", { skip: !posix && "POSIX shell only" }, async () => {
    const p = sandbox();
    const python = write(path.join(p.home, "fake-python"),
      `#!/bin/sh\necho '{"summary":{"ready":true,"state":"ready"},"tools":[],"groups":[],"encoders":[],"folders":{},"recommended":{"ids":[],"missing":[]},"platform":{},"aiPrompts":{}}'\n`);
    chmodSync(python, 0o755);
    write(path.join(p.userHome, ".cursor", "mcp.json"), `{"mcpServers": {`);
    const res = await SW.runFullSetup({ ...p, python }, { installs: false, sample: false, skills: false, env: LINUX }, { progress: () => undefined, log: () => undefined });
    assert.equal(res.summary.ready, true);
    assert.equal(res.ok, false);
    assert.equal(res.engineReady, true);
    assert.match(res.message, /Cursor/);
  });
});

describe("media tool overrides", () => {
  test("an install keeps an FFprobe the user chose even when only FFprobe was set", () => {
    const dir = mkdtempSync(path.join(tmp, "tc-"));
    const ffmpeg = write(path.join(dir, "ffmpeg"), "");
    const ffprobe = write(path.join(dir, "ffprobe"), "");
    writeFileSync(path.join(dir, "toolchain.json"), JSON.stringify({ ffmpeg, ffprobe }));
    const code = `
      const { pinMediaTools } = await import(${JSON.stringify(new URL("../toolchain.js", import.meta.url).href)});
      pinMediaTools(process.env, { afterInstall: true });
      console.log(JSON.stringify({ ffmpeg: process.env.VIBE_FFMPEG, ffprobe: process.env.VIBE_FFPROBE }));
    `;
    const env: NodeJS.ProcessEnv = { ...process.env, VIBE_EDIT_APP_DATA: dir, VIBE_FFPROBE: "/mine/ffprobe" };
    delete env.VIBE_FFMPEG;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { ffmpeg, ffprobe: "/mine/ffprobe" });
  });
});

describe("CLI entry points", () => {
  function cliEnv(p: Paths): NodeJS.ProcessEnv {
    return {
      ...process.env, VIBE_EDIT_HOME: p.home, VIBE_EDIT_USER_HOME: p.userHome, VIBE_EDIT_APP_DATA: path.join(p.home, "appdata"),
      VIBE_EDIT_NO_BROWSER: "1", HOME: p.userHome,
    };
  }

  test("doctor and setup end with one actionable fix", { skip: !posix && "POSIX shell only" }, () => {
    const p = sandbox();
    const python = write(path.join(p.home, "fake-python"), `#!/bin/sh
echo '{"summary":{"ready":false,"state":"sound_only","nextFix":{"message":"No speech model.","command":"vibe-edit setup whisper --confirm"},"faceFraming":{"message":"Center only.","command":"vibe-edit setup opencv --confirm"}},"tools":[],"groups":[],"encoders":[],"folders":{},"recommended":{"ids":[],"missing":[]},"platform":{},"aiPrompts":{}}'
`);
    chmodSync(python, 0o755);
    const run = (args: string[], py: string) => spawnSync(process.execPath, [p.cliPath, ...args], {
      env: { ...cliEnv(p), VIBE_EDIT_PYTHON: py }, encoding: "utf8",
    });
    const doctor = run(["doctor"], python);
    assert.equal(doctor.status, 1);
    assert.equal(doctor.stdout.match(/Fix:/g)?.length, 1);
    assert.match(doctor.stdout.trim(), /Fix: vibe-edit setup whisper --confirm$/);
    const preview = run(["setup", "--dry-run", "--skip-sample"], python);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout.trim(), /Fix: vibe-edit setup --confirm --skip-sample$/);
    for (const args of [["doctor"], ["setup", "--dry-run"]]) {
      const result = run(args, path.join(p.home, "absent"));
      assert.equal(result.status, 1);
      assert.match(result.stdout.trim(), /Fix: (unset VIBE_EDIT_PYTHON|Install Python 3.12 from https:\/\/www.python.org\/downloads\/)$/);
    }
  });

  test("-y works like --yes for the full setup and for one tool", { skip: !posix && "POSIX shell only" }, () => {
    const p = sandbox();
    const full = spawnSync(process.execPath, [p.cliPath, "setup", "-y", "--dry-run", "--skip-installs", "--skip-clients", "--skip-sample", "--no-skills", "--json"],
      { env: cliEnv(p), encoding: "utf8" });
    assert.equal(full.status, 0, full.stderr);
    assert.equal((JSON.parse(full.stdout) as { dryRun: boolean }).dryRun, true);
    const python = write(path.join(p.home, "fake-python"), `#!/bin/sh\nprintf '{"ok":true,"dryRun":true,"toolId":"ffmpeg","message":"%s"}\\n' "$*"\n`);
    chmodSync(python, 0o755);
    const one = spawnSync(process.execPath, [p.cliPath, "setup", "ffmpeg", "-y", "--dry-run", "--json"], { env: { ...cliEnv(p), VIBE_EDIT_PYTHON: python }, encoding: "utf8" });
    assert.equal(one.status, 0, one.stderr);
    const msg = (JSON.parse(one.stdout) as { message: string }).message;
    assert.match(msg, /install ffmpeg --method auto/);
    assert.doesNotMatch(msg, /-y/);
  });

  test("flags alone start or attach to the Studio the same way serve does", { timeout: 30_000 }, async () => {
    const { startServer } = await import("../server.js");
    const p = sandbox();
    let port = 0;
    for (port = 4300 + Math.floor(Math.random() * 90); port < 4400; port++) {
      const free = await new Promise<boolean>((resolve) => {
        const s = net.createServer().once("error", () => resolve(false)).listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
      });
      if (free) break;
    }
    const running = await startServer({ port, paths: p });
    try {
      const child = spawn(process.execPath, [p.cliPath, "--port", String(port), "--no-open"], { env: cliEnv(p) });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      const code = await new Promise<number | null>((resolve) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve(null);
        }, 15_000);
        child.on("close", (c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
      assert.equal(code, 0, out);
      assert.match(out, new RegExp(`already running: http://127\\.0\\.0\\.1:${port}`));
    } finally {
      await running.close();
    }
  });
});

describe("Windows installer", () => {
  // PowerShell does not stop when a native command fails, so every one needs its own check.
  test("checks every Git, npm, Node and FFmpeg command, and the new build, before writing the command or PATH", () => {
    const lines = readFileSync(path.join(base.repoRoot, "scripts", "install.ps1"), "utf8").split(/\r?\n/);
    const code = lines.map((l) => l.replace(/#.*$/, "").trim());
    // A command line, or a variable set from one: `git ...`, `$x = node ...`, `$x = (ffmpeg ...`.
    const native = /^(\$\w+\s*=\s*\(?)?(git|npm\.cmd|npm|node|ffmpeg)\s+[^\s=]/;
    const unchecked: string[] = [];
    code.forEach((line, i) => {
      if (!native.test(line)) return;
      const next = code.slice(i + 1).find((l) => l) ?? "";
      if (!/Assert-Exit|\$LASTEXITCODE/.test(`${line} ${next}`)) unchecked.push(`line ${i + 1}: ${line}`);
    });
    assert.deepEqual(unchecked, [], "each native command is followed by an exit code check");
    const at = (re: RegExp) => code.findIndex((l) => re.test(l));
    const writeCommand = at(/Set-Content .*vibe-edit\.cmd/);
    const writePath = at(/SetEnvironmentVariable\("Path"/);
    assert.ok(writeCommand > 0 && writePath > writeCommand);
    const stamp = at(/\$BuildStart\s*=/);
    const build = at(/npm\.cmd run build/);
    assert.ok(stamp >= 0 && stamp < build, "the build start is recorded before the build");
    const fresh = at(/LastWriteTime\s+-lt\s+\$BuildStart/);
    const version = at(/node \$Cli --version/);
    const compare = at(/\$Built\s+-ne\s+\$Expected/);
    const expected = at(/\$Expected\s*=.*package\.json/);
    for (const [name, i] of Object.entries({ fresh, version, compare })) {
      assert.ok(i > build && i < writeCommand, `${name} is checked after the build and before the command is written`);
    }
    assert.ok(expected >= 0 && expected < build, "the expected version comes from the downloaded source");
  });
});
