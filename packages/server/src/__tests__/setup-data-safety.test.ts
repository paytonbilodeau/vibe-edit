import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, promises as fsp, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { launcherEntry, launcherPath } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { connectClient, connectClients, repairClients } from "../setup-clients.js";
import { parseToml } from "../setup-toml.js";
import { installSkillSet, sameTree } from "../skills-install.js";
import { prepareSkillUpgrade } from "./skill-upgrade-fixture.js";
import * as SW from "../wf-setup.js";

/**
 * A user's AI app settings and edited skills are never lost: overlapping skill upgrades, a save by another program
 * at the moment of a swap, cancels around the launcher, unreadable older configs, lock ownership, impossible TOML
 * dates and partial writes. Every test runs in a throwaway home and injects the timing or the file error at the exact
 * step; no real client config, installed app or network is used.
 */

let tmp: string;
let base: Paths;
const posix = process.platform !== "win32";
const LINUX = { platform: "linux" as const, envPath: "" };
const CELLAR = "/opt/homebrew/Cellar/node/26.14.0_2/bin/node";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-data-safety-"));
  base = resolvePaths({ home: path.join(tmp, "lib"), userHome: path.join(tmp, "home") });
});

after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

let n = 0;
function sandbox(): Paths {
  n++;
  const p = { ...base, home: path.join(tmp, `lib-${n}`), userHome: path.join(tmp, `home-${n}`) };
  mkdirSync(p.userHome, { recursive: true });
  return p;
}

function write(file: string, text: string | Buffer): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** Swap fs.promises methods for the length of `fn`. */
async function patched(impls: Partial<Record<keyof typeof fsp, unknown>>, fn: () => Promise<void>): Promise<void> {
  const orig: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(impls)) {
    orig[k] = (fsp as Record<string, unknown>)[k];
    (fsp as Record<string, unknown>)[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(orig)) (fsp as Record<string, unknown>)[k] = v;
  }
}

type AnyFn = (...a: unknown[]) => Promise<unknown>;
const real = {
  rename: fsp.rename as unknown as AnyFn,
  link: fsp.link as unknown as AnyFn,
  writeFile: fsp.writeFile as unknown as AnyFn,
  cp: fsp.cp as unknown as AnyFn,
  rm: fsp.rm as unknown as AnyFn,
  unlink: fsp.unlink as unknown as AnyFn,
};

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

