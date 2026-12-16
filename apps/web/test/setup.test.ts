import assert from "node:assert/strict";
import { test } from "node:test";
import { atLogEnd, setupPreview, type SetupPlan } from "../src/setup.ts";

const plan: SetupPlan = {
  installs: { commandLines: ["install speech"], message: "Nothing was installed." },
  launcher: "/home/editor/bin/vibe-edit",
  clients: [{ name: "Local app", configPath: "/home/editor/config.json", current: false }],
  skills: { names: ["dialogue"], dirs: ["/home/editor/skills"] },
  sample: true,
};

test("setup separates the commands to copy from the paths and sample cut", () => {
  const preview = setupPreview(plan);
  assert.deepEqual(preview.lines, ["install speech"]);
  assert.deepEqual(preview.files, [
    "Launcher: /home/editor/bin/vibe-edit", "Local app: /home/editor/config.json", "Skills: /home/editor/skills",
  ]);
  assert.match(preview.notes.join(" "), /Restart.*dialogue.*sample/);
});

test("setup can connect apps and check the sample when the tools are installed", () => {
  const ready = setupPreview({ ...plan, installs: { message: "Already installed." } });
  assert.deepEqual(ready.lines, []);
  assert.ok(ready.files.some((line) => line.includes("Local app")));
  const absent = setupPreview({ ...plan, clients: [], skills: { names: [], dirs: [] }, sample: false });
  assert.equal(absent.files.length, 1);
  assert.match(absent.notes.join(" "), /No AI apps found/);
  assert.doesNotMatch(absent.notes.join(" "), /sample/);
});

test("the setup log follows the bottom and pauses when the reader scrolls up", () => {
  const log = { scrollHeight: 1000, clientHeight: 180 };
  assert.equal(atLogEnd({ ...log, scrollTop: 819.5 }), true);
  assert.equal(atLogEnd({ ...log, scrollTop: 700 }), false);
  assert.equal(atLogEnd({ ...log, scrollTop: 820 }), true);
});
