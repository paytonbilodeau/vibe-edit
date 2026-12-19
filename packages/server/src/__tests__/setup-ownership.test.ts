import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, promises as fsp, readdirSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { launcherEntry } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { connectClient, repairClients } from "../setup-clients.js";
import { acquireLock, releaseLock } from "../setup-files.js";
import { installSkillSet } from "../skills-install.js";
import { prepareSkillUpgrade } from "./skill-upgrade-fixture.js";

/**
 * Who may write a file, and what is kept when two programs write at once: new files and lock files that never replace
 * one another's, a put-back that never lands on a newer save, a replaced file that could not be read back, one owner
 * per lock, and skill backups that keep links as they were. Every test runs in a throwaway home and injects the timing
 * or the file error at the exact step; no real client config, installed app or network is used.
 */

let tmp: string;
let base: Paths;
const posix = process.platform !== "win32";
const LINUX = { platform: "linux" as const, envPath: "" };
const CELLAR = "/opt/homebrew/Cellar/node/26.14.0_2/bin/node";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-ownership-"));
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
  open: fsp.open as unknown as AnyFn,
  readFile: fsp.readFile as unknown as AnyFn,
};

const errno = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

function cursorFile(p: Paths, servers: Record<string, unknown>): string {
  return write(path.join(p.userHome, ".cursor", "mcp.json"), `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
}

const stale = (p: Paths) => ({ command: CELLAR, args: [p.cliPath, "mcp"] });
const servers = (file: string) => Object.keys((JSON.parse(readFileSync(file, "utf8")) as { mcpServers: object }).mcpServers).sort();
const hidden = (file: string) => readdirSync(path.dirname(file)).filter((f) => f.startsWith(".")).sort();

/** A process that stays alive, standing in for another Vibe Edit process. */
function liveProcess(): ChildProcess {
  return spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
}

/** A PID that no longer runs. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

const owner = (pid: number, token: string) => `${JSON.stringify({ pid, token, host: os.hostname() })}\n`;

describe("new files on a volume without hard links", () => {
  test("a config another program creates at the moment of publishing is never replaced", async () => {
    const p = sandbox();
    const file = path.join(p.userHome, ".cursor", "mcp.json");
    mkdirSync(path.dirname(file), { recursive: true });
    const theirs = `${JSON.stringify({ mcpServers: { theirs: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`;
    let created = false;
    // The other program creates the file after Vibe Edit found the name free, right before it publishes its own.
    const createFirst = (dest: unknown) => {
      if (!created && String(dest) === file) {
        created = true;
        writeFileSync(file, theirs);
      }
    };
    await patched({
      link: (async () => {
        throw errno("ENOTSUP");
      }) as unknown,
      rename: (async (a: unknown, b: unknown) => {
        createFirst(b);
        return real.rename(a, b);
      }) as unknown,
      open: (async (f: unknown, ...rest: unknown[]) => {
        createFirst(f);
        return real.open(f, ...rest);
      }) as unknown,
    }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.ok(created, "the other program created the file at the publish step");
      assert.equal(res.ok, true, res.message);
      assert.ok(res.backupPath && readFileSync(res.backupPath, "utf8") === theirs, "its file was backed up before the update");
    });
    assert.deepEqual(servers(file), ["theirs", "vibe-edit"], "the other program's server is still there");
  });

  test("a lock another process creates at the moment of publishing is never replaced", { skip: !posix && "POSIX processes" }, async () => {
    const p = sandbox();
    const lock = path.join(p.userHome, "dir", "file.vibe-edit-lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    const other = liveProcess();
    const theirs = owner(other.pid!, "theirs");
    let created = false;
    const createFirst = (dest: unknown) => {
      if (!created && String(dest) === lock) {
        created = true;
        writeFileSync(lock, theirs);
      }
    };
    try {
      await patched({
        link: (async () => {
          throw errno("ENOTSUP");
        }) as unknown,
        rename: (async (a: unknown, b: unknown) => {
          createFirst(b);
          return real.rename(a, b);
        }) as unknown,
        open: (async (f: unknown, ...rest: unknown[]) => {
          createFirst(f);
          return real.open(f, ...rest);
        }) as unknown,
      }, async () => {
        await assert.rejects(acquireLock(lock, { busy: "busy", timeoutMs: 300 }), /busy/);
      });
      assert.ok(created);
      assert.equal(readFileSync(lock, "utf8"), theirs, "the other process still owns its lock");
      assert.deepEqual(hidden(lock), [], "no temporary lock file left");
    } finally {
      other.kill();
    }
  });

  for (const fault of ["unreadable", "removed"] as const) {
    /** At the publish step the other program creates `dest`, and the temporary file can no longer be read. */
    const createdAtPublish = (dest: string, theirs: string) => {
      let created = false;
      const link = async (a: unknown, b: unknown) => {
        if (!created && String(b) === dest) {
          created = true;
          writeFileSync(dest, theirs);
          if (fault === "unreadable") chmodSync(String(a), 0);
          else rmSync(String(a));
        }
        throw errno("ENOTSUP");
      };
      return { link, created: () => created };
    };

    test(`a config another program creates while the temporary file is ${fault} is kept byte for byte`, { skip: !posix && "POSIX permissions" }, async () => {
      const p = sandbox();
      const file = path.join(p.userHome, ".cursor", "mcp.json");
      mkdirSync(path.dirname(file), { recursive: true });
      const theirs = `${JSON.stringify({ mcpServers: { theirs: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`;
      const hook = createdAtPublish(file, theirs);
      await patched({ link: hook.link as unknown }, async () => {
        const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
        assert.ok(hook.created(), "the other program created the file at the publish step");
        assert.equal(res.ok, true, res.message);
        assert.ok(res.backupPath, res.message);
        assert.deepEqual(readFileSync(res.backupPath), Buffer.from(theirs), "its file was backed up byte for byte");
      });
      assert.deepEqual(servers(file), ["theirs", "vibe-edit"], "the other program's server is still there");
    });

    test(`a lock another process creates while the temporary lock is ${fault} is kept byte for byte`, { skip: !posix && "POSIX processes" }, async () => {
      const p = sandbox();
      const lock = path.join(p.userHome, "dir", "file.vibe-edit-lock");
      mkdirSync(path.dirname(lock), { recursive: true });
      const other = liveProcess();
      const theirs = owner(other.pid!, "theirs");
      const hook = createdAtPublish(lock, theirs);
      try {
        await patched({ link: hook.link as unknown }, async () => {
          await assert.rejects(acquireLock(lock, { busy: "busy", timeoutMs: 300 }), /busy/);
        });
        assert.ok(hook.created());
        assert.equal(readFileSync(lock, "utf8"), theirs, "the other process still owns its lock");
        assert.deepEqual(hidden(lock), [], "no temporary lock file left");
      } finally {
        other.kill();
      }
    });
  }
});

describe("putting another program's save back", () => {
  /** Start a repair where another program saves into the file at the swap, so its save must be put back. */
  function saveAtSwap(p: Paths, file: string) {
    const target = realpathSync(file);
    const doc = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
    doc.mcpServers.added = { command: "/usr/bin/false", args: [] };
    const theirs = `${JSON.stringify(doc, null, 2)}\n`;
    let saved = false;
    const rename = async (a: unknown, b: unknown) => {
      if (!saved && String(b) === target && String(a).endsWith(".tmp")) {
        saved = true;
        writeFileSync(file, theirs);
      }
      return real.rename(a, b);
    };
    return { target, theirs, rename, saved: () => saved };
  }

  test("a newer save written while the earlier one is put back is kept, and nothing is written over it", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": stale(p) });
    const swap = saveAtSwap(p, file);
    const newest = `${JSON.stringify({ mcpServers: { newest: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`;
    let late = false;
    await patched({
      rename: (async (a: unknown, b: unknown) => {
        // The other program saves again, in place, right as Vibe Edit puts its earlier save back.
        if (!late && String(b) === swap.target && path.basename(String(a)).includes("-displaced-")) {
          late = true;
          writeFileSync(file, newest);
        }
        return swap.rename(a, b);
      }) as unknown,
    }, async () => {
      const res = await repairClients(p, { env: LINUX });
      assert.ok(swap.saved() && late, "both saves happened");
      const r = res.repaired.cursor!;
      assert.equal(r.ok, false);
      assert.equal(r.changed, false);
      const kept = [file, ...(r.conflictPaths ?? [])].map((f) => readFileSync(f, "utf8"));
      assert.ok(kept.includes(newest), `the newest save is kept: ${r.message}`);
      assert.ok(kept.includes(swap.theirs), `the earlier save is kept: ${r.message}`);
      for (const f of r.conflictPaths ?? []) assert.ok(r.message.includes(f), `the message names ${f}`);
      assert.match(r.message, /Another program saved/);
    });
  });

  test("a newer save that lands before the put-back stays in place and every version is kept", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": stale(p) });
    const swap = saveAtSwap(p, file);
    const newest = `${JSON.stringify({ mcpServers: { newest: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`;
    let late = false;
    await patched({
      rename: swap.rename as unknown,
      readFile: (async (f: unknown, ...rest: unknown[]) => {
        const out = await real.readFile(f, ...rest);
        // The other program saves again right after Vibe Edit found its displaced save.
        if (!late && path.basename(String(f)).includes("-displaced-")) {
          late = true;
          writeFileSync(file, newest);
        }
        return out;
      }) as unknown,
    }, async () => {
      const res = await repairClients(p, { env: LINUX });
      assert.ok(late);
      const r = res.repaired.cursor!;
      assert.equal(r.ok, false);
      assert.equal(readFileSync(file, "utf8"), newest, "the newest save is still in the file");
      const kept = (r.conflictPaths ?? []).map((f) => readFileSync(f, "utf8"));
      assert.ok(kept.includes(swap.theirs), "the earlier save is kept");
      assert.ok(kept.some((t) => t.includes(launcherEntry(p).command)), "Vibe Edit's version is kept");
      for (const f of r.conflictPaths ?? []) assert.ok(r.message.includes(f), `the message names ${f}`);
    });
  });

  for (const code of ["EMLINK", "ENOTSUP"] as const) {
    const where = code === "EMLINK" ? "the live file cannot get a second name" : "the drive has no hard links";
    test(`when ${where}, the live file is left alone and the replaced save is kept as a named copy`, async () => {
      const p = sandbox();
      const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": stale(p) });
      const target = realpathSync(file);
      const doc = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
      doc.mcpServers.added = { command: "/usr/bin/false", args: [] };
      const theirs = `${JSON.stringify(doc, null, 2)}\n`;
      const newest = `${JSON.stringify({ mcpServers: { newest: { command: "/usr/bin/true", args: [] } } }, null, 2)}\n`;
      let saved = false;
      let swaps = 0;
      let late = false;
      await patched({
        link: (async (a: unknown, b: unknown) => {
          const name = path.basename(String(b));
          // The other program saves in place right as Vibe Edit keeps the file it is about to replace.
          if (!saved && name.includes("-displaced-")) {
            saved = true;
            writeFileSync(file, theirs);
          }
          if (code === "ENOTSUP" || name.includes("-current-")) throw errno(code);
          return real.link(a, b);
        }) as unknown,
        rename: (async (a: unknown, b: unknown) => {
          // It saves again, in place, if anything is renamed over the live file after the swap.
          if (saved && String(b) === target && swaps++ > 0) {
            late = true;
            writeFileSync(file, newest);
          }
          return real.rename(a, b);
        }) as unknown,
      }, async () => {
        const res = await repairClients(p, { env: LINUX });
        assert.ok(saved, "the other program saved during the swap");
        const r = res.repaired.cursor!;
        assert.equal(r.ok, false, r.message);
        const kept = [file, ...(r.conflictPaths ?? [])].map((f) => readFileSync(f, "utf8"));
        if (late) assert.ok(kept.includes(newest), `the second save is kept: ${r.message}`);
        assert.equal(late, false, "nothing was renamed over the live file");
        assert.equal(r.changed, true);
        assert.ok(readFileSync(file, "utf8").includes(launcherEntry(p).command), "the live file still holds Vibe Edit's version");
        assert.ok((r.conflictPaths ?? []).map((f) => readFileSync(f, "utf8")).includes(theirs), "the replaced save is kept as a named copy");
        for (const f of r.conflictPaths ?? []) assert.ok(r.message.includes(f), `the message names ${f}`);
        assert.match(r.message, /Another program saved/);
        assert.doesNotMatch(r.message, /was put back/);
      });
    });
  }
});

describe("a replaced file that cannot be read back", () => {
  test("the result says the update is in place and names both copies with the real error", async () => {
    const p = sandbox();
    const file = cursorFile(p, { other: { command: "/usr/bin/true", args: [] }, "vibe-edit": stale(p) });
    const original = readFileSync(file);
    await patched({
      readFile: (async (f: unknown, ...rest: unknown[]) => {
        if (path.basename(String(f)).includes("-displaced-")) throw errno("EIO");
        return real.readFile(f, ...rest);
      }) as unknown,
    }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.equal(res.changed, true, res.message);
      assert.match(res.message, /EIO/);
      assert.doesNotMatch(res.message, /saved .*twice|more than once/);
      assert.ok(res.backupPath && res.message.includes(res.backupPath), "the message names the backup");
      assert.ok(res.conflictPath && res.message.includes(res.conflictPath), "the message names the replaced file");
      assert.deepEqual(readFileSync(res.backupPath!), original);
      assert.ok(existsSync(res.conflictPath!));
    });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).mcpServers["vibe-edit"].command, launcherEntry(p).command);
  });

  test("when the config cannot be read back either, the result says so instead of guessing", async () => {
    const p = sandbox();
    const file = cursorFile(p, { "vibe-edit": stale(p) });
    const target = realpathSync(file);
    let swapped = false;
    await patched({
      rename: (async (a: unknown, b: unknown) => {
        if (String(b) === target) swapped = true;
        return real.rename(a, b);
      }) as unknown,
      readFile: (async (f: unknown, ...rest: unknown[]) => {
        if (path.basename(String(f)).includes("-displaced-")) throw errno("EIO");
        if (swapped && String(f) === target) throw errno("EACCES");
        return real.readFile(f, ...rest);
      }) as unknown,
    }, async () => {
      const res = await connectClient("cursor", p, { skills: false, env: LINUX, launcher: false });
      assert.equal(res.ok, false);
      assert.equal(res.changed, undefined, "the state is not guessed");
      assert.match(res.message, /EIO/);
      assert.match(res.message, /EACCES/);
      assert.ok(res.backupPath && res.message.includes(res.backupPath));
      assert.ok(res.conflictPath && res.message.includes(res.conflictPath));
    });
  });
});

describe("one owner per lock", () => {
  test("a lock with this process's PID and a token it does not hold is busy", async () => {
    const p = sandbox();
    const lock = write(path.join(p.userHome, "f.vibe-edit-lock"), owner(process.pid, "another-thread"));
    await assert.rejects(acquireLock(lock, { busy: "busy", timeoutMs: 200 }), /busy/);
    assert.equal(readFileSync(lock, "utf8"), owner(process.pid, "another-thread"));
  });

  test("a worker thread cannot take a lock the main thread holds", async () => {
    const p = sandbox();
    const lock = path.join(p.userHome, "w", "f.vibe-edit-lock");
    const h = await acquireLock(lock, { busy: "busy" });
    try {
      const code = `
        const { workerData, parentPort } = require("node:worker_threads");
        import(workerData.url)
          .then((m) => m.acquireLock(workerData.lock, { busy: "busy", timeoutMs: 300 }))
          .then(() => parentPort.postMessage("acquired"), (e) => parentPort.postMessage("refused: " + e.message));`;
      const w = new Worker(code, { eval: true, workerData: { url: new URL("../setup-files.js", import.meta.url).href, lock } });
      const got = await new Promise<string>((resolve, reject) => {
        w.once("message", resolve);
        w.once("error", reject);
      });
      await w.terminate();
      assert.equal(got, "refused: busy");
      assert.ok(readFileSync(lock, "utf8").includes(h.token), "the main thread still owns the lock");
    } finally {
      assert.equal(await releaseLock(h), undefined);
    }
    assert.equal(existsSync(lock), false);
  });

  test("a live writer that takes the lock after a dead owner was seen keeps it", { skip: !posix && "POSIX processes" }, async () => {
    const p = sandbox();
    const dead = deadPid();
    const lock = write(path.join(p.userHome, "r", "f.vibe-edit-lock"), owner(dead, "dead"));
    const w = liveProcess();
    const writer = owner(w.pid!, "writer");
    const kill = process.kill;
    let raced = false;
    // Right after this contender finds the owner gone, another one takes the lock over and a live writer takes it.
    process.kill = ((pid: number, sig?: string | number) => {
      if (!raced && pid === dead) {
        raced = true;
        writeFileSync(lock, writer);
      }
      return kill.call(process, pid, sig as number);
    }) as typeof process.kill;
    try {
      await patched({
        link: (async (a: unknown, b: unknown) => {
          // A third acquisition lands before any put-back of a lock that was moved by mistake.
          if (String(b) === lock && String(a).includes(".stale-")) writeFileSync(lock, owner(w.pid!, "third"));
          return real.link(a, b);
        }) as unknown,
      }, async () => {
        await assert.rejects(acquireLock(lock, { busy: "busy", timeoutMs: 300 }), /busy/);
      });
      assert.ok(raced);
      assert.equal(readFileSync(lock, "utf8"), writer, "the live writer still owns the lock");
      assert.deepEqual(readdirSync(path.dirname(lock)), [path.basename(lock)], "no takeover guard or moved lock left");
    } finally {
      process.kill = kill;
      w.kill();
    }
  });

  test("a takeover guard left by a process that exited does not block the takeover", async () => {
    const p = sandbox();
    const lock = write(path.join(p.userHome, "g", "f.vibe-edit-lock"), owner(deadPid(), "dead"));
    const guard = write(`${lock}.takeover`, owner(deadPid(), "guard"));
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(guard, old, old);
    const h = await acquireLock(lock, { busy: "busy", timeoutMs: 2000 });
    assert.ok(readFileSync(lock, "utf8").includes(h.token));
    assert.equal(await releaseLock(h), undefined);
    assert.deepEqual(readdirSync(path.dirname(lock)), [], "no guard, lock or moved file left");
  });
});

describe("skill backups keep links", () => {
  test("a relative link stays relative in the backup, and a link changed right before the swap is kept", { skip: !posix && "POSIX symlinks" }, async () => {
    const p = sandbox();
    const dir = path.join(p.userHome, ".claude", "skills");
    const skill = path.dirname(await prepareSkillUpgrade(p, dir, "vibe-edit-captions", "previous"));
    await patched({
      rename: (async (a: unknown, b: unknown) => {
        // The user points the link somewhere else right before the edited copy is moved aside.
        if (String(a) === skill && path.basename(String(b)).includes("-old-")) {
          writeFileSync(path.join(skill, "a.md"), "first");
          writeFileSync(path.join(skill, "b.md"), "second");
          symlinkSync("a.md", path.join(skill, "notes.md"));
          rmSync(path.join(skill, "notes.md"));
          symlinkSync("b.md", path.join(skill, "notes.md"));
        }
        return real.rename(a, b);
      }) as unknown,
    }, async () => {
      const res = await installSkillSet(p, dir, { set: "core" });
      assert.deepEqual(res.updated, []);
      assert.deepEqual(res.kept, ["vibe-edit-captions"]);
      assert.equal(readlinkSync(path.join(skill, "notes.md")), "b.md");
      const backup = res.backups[0];
      const link = path.join(backup, "notes.md");
      assert.ok(lstatSync(link).isSymbolicLink(), "the backup holds a link, not a copy");
      assert.equal(readlinkSync(link), "b.md", "the backup keeps the newer link target as written");
      assert.equal(readFileSync(link, "utf8"), "second", "the link still reads inside the backup");
      assert.match(res.warnings?.join(" ") ?? "", /changed while it was being saved/);
    });
  });
});