function cursorFile(p: Paths, servers: Record<string, unknown>): string {
  return write(path.join(p.userHome, ".cursor", "mcp.json"), `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
}

const stale = (p: Paths) => ({ command: CELLAR, args: [p.cliPath, "mcp"] });
const others = (file: string) => readdirSync(path.dirname(file)).filter((f) => f !== path.basename(file)).sort();
const servers = (file: string) => Object.keys((JSON.parse(readFileSync(file, "utf8")) as { mcpServers: object }).mcpServers).sort();

/** A process that stays alive, standing in for another Vibe Edit process. */
function liveProcess(): ChildProcess {
  return spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
}

/** A PID that no longer runs. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

/** Parse TOML with Python's tomllib; false when it refuses the text. */
function pythonAccepts(text: string): boolean {
  return spawnSync("python3", ["-c", "import sys, tomllib; tomllib.loads(sys.stdin.read())"], { input: text }).status === 0;
}

describe("overlapping skill upgrades", () => {
  test("two simultaneous upgrades keep a verified backup of the previous edition", async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, ".claude", "skills");
    await prepareSkillUpgrade(p, dir, "vibe-edit-captions", "my notes");
    // Both upgrades get the same backup time and pause right before saving the previous edition.
    await patched({
      cp: (async (src: unknown, dest: unknown, opts?: unknown) => {
        if (String(src) === path.join(dir, "vibe-edit-captions")) await sleep(150);
        return real.cp(src, dest, opts);
      }) as unknown,
    }, async () => {
      const runs = await Promise.allSettled([1, 2].map(() => installSkillSet(p, dir, { set: "core", backupStamp: "20261216-120000" })));
      for (const r of runs) assert.equal(r.status, "fulfilled", r.status === "rejected" ? String(r.reason) : "");
      const results = runs.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof installSkillSet>>>).value);
      const backups = results.flatMap((r) => r.backups);
      assert.ok(backups.length >= 1, "the old copy was backed up");
      for (const b of backups) {
        assert.ok(existsSync(path.join(b, "SKILL.md")), `${b} exists`);
        assert.equal(readFileSync(path.join(b, "SKILL.md"), "utf8"), "my notes");
      }
      assert.deepEqual(results.map((r) => r.updated.includes("vibe-edit-captions")).sort(), [false, true], "the second upgrade waited and found it current");
    });
    assert.ok(await sameTree(path.join(p.skillsDir, "vibe-edit-captions"), path.join(dir, "vibe-edit-captions")));
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith(".")), [], "no staging folder or lock left");
  });

  test("an upgrade waits while another live process holds that skill's lock", { skip: !posix && "POSIX processes" }, async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, ".agents", "skills");
    const mine = await prepareSkillUpgrade(p, dir, "vibe-edit", "edited");
    const other = liveProcess();
    const lock = write(path.join(dir, ".vibe-edit.vibe-edit-lock"), JSON.stringify({ pid: other.pid, token: "other", host: os.hostname() }));
    try {
      const run = installSkillSet(p, dir, { set: "core" });
      await sleep(400);
      assert.equal(readFileSync(mine, "utf8"), "edited", "nothing changed while the other process held the lock");
      rmSync(lock);
      const res = await run;
      assert.deepEqual(res.updated, ["vibe-edit"]);
      assert.equal(readFileSync(path.join(res.backups[0], "SKILL.md"), "utf8"), "edited");
    } finally {
      other.kill();
    }
  });

  test("the old copy is deleted only after a backup matches the files that were replaced", async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, ".cursor", "skills");
    const skill = path.dirname(await prepareSkillUpgrade(p, dir, "vibe-edit-feedback", "first edit"));
    // The user saves again after the backup was made, right before the old copy is moved aside.
    await patched({
      rename: (async (a: unknown, b: unknown) => {
        if (String(a) === skill && path.basename(String(b)).includes("-old-")) writeFileSync(path.join(skill, "SKILL.md"), "late edit");
        return real.rename(a, b);
      }) as unknown,
    }, async () => {
      const res = await installSkillSet(p, dir, { set: "core" });
      assert.deepEqual(res.updated, []);
      assert.deepEqual(res.kept, ["vibe-edit-feedback"]);
      assert.equal(readFileSync(path.join(skill, "SKILL.md"), "utf8"), "late edit");
      assert.equal(readFileSync(path.join(res.backups[0], "SKILL.md"), "utf8"), "late edit", "the backup holds the copy that was replaced");
      assert.match(res.warnings?.join(" ") ?? "", /changed while it was being saved/);
    });
  });
});

describe("a save by another program at the moment of the swap", () => {
  test("is put back and reported as a conflict, then a second repair keeps both changes", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": stale(p) });
    const original = readFileSync(file);
    const target = realpathSync(file);
    let theirs = "";
    await patched({
      rename: (async (a: unknown, b: unknown) => {
        if (!theirs && String(b) === target && String(a).endsWith(".tmp")) {
          const doc = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
          doc.mcpServers.added = { command: "/usr/bin/false", args: [] };
          theirs = `${JSON.stringify(doc, null, 2)}\n`;
          writeFileSync(file, theirs);
        }
        return real.rename(a, b);
      }) as unknown,
    }, async () => {
      const res = await repairClients(p, { env: LINUX });
      assert.ok(theirs, "the other program saved at the rename");
      assert.equal(res.ok, false, res.message);
      const r = res.repaired.cursor!;
      assert.equal(r.ok, false);
      assert.match(r.message, /Another program saved/);
      assert.ok(r.backupPath && r.message.includes(r.backupPath), "the message names the backup");
      assert.deepEqual(readFileSync(r.backupPath!), original, "the backup holds the file as it was before");
    });
    assert.equal(readFileSync(file, "utf8"), theirs, "the other program's save is in place");
    assert.deepEqual(others(file).filter((f) => f.startsWith(".")), [], "no hidden recovery or temp file left");
    const again = await repairClients(p, { env: LINUX });
    assert.equal(again.ok, true, again.message);
    assert.deepEqual(servers(file), ["added", "other", "vibe-edit"]);
  });

  test("a new config file another program creates at the same moment is not replaced", async () => {
    const p = sandbox();
    const file = path.join(p.userHome, ".cursor", "mcp.json");
    mkdirSync(path.dirname(file), { recursive: true });
    let created = false;
    const createFirst = (dest: unknown) => {
      if (!created && path.basename(String(dest)) === "mcp.json" && !existsSync(file)) {
        created = true;
        writeFileSync(file, `${JSON.stringify({ mcpServers: { theirs: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`);
      }
    };
    await patched({
      rename: (async (a: unknown, b: unknown) => {
        createFirst(b);
        return real.rename(a, b);
      }) as unknown,
      link: (async (a: unknown, b: unknown) => {
        createFirst(b);
        return real.link(a, b);
      }) as unknown,
    }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.ok(created);
      assert.equal(res.ok, true, res.message);
    });
    assert.deepEqual(servers(file), ["theirs", "vibe-edit"]);
  });
});

test("a retry rechecks whether the user disabled the entry while a connection was in progress", async () => {
  const p = sandbox();
  const file = cursorFile(p, { "vibe-edit": stale(p) });
  const disabled = JSON.stringify({ mcpServers: { "vibe-edit": { ...stale(p), enabled: false } } });
  await patched({
    writeFile: async (f: unknown, ...rest: unknown[]) => {
      if (path.basename(String(f)).startsWith(".mcp.json.vibe-edit-") && String(f).endsWith(".tmp")) {
        writeFileSync(file, disabled);
      }
      return real.writeFile(f, ...rest);
    },
  }, async () => {
    const res = await connectClient("cursor", p, { env: LINUX, launcher: false });
    assert.equal(res.ok, false);
    assert.match(res.message, /disabled/);
  });
  assert.equal(readFileSync(file, "utf8"), disabled);
  assert.deepEqual(others(file), []);
});

describe("cancel around the launcher", () => {
  test("a cancel right after the launcher's new file is written changes nothing", async () => {
    const p = sandbox();
    const launcher = launcherPath(p);
    const ctrl = new AbortController();
    await patched({
      writeFile: (async (f: unknown, ...rest: unknown[]) => {
        const out = await real.writeFile(f, ...rest);
        if (path.dirname(String(f)) === path.dirname(launcher) && String(f) !== launcher) ctrl.abort(new Error("Job cancelled"));
        return out;
      }) as unknown,
    }, async () => {
      await assert.rejects(connectClients("detected", p, { skills: false, env: LINUX, signal: ctrl.signal }), /Nothing was changed/);
    });
    assert.ok(ctrl.signal.aborted);
    assert.equal(existsSync(launcher), false, "no launcher was written");
    assert.deepEqual(readdirSync(path.dirname(launcher)), [], "no temporary launcher left");
  });

  test("a cancel after the launcher was written names it among the finished changes", async () => {
    const p = sandbox();
    cursorFile(p, { "vibe-edit": stale(p) });
    const ctrl = new AbortController();
    await patched({
      writeFile: (async (f: unknown, ...rest: unknown[]) => {
        if (String(f).endsWith(".tmp") && path.basename(String(f)).startsWith(".mcp.json")) ctrl.abort(new Error("Job cancelled"));
        return real.writeFile(f, ...rest);
      }) as unknown,
    }, async () => {
      const rep = { progress: () => undefined, log: () => undefined };
      await assert.rejects(SW.runFullSetup(p, { client: "detected", installs: false, sample: false, skills: false, env: LINUX }, rep, ctrl.signal), (err: Error) => {
        assert.match(err.message, /Cancelled/);
        assert.doesNotMatch(err.message, /Nothing was changed/);
        assert.ok(err.message.includes(`the launcher at ${launcherPath(p)}`), err.message);
        return true;
      });
    });
    assert.ok(existsSync(launcherPath(p)));
  });
});

describe("configs that cannot be read are never called working", () => {
  test("a malformed older Windsurf config is an error that names its path", async () => {
    const p = sandbox();
    const legacy = write(path.join(p.userHome, ".codeium", "windsurf", "mcp_config.json"), `{"mcpServers": {"vibe-edit": {"command": "`);
    const res = await repairClients(p, { env: LINUX, target: "windsurf" });
    assert.equal(res.ok, false, res.message);
    assert.doesNotMatch(res.message, /already works/);
    assert.ok(res.errors.windsurf?.includes(legacy), JSON.stringify(res.errors));
    assert.ok(res.message.includes(legacy), res.message);
    const conn = await connectClient("windsurf", p, { skills: false, env: LINUX, launcher: false });
    assert.equal(conn.ok, false);
    assert.ok(conn.message.includes(legacy), conn.message);
  });

  test("a config that is not valid UTF-8 is refused before any change and keeps every byte", async () => {
    const p = sandbox();
    const text = `${JSON.stringify({ mcpServers: { other: { command: "/usr/bin/true", args: [], label: "caf\u00e9" }, "vibe-edit": stale(p) } }, null, 2)}\n`;
    const bytes = Buffer.from(text.replace("caf\u00e9", "cafXX"), "utf8");
    const at = bytes.indexOf("XX");
    bytes[at] = 0xe9; // Latin-1 é, not UTF-8
    bytes[at + 1] = 0x20;
    const file = write(path.join(p.userHome, ".cursor", "mcp.json"), bytes);
    const res = await repairClients(p, { env: LINUX });
    assert.equal(res.ok, false, res.message);
    assert.match(res.errors.cursor ?? "", /not valid UTF-8/);
    assert.ok(res.errors.cursor?.includes(file));
    const conn = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
    assert.equal(conn.ok, false);
    assert.match(conn.message, /not valid UTF-8/);
    assert.deepEqual(readFileSync(file), bytes, "every byte is unchanged");
    assert.deepEqual(others(file), [], "no backup or temp file");
  });
});

describe("config write locks", () => {
  test("a lock held by a live process is not taken over however old it is", { skip: !posix && "POSIX processes" }, async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": stale(p) });
    const original = readFileSync(file);
    const other = liveProcess();
    const lock = write(`${realpathSync(file)}.vibe-edit-lock`, String(other.pid));
    const old = (Date.now() - 65_000) / 1000;
    utimesSync(lock, old, old);
    try {
      const run = connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      await sleep(400);
      assert.deepEqual(readFileSync(file), original, "the file is untouched while the live owner holds the lock");
      assert.equal(readFileSync(lock, "utf8"), String(other.pid), "the lock is still the owner's");
      rmSync(lock);
      const res = await run;
      assert.equal(res.ok, true, res.message);
    } finally {
      other.kill();
    }
  });

  test("a lock whose owner has exited is taken over", async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": stale(p) });
    write(`${realpathSync(file)}.vibe-edit-lock`, JSON.stringify({ pid: deadPid(), token: "gone", host: os.hostname() }));
    const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
    assert.equal(res.ok, true, res.message);
    assert.equal(existsSync(`${realpathSync(file)}.vibe-edit-lock`), false);
  });

  test("a writer removes only its own lock", { skip: !posix && "POSIX processes" }, async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": stale(p) });
    const target = realpathSync(file);
    const lock = `${target}.vibe-edit-lock`;
    const other = liveProcess();
    const theirs = JSON.stringify({ pid: other.pid, token: "successor", host: os.hostname() });
    try {
      // Another process takes the lock over while this write is finishing.
      await patched({
        rename: (async (a: unknown, b: unknown) => {
          if (String(b) === target && String(a).endsWith(".tmp")) writeFileSync(lock, theirs);
          return real.rename(a, b);
        }) as unknown,
      }, async () => {
        const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
        assert.equal(res.ok, true, res.message);
      });
      assert.equal(readFileSync(lock, "utf8"), theirs, "the successor's lock is still there");
    } finally {
      other.kill();
      rmSync(lock, { force: true });
    }
  });

  test("a lock that cannot be removed after a write keeps the success, the backup and a separate warning", async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": stale(p) });
    const original = readFileSync(file);
    const lock = `${realpathSync(file)}.vibe-edit-lock`;
    const fail = (f: unknown) => {
      if (String(f) === lock) throw errno("EIO");
    };
    await patched({
      rm: (async (f: unknown, ...rest: unknown[]) => {
        fail(f);
        return real.rm(f, ...rest);
      }) as unknown,
      unlink: (async (f: unknown) => {
        fail(f);
        return real.unlink(f);
      }) as unknown,
    }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.equal(res.ok, true, res.message);
      assert.equal(res.changed, true);
      assert.ok(res.backupPath && existsSync(res.backupPath), "the backup path is reported and exists");
      assert.deepEqual(readFileSync(res.backupPath!), original);
      assert.ok(res.warnings?.some((w) => w.includes(lock) && /EIO/.test(w)), JSON.stringify(res.warnings));
      assert.ok(res.message.includes(lock), res.message);
      assert.doesNotMatch(res.message, /Nothing was changed/);
    });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).mcpServers["vibe-edit"].command, launcherEntry(p).command);
    assert.ok(existsSync(lock), "the leftover lock is still there");
    // The next change in this process takes the leftover over instead of waiting for it.
    writeFileSync(file, original);
    const started = Date.now();
    const again = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
    assert.equal(again.ok, true, again.message);
    assert.ok(Date.now() - started < 5000, "it did not wait for its own leftover lock");
    assert.equal(existsSync(lock), false);
  });
});

