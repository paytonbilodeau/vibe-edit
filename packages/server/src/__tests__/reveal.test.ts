import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { reveal, revealCommands, useRevealRunner, type RevealCommand } from "../routes-reveal.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-reveal-test-"));
const paths = resolvePaths({ home: tmp, userHome: path.join(tmp, "home") });
const ctx = createContext(paths);
const app = createApp(ctx);
after(() => {
  useRevealRunner();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("each platform selects the file without a shell", () => {
  const file = path.join("/library", "exports", "My cut; rm -rf.mp4");
  assert.deepEqual(revealCommands(file, "darwin"), [{ command: "open", args: ["-R", file] }]);
  assert.deepEqual(revealCommands("C:\\lib\\exports\\a b.mp4", "win32"),
    [{ command: "explorer.exe", args: ["/select,C:\\lib\\exports\\a b.mp4"] }]);
  const linux = revealCommands(file, "linux");
  assert.equal(linux[0].command, "dbus-send");
  assert.ok(linux[0].args.some((arg) => arg.startsWith("array:string:file:///") && arg.includes("My%20cut")));
  assert.deepEqual(linux[1], { command: "xdg-open", args: [path.dirname(file)] });
});

test("the next command is tried when one fails, and a miss is reported", async () => {
  const seen: string[] = [];
  useRevealRunner(async (step) => {
    seen.push(step.command);
    return step.command === "xdg-open";
  });
  assert.equal(await reveal("/library/exports/a.mp4", "linux"), true);
  assert.deepEqual(seen, ["dbus-send", "xdg-open"]);
  useRevealRunner(async () => false);
  assert.equal(await reveal("/library/exports/a.mp4", "darwin"), false);
});

test("only a file in the project's exports folder can be shown", async () => {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(tmp, "a.mp4")]);
  const { id } = await ctx.store.create({ name: "Example", sourceVideoPath: path.join(tmp, "a.mp4") });
  const post = (name: unknown) => app.request(`/api/projects/${id}/exports/reveal`, { method: "POST", body: JSON.stringify({ name }) });
  const shown: RevealCommand[] = [];
  useRevealRunner(async (step) => {
    shown.push(step);
    return true;
  });
  assert.equal((await post("final.mp4")).status, 404); // no exports folder yet

  const exportsDir = path.join(ctx.store.dir(id), "exports");
  mkdirSync(path.join(exportsDir, "plates"), { recursive: true });
  writeFileSync(path.join(exportsDir, "final.mp4"), "video");
  writeFileSync(path.join(exportsDir, "plates", "p1.mov"), "plate");
  writeFileSync(path.join(exportsDir, ".hidden.mp4"), "hidden");
  writeFileSync(path.join(ctx.store.dir(id), "project.secret"), "state");
  writeFileSync(path.join(tmp, "outside.mp4"), "outside");
  symlinkSync(path.join(tmp, "outside.mp4"), path.join(exportsDir, "link.mp4"));

  for (const name of ["../project.secret", "/etc/hosts", ".hidden.mp4", "link.mp4", "missing.mp4", path.join(tmp, "outside.mp4")]) {
    const res = await post(name);
    assert.ok(res.status === 403 || res.status === 404, `${name} gave ${res.status}`);
  }
  assert.equal((await post("")).status, 400);
  assert.equal((await post(7)).status, 400);
  assert.equal(shown.length, 0);

  const ok = await post("plates/p1.mov");
  assert.equal(ok.status, 200);
  assert.equal(shown.length, 1);
  const target = shown[0].args.join(" ");
  assert.ok(target.includes("p1.mov") || target.includes("plates"));

  useRevealRunner(async () => false);
  const failed = await post("final.mp4");
  assert.equal(failed.status, 501);
  assert.match(JSON.stringify(await failed.json()), /Copy the path/);
});
