import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { runInNewContext } from "node:vm";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { ACCESS_TIMEOUT_MS, assertReadable, FolderAccessError, protectedFolder } from "../folder-access.js";
import { ensureLauncher, launcherEntry, launcherTarget, posixLauncher, windowsLauncher } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { installClientSkills, listClients, repairClients } from "../setup-clients.js";
import { CORE_SKILLS, installSkillSet } from "../skills-install.js";
import { pinMediaTools } from "../toolchain.js";
import * as SW from "../wf-setup.js";

/**
 * Setup safety: the launcher finds Node at run time, repair fixes client entries that point at a Node binary an
 * upgrade removed, skills install as a core set or all, protected folders answer fast, one FFmpeg is pinned, and
 * `serve` attaches to a running Studio. Everything runs in a throwaway home.
 */

let tmp: string;
let paths: Paths;
const posix = process.platform !== "win32";

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-launcher-test-"));
  paths = resolvePaths({ home: path.join(tmp, "Vibe Edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** A fake node: answers the version check with `ok`, and prints its label when it runs the CLI. */
function fakeNode(file: string, label: string, ok = true): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = "-e" ]; then exit ${ok ? 0 : 1}; fi\necho "${label} $*"\n`);
  chmodSync(file, 0o755);
  return file;
}

function runLauncher(script: string, env: Record<string, string>, args: string[] = ["mcp"]) {
  return spawnSync("/bin/sh", [script, ...args], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });
}

describe("launcher", () => {
  test("finds Node at run time: override, stable link, PATH, version managers, and rejects old versions", { skip: !posix && "POSIX shell only" }, () => {
    const root = mkdtempSync(path.join(tmp, "launch-"));
    const home = path.join(root, "home with space");
    const cli = path.join(root, "it's here", "cli.js");
    mkdirSync(path.dirname(cli), { recursive: true });
    writeFileSync(cli, "");
    const sys = path.join(root, "sys");
    const script = path.join(root, "vibe-edit");
    writeFileSync(script, posixLauncher(cli, { root: sys, home: path.join(root, "library") }));
    chmodSync(script, 0o755);
    const empty = path.join(root, "empty-bin");
    mkdirSync(empty);
    const env = { HOME: home, PATH: empty };

    // Nothing anywhere: a plain message, not a stack trace.
    let r = runLauncher(script, env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /needs Node\.js 22\.6 or newer.*22 LTS/);

    // nvm: an old version is skipped for one that is new enough.
    fakeNode(path.join(home, ".nvm", "versions", "node", "v18.20.0", "bin", "node"), "nvm18", false);
    fakeNode(path.join(home, ".nvm", "versions", "node", "v22.11.0", "bin", "node"), "nvm22");
    r = runLauncher(script, env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `nvm22 ${cli} mcp`, "runs the CLI with the same arguments");

    // fnm and volta come before nvm; PATH before both.
    fakeNode(path.join(home, ".local", "share", "fnm", "aliases", "default", "bin", "node"), "fnm");
    assert.match(runLauncher(script, env).stdout, /^fnm /);
    fakeNode(path.join(home, ".volta", "bin", "node"), "volta");
    assert.match(runLauncher(script, env).stdout, /^volta /);
    const pathBin = path.join(root, "path-bin");
    fakeNode(path.join(pathBin, "node"), "path");
    assert.match(runLauncher(script, { ...env, PATH: `${pathBin}:/usr/bin:/bin` }).stdout, /^path /);

    // The stable Homebrew link wins over all of them, and an explicit override wins over that.
    fakeNode(path.join(sys, "opt", "homebrew", "bin", "node"), "brew");
    assert.match(runLauncher(script, env).stdout, /^brew /);
    const own = fakeNode(path.join(root, "own", "node"), "own");
    assert.match(runLauncher(script, { ...env, VIBE_EDIT_NODE: own }).stdout, /^own /);
    const old = fakeNode(path.join(root, "old", "node"), "old", false);
    assert.match(runLauncher(script, { ...env, VIBE_EDIT_NODE: old }).stdout, /^brew /, "an override that is too old is skipped");

    // The launcher tells the CLI which library it belongs to, unless the caller set one.
    const echoEnv = fakeNode(path.join(root, "envnode", "node"), "env");
    writeFileSync(echoEnv, `#!/bin/sh\nif [ "$1" = "-e" ]; then exit 0; fi\necho "$VIBE_EDIT_HOME"\n`);
    assert.equal(runLauncher(script, { ...env, VIBE_EDIT_NODE: echoEnv }).stdout.trim(), path.join(root, "library"));
    assert.equal(runLauncher(script, { ...env, VIBE_EDIT_NODE: echoEnv, VIBE_EDIT_HOME: "/elsewhere" }).stdout.trim(), "/elsewhere");

    // A moved install says so plainly.
    rmSync(cli);
    r = runLauncher(script, env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /setup-mcp --repair/);
  });

  test("the real launcher runs this CLI with this Node", { skip: !posix && "POSIX shell only" }, async () => {
    const res = await ensureLauncher(paths);
    assert.equal(res.changed, true);
    assert.equal((await ensureLauncher(paths)).changed, false, "idempotent");
    assert.equal(await launcherTarget(res.path), paths.cliPath);
    if (!existsSync(paths.cliPath)) return;
    const r = runLauncher(res.path, { HOME: paths.userHome, VIBE_EDIT_NODE: process.execPath }, ["--version"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\d+\.\d+/);
  });

  test("both launchers check the minor version of Node 22", () => {
    for (const script of [posixLauncher("cli.js"), windowsLauncher("cli.js")]) {
      const code = script.match(/ -e ['"]([^'"]+)['"]/)![1];
      for (const [node, status] of [["20.19.0", 1], ["22.5.9", 1], ["22.6.0", 0], ["24.0.0", 0]] as const) {
        const exit = (code: number) => code;
        assert.equal(runInNewContext(code, { process: { versions: { node }, exit } }), status, node);
      }
    }
  });

  test("Windows launcher and entry", async () => {
    const text = windowsLauncher("C:\\Program Files\\vibe-edit\\cli.js", { home: "D:\\Vibe Edit" });
    assert.ok(text.includes("\r\n"));
    assert.match(text, /set "CLI=C:\\Program Files\\vibe-edit\\cli\.js"/);
    assert.match(text, /if not defined VIBE_EDIT_HOME set "VIBE_EDIT_HOME=/);
    const file = path.join(tmp, "win.cmd");
    writeFileSync(file, text);
    assert.equal(await launcherTarget(file), "C:\\Program Files\\vibe-edit\\cli.js");
    const entry = launcherEntry({ home: "/h" }, "win32");
    assert.equal(entry.command, "cmd");
    assert.deepEqual(entry.args.slice(0, 2), ["/d", "/c"]);
    assert.match(entry.args[2], /vibe-edit\.cmd$/);
    assert.equal(entry.args[3], "mcp");
  });
});