describe("TOML dates and times", () => {
  const cases = [
    ["a February 30", "when = 2026-02-30"],
    ["a 13th month", "when = 2026-13-01"],
    ["a clock past 23:59:59", "at = 25:66:66"],
    ["a date-time past the clock", "at = 2026-01-01T24:00:00"],
    ["an offset past 23:59", "at = 2026-01-01T00:00:00+24:00"],
    ["a non-leap February 29", "when = 2025-02-29"],
  ];

  for (const [name, line] of cases) {
    test(`${name} is refused, as Python's reader does, and repair writes nothing`, async () => {
      const text = `[settings]\n${line}\n\n[mcp_servers.vibe-edit]\ncommand = "${CELLAR}"\nargs = ["/old/cli.js", "mcp"]\n`;
      assert.equal(pythonAccepts(text), false, "Python refuses it too");
      assert.throws(() => parseToml(text), /out of range/);
      const p = sandbox();
      const file = write(path.join(p.userHome, ".codex", "config.toml"), text);
      const res = await repairClients(p, { env: LINUX });
      assert.equal(res.ok, false, res.message);
      assert.match(res.errors.codex ?? "", /out of range/);
      const conn = await connectClient("codex", p, { skills: false, env: LINUX, launcher: false });
      assert.equal(conn.ok, false);
      assert.match(conn.message, /Nothing was changed/);
      assert.equal(readFileSync(file, "utf8"), text);
      assert.deepEqual(others(file), []);
    });
  }

  test("real dates, times and offsets still parse and repair", async () => {
    const p = sandbox();
    const text = [
      "[settings]", "leap = 2024-02-29", "odt = 1979-05-27T07:32:00-07:00", "ldt = 1979-05-27 23:59:59.999", "lt = 00:00:00", "utc = 2026-12-31T23:59:59Z",
      "", "[mcp_servers.vibe-edit]", `command = "${CELLAR}"`, `args = ${JSON.stringify([p.cliPath, "mcp"])}`, "",
    ].join("\n");
    assert.equal(pythonAccepts(text), true);
    parseToml(text);
    const file = write(path.join(p.userHome, ".codex", "config.toml"), text);
    const res = await repairClients(p, { env: LINUX });
    assert.equal(res.ok, true, res.message);
    const after = readFileSync(file, "utf8");
    assert.equal(pythonAccepts(after), true);
    assert.ok(after.includes("leap = 2024-02-29") && after.includes("utc = 2026-12-31T23:59:59Z"));
  });
});