describe("repair", () => {
  const CELLAR = "/opt/homebrew/Cellar/node/26.14.0_2/bin/node";

  test("fixes entries that point at a removed Cellar Node, keeps everything else, and leaves other clients alone", async () => {
    const home = path.join(tmp, "home-repair");
    const p = { ...paths, home: path.join(tmp, "lib-repair"), userHome: home };
    const env = { platform: "darwin" as const, envPath: "" };
    const claude = path.join(home, ".claude.json");
    mkdirSync(home, { recursive: true });
    const claudeDoc = {
      numStartups: 9,
      mcpServers: {
        other: { command: "/usr/bin/true", args: [] },
        "vibe-edit": { type: "stdio", command: CELLAR, args: [p.cliPath, "mcp"], env: { VIBE_EDIT_HOME: "/data" } },
      },
    };
    writeFileSync(claude, JSON.stringify(claudeDoc, null, 2));
    const codex = path.join(home, ".codex", "config.toml");
    mkdirSync(path.dirname(codex), { recursive: true });
    const codexText = `model = "x"\n\n[mcp_servers.vibe-edit]\ncommand = "${CELLAR}"\nargs = ["${p.cliPath}", "mcp"]\nstartup_timeout_sec = 30\n`;
    writeFileSync(codex, codexText);
    const vscodeOld = path.join(home, "Library", "Application Support", "Code", "User", "mcp.json");
    mkdirSync(path.dirname(vscodeOld), { recursive: true });
    writeFileSync(vscodeOld, `{\n  // mine\n  "servers": { "vibe-edit": { "type": "stdio", "command": "${CELLAR}", "args": ["${p.cliPath}", "mcp"] } }\n}\n`);
    const cursor = path.join(home, ".cursor", "mcp.json");
    mkdirSync(path.dirname(cursor), { recursive: true });
    writeFileSync(cursor, JSON.stringify({ mcpServers: { "vibe-edit": { command: process.execPath, args: [p.cliPath, "mcp"] } } }));

    const before = new Map((await listClients(p, env)).map((c) => [c.id, c]));
    assert.equal(before.get("claude")!.stale, true);
    assert.match(before.get("claude")!.problem!, /26\.14\.0_2.*no longer exists/);
    assert.equal(before.get("codex")!.stale, true);
    assert.equal(before.get("vscode")!.stale, true, "the older VS Code file counts");
    assert.match(before.get("cursor")!.problem!, /Node binary directly/);
    assert.equal(before.get("zed")!.configured, false);

    const dry = await repairClients(p, { dryRun: true, env });
    assert.equal(dry.ok, true);
    assert.deepEqual(Object.keys(dry.repaired).sort(), ["claude", "codex", "cursor", "vscode"]);
    assert.equal(readFileSync(claude, "utf8"), JSON.stringify(claudeDoc, null, 2), "a dry run changes nothing");
    assert.equal(existsSync(dry.launcher.path), false);

    const res = await repairClients(p, { env });
    assert.equal(res.ok, true, res.message);
    assert.ok(existsSync(res.launcher.path));
    const launcher = launcherEntry(p);
    const doc = JSON.parse(readFileSync(claude, "utf8")) as typeof claudeDoc;
    assert.equal(doc.numStartups, 9);
    assert.deepEqual(doc.mcpServers.other, claudeDoc.mcpServers.other);
    assert.equal(doc.mcpServers["vibe-edit"].command, launcher.command);
    assert.deepEqual(doc.mcpServers["vibe-edit"].args, launcher.args);
    assert.deepEqual(doc.mcpServers["vibe-edit"].env, { VIBE_EDIT_HOME: "/data" }, "user keys survive");
    const toml = readFileSync(codex, "utf8");
    assert.match(toml, /model = "x"/);
    assert.match(toml, /startup_timeout_sec = 30/);
    assert.ok(toml.includes(`command = "${launcher.command}"`));
    assert.doesNotMatch(toml, /Cellar/);
    const old = readFileSync(vscodeOld, "utf8");
    assert.match(old, /\/\/ mine/);
    assert.doesNotMatch(old, /Cellar/);
    assert.ok(readdirSync(home).some((f) => f.startsWith(".claude.json.vibe-edit-backup-")), "backed up first");
    assert.equal(existsSync(path.join(home, ".config", "zed")), false, "clients without an entry are left alone");

    const afterStatus = await listClients(p, env);
    for (const id of ["claude", "codex", "cursor", "vscode"]) assert.equal(afterStatus.find((c) => c.id === id)!.current, true, id);
    const again = await repairClients(p, { env });
    assert.equal(Object.keys(again.repaired).length, 0);
    assert.match(again.message, /already works/);
  });

  test("a launcher that went missing is the only fix needed", async () => {
    const home = path.join(tmp, "home-relaunch");
    const p = { ...paths, home: path.join(tmp, "lib-relaunch"), userHome: home };
    const env = { platform: "darwin" as const, envPath: "" };
    mkdirSync(home, { recursive: true });
    const entry = launcherEntry(p);
    writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { "vibe-edit": { ...entry, env: {} } } }));
    const st = (await listClients(p, env)).find((c) => c.id === "claude")!;
    assert.equal(st.current, false);
    assert.match(st.problem!, /launcher .* is missing/);
    const res = await repairClients(p, { env });
    assert.ok(existsSync(res.launcher.path));
    assert.deepEqual(res.current, ["claude"]);
    assert.equal((await listClients(p, env)).find((c) => c.id === "claude")!.current, true);
  });

  test("the doctor names the repair", async () => {
    const home = path.join(tmp, "home-doctor");
    const p = { ...paths, home: path.join(tmp, "lib-doctor"), userHome: home };
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { "vibe-edit": { command: CELLAR, args: [p.cliPath, "mcp"] } } }));
    const r = await SW.setupReport(p);
    assert.equal(r.repair, "vibe-edit setup-mcp --repair");
    assert.ok(["ready", "sound_only", "not_ready"].includes(String(r.summary.state)), String(r.summary.state));
    if (!r.summary.ready) assert.ok(r.summary.nextFix?.command, "not ready always names one fix");
  });

  test("a broken managed environment is reported with the rebuild command, from the system Python", async () => {
    const p = { ...paths, python: path.join(tmp, "gone", "python-env", "bin", "python3") };
    const r = await SW.setupReport(p);
    assert.match(r.warning ?? r.error ?? "", /setup python-env --confirm --rebuild/);
    assert.doesNotMatch(r.warning ?? r.error ?? "", /3\.10 or newer/);
  });
});