describe("partial writes", () => {
  /** Writes eight bytes of the named file, then fails as a full disk would. */
  const shortWrite = (match: (name: string) => boolean) => (async (f: unknown, data: unknown, ...rest: unknown[]) => {
    if (typeof f === "string" && match(path.basename(f))) {
      await real.writeFile(f, Buffer.from(data as string | Buffer).subarray(0, 8), ...rest);
      throw errno("ENOSPC");
    }
    return real.writeFile(f, data, ...rest);
  }) as unknown;

  test("a backup that fails part way leaves no file behind and changes nothing", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": stale(p) });
    const original = readFileSync(file);
    let hit = false;
    await patched({ writeFile: shortWrite((name) => (/vibe-edit-(backup|partial)/.test(name) ? (hit = true) : false)) }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.equal(res.ok, false);
      assert.match(res.message, /ENOSPC/);
      assert.match(res.message, /Nothing was changed/);
    });
    assert.ok(hit);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(others(file), [], "no partial backup, temp file or lock left");
  });

  test("a temporary file that fails part way is removed and the config is unchanged", async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": stale(p) });
    const original = readFileSync(file);
    let hit = false;
    await patched({ writeFile: shortWrite((name) => (name.endsWith(".tmp") ? (hit = true) : false)) }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.equal(res.ok, false);
      assert.match(res.message, /ENOSPC/);
    });
    assert.ok(hit);
    assert.deepEqual(readFileSync(file), original);
    assert.deepEqual(others(file), [], "no partial temp file, backup or lock left");
  });
});