describe("skills", () => {
  test("core set by default, every skill with all, and an edited copy is saved before it is replaced", async () => {
    const home = path.join(tmp, "home-skills");
    const p = { ...paths, home: path.join(tmp, "lib-skills"), userHome: home };
    // Linux layout so apps installed on the machine running the tests are not detected.
    const env = { platform: "linux" as const, envPath: "" };
    mkdirSync(home, { recursive: true });
    const dry = await installClientSkills(p, { env, dryRun: true });
    assert.equal(dry.ok, true);
    assert.deepEqual(dry.paths, [path.join(home, ".agents", "skills")], "falls back to the shared folder");
    assert.equal(existsSync(path.join(home, ".agents")), false);

    const core = await installClientSkills(p, { env });
    assert.equal(core.installedCount, CORE_SKILLS.length);
    for (const s of CORE_SKILLS) assert.ok(existsSync(path.join(home, ".agents", "skills", s, "SKILL.md")), s);
    assert.equal(existsSync(path.join(home, ".agents", "skills", "vibe-edit-short")), false);

    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const both = await installClientSkills(p, { env, set: "all" });
    assert.deepEqual(both.paths.sort(), [path.join(home, ".agents", "skills"), path.join(home, ".claude", "skills")].sort());
    assert.ok(both.installedCount >= 25);
    assert.ok(existsSync(path.join(home, ".claude", "skills", "vibe-edit-short", "SKILL.md")));

    const mine = path.join(home, ".claude", "skills", "vibe-edit-captions", "SKILL.md");
    writeFileSync(mine, "my notes");
    const again = await installSkillSet(p, path.join(home, ".claude", "skills"), { set: "core" });
    assert.deepEqual(again.updated, ["vibe-edit-captions"]);
    assert.equal(again.unchanged.length, CORE_SKILLS.length - 1);
    assert.equal(readFileSync(again.backups[0] + "/SKILL.md", "utf8"), "my notes");
    assert.ok(again.backups[0].startsWith(path.join(p.home, "backups", "skills")));
    assert.notEqual(readFileSync(mine, "utf8"), "my notes");

    const one = await installClientSkills(p, { env, target: "claude-desktop" });
    assert.equal(one.ok, false);
    assert.match(one.message, /Customize > Skills/);
  });
});

describe("protected folders", () => {
  test("a CLI with no other work stays alive until the access check answers", () => {
    const code = `
      import { assertReadable } from ${JSON.stringify(new URL("../folder-access.js", import.meta.url))};
      assertReadable("/Volumes/Media/talk.mov", { platform: "darwin", timeoutMs: 20, open: () => new Promise(() => {}) })
        .catch(err => console.log(err.code));
    `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 5000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "FOLDER_ACCESS");
  });

  test("Desktop, Documents, Downloads, iCloud and drives are named on macOS only", () => {
    assert.equal(protectedFolder("/home/editor/Desktop/x.mov", "/home/editor", "darwin"), "Desktop");
    assert.equal(protectedFolder("/home/editor/Documents/p/x.mov", "/home/editor", "darwin"), "Documents");
    assert.equal(protectedFolder("/home/editor/Downloads/x.mov", "/home/editor", "darwin"), "Downloads");
    assert.equal(protectedFolder("/home/editor/Library/Mobile Documents/com~apple~CloudDocs/x.mov", "/home/editor", "darwin"), "iCloud Drive");
    assert.equal(protectedFolder("/Volumes/Card/x.mov", "/home/editor", "darwin"), "an external or network drive");
    assert.equal(protectedFolder("/home/editor/Movies/x.mov", "/home/editor", "darwin"), null);
    assert.equal(protectedFolder("/home/editor/DesktopOld/x.mov", "/home/editor", "darwin"), null);
    assert.equal(protectedFolder("/home/a/Desktop/x.mov", "/home/a", "linux"), null);
  });

  test("a read that hangs on a permission prompt returns within 2 seconds with the fix", async () => {
    const t0 = Date.now();
    await assert.rejects(
      assertReadable("/home/editor/Desktop/talk.mov", { home: "/home/editor", platform: "darwin", open: () => new Promise(() => undefined) }),
      (err: unknown) => {
        assert.ok(err instanceof FolderAccessError);
        assert.equal(err.code, "FOLDER_ACCESS");
        assert.match(err.message, /Privacy & Security > Files and Folders/);
        assert.match(err.message, /Desktop Folder/);
        return true;
      },
    );
    const waited = Date.now() - t0;
    assert.ok(waited >= ACCESS_TIMEOUT_MS - 50 && waited < 2000, `${waited} ms`);
  });

  test("operation not permitted answers at once; other errors and other folders pass through", async () => {
    const eperm = () => Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    const t0 = Date.now();
    await assert.rejects(assertReadable("/Volumes/Card/a.mov", { home: "/home/editor", platform: "darwin", open: eperm }), /Removable Volumes or Network Volumes/);
    assert.ok(Date.now() - t0 < 500);
    const enoent = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    await assertReadable("/home/editor/Desktop/missing.mov", { home: "/home/editor", platform: "darwin", open: enoent });
    await assertReadable("/srv/media/slow.mov", { home: "/home/editor", platform: "darwin", timeoutMs: 50, open: () => new Promise(() => undefined) });
    await assertReadable(path.join(tmp, "nope.mov"));
  });
});

describe("toolchain", () => {
  test("CLI diagnostics run the saved pair even when PATH has another build", { skip: !posix }, () => {
    const dir = mkdtempSync(path.join(tmp, "saved-tools-"));
    const ffmpeg = path.join(dir, "ffmpeg"), ffprobe = path.join(dir, "ffprobe");
    writeFileSync(ffmpeg, "#!/bin/sh\necho 'ffmpeg version 9.8.7'\n", { mode: 0o755 });
    writeFileSync(ffprobe, "#!/bin/sh\necho 'ffprobe version 9.8.6'\n", { mode: 0o755 });
    writeFileSync(path.join(dir, "toolchain.json"), JSON.stringify({ ffmpeg, ffprobe }));
    const env: NodeJS.ProcessEnv = { ...process.env, VIBE_EDIT_APP_DATA: dir, VIBE_EDIT_HOME: dir,
      VIBE_EDIT_USER_HOME: dir, VIBE_EDIT_PORT: "4398", VIBE_EDIT_URL: "" };
    delete env.VIBE_FFMPEG;
    delete env.VIBE_FFPROBE;
    const zip = path.join(dir, "report.zip");
    const result = spawnSync(process.execPath, [paths.cliPath, "diagnose", "--out", zip, "--json"], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const dump = spawnSync("python3", ["-c", "import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read('tools.json').decode())", zip], { encoding: "utf8" });
    const tools = JSON.parse(dump.stdout);
    assert.equal(tools.ffmpeg, "ffmpeg version 9.8.7");
    assert.equal(tools.ffprobe, "ffprobe version 9.8.6");
  });

  test("the pinned FFmpeg fills unset variables, and replaces only its own choice after an install", () => {
    const appData = path.join(tmp, "appdata");
    mkdirSync(appData, { recursive: true });
    const ffmpeg = path.join(tmp, "ff", "ffmpeg");
    const ffprobe = path.join(tmp, "ff", "ffprobe");
    mkdirSync(path.dirname(ffmpeg), { recursive: true });
    writeFileSync(ffmpeg, "");
    writeFileSync(ffprobe, "");
    const env: NodeJS.ProcessEnv = { VIBE_EDIT_APP_DATA: appData };
    assert.deepEqual(pinMediaTools(env), {}, "no toolchain file yet");
    writeFileSync(path.join(appData, "toolchain.json"), JSON.stringify({ ffmpeg, ffprobe }));
    assert.deepEqual(pinMediaTools(env), { ffmpeg, ffprobe });
    assert.equal(env.VIBE_FFMPEG, ffmpeg);
    const user: NodeJS.ProcessEnv = { VIBE_EDIT_APP_DATA: appData, VIBE_FFMPEG: "/mine/ffmpeg", VIBE_FFPROBE: "/mine/ffprobe" };
    pinMediaTools(user);
    assert.equal(user.VIBE_FFMPEG, "/mine/ffmpeg", "an explicit choice wins");
    pinMediaTools(user, { afterInstall: true });
    assert.equal(user.VIBE_FFMPEG, ffmpeg, "outside the process env an install may replace it");
    rmSync(ffprobe);
    const gone: NodeJS.ProcessEnv = { VIBE_EDIT_APP_DATA: appData };
    assert.deepEqual(pinMediaTools(gone), {}, "a pinned binary that was removed is ignored");
    assert.equal(gone.VIBE_FFMPEG, undefined);
  });
});

describe("serve", () => {
  async function freePort(): Promise<number> {
    for (let port = 4300 + Math.floor(Math.random() * 90); port < 4400; port++) {
      const ok = await new Promise<boolean>((resolve) => {
        const s = net.createServer().once("error", () => resolve(false)).listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
      });
      if (ok) return port;
    }
    throw new Error("no free port in 4300-4399");
  }

  test("a busy port with Vibe Edit on it attaches and prints the URL; another program names a free port", { timeout: 20_000 }, async () => {
    process.env.VIBE_EDIT_APP_DATA = path.join(tmp, "serve-appdata");
    process.env.VIBE_EDIT_NO_BROWSER = "1";
    // Load the commands the way the CLI does (cli-ext first), as cli-setup and cli-ext import each other.
    const { EXTENSION_COMMANDS: SETUP_COMMANDS } = await import("../cli-ext.js");
    const { startServer } = await import("../server.js");
    const port = await freePort();
    const p = { ...paths, home: path.join(tmp, "lib-serve") };
    const running = await startServer({ port, paths: p });
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await SETUP_COMMANDS.serve.run(["--port", String(port), "--no-open"], { paths: p, asJson: false, api: async () => { throw new Error("unused"); } });
    } finally {
      console.log = log;
      await running.close();
    }
    assert.match(lines.join("\n"), new RegExp(`already running: http://127\\.0\\.0\\.1:${port}`));

    const sockets = new Set<net.Socket>();
    // The stand-in program and its sockets are unref'd so a slow probe can never keep the test process alive.
    const other = net.createServer((s) => {
      sockets.add(s);
      s.unref();
      s.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    other.unref();
    const busy = await freePort();
    await new Promise<void>((resolve) => other.listen(busy, "127.0.0.1", resolve));
    try {
      await assert.rejects(
        SETUP_COMMANDS.serve.run(["--port", String(busy), "--no-open"], { paths: p, asJson: false, api: async () => { throw new Error("unused"); } }),
        new RegExp(`in use by another program.*--port ${busy + 1}`),
      );
    } finally {
      // The probe's keep-alive socket would hold close() open, so end every socket first.
      for (const s of sockets) s.destroy();
      await new Promise((r) => other.close(r));
    }
  });
});

test("the private Mac pair is available to speech tools that invoke ffmpeg by name", { skip: process.platform !== "darwin" }, () => {
  const root = realpathSync(mkdtempSync(path.join(tmp, "speech-")));
  const dir = path.join(root, "tools", "ffmpeg-test");
  mkdirSync(dir, { recursive: true });
  const ffmpeg = path.join(dir, "ffmpeg");
  const ffprobe = path.join(dir, "ffprobe");
  for (const exe of [ffmpeg, ffprobe]) writeFileSync(exe, "#!/bin/sh\necho private", { mode: 0o755 });
  writeFileSync(path.join(root, "toolchain.json"), JSON.stringify({ ffmpeg, ffprobe }));
  const env = { VIBE_EDIT_APP_DATA: root, PATH: "/usr/bin" };
  pinMediaTools(env);
  pinMediaTools(env, { afterInstall: true });
  assert.equal(env.PATH, dir + ":/usr/bin");
  assert.equal(spawnSync("ffmpeg", [], { env, encoding: "utf8" }).stdout.trim(), "private");
});
