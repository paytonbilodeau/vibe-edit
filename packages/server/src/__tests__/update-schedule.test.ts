import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ensureLauncher, launcherPath } from "../launcher.js";
import { resolvePaths, type Paths } from "../paths.js";
import { recordWeeklyCheck, recordWeeklyState, weeklyStatus, weeklyTask } from "../update-schedule.js";

const root = mkdtempSync(path.join(os.tmpdir(), "vibe-weekly-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const library = () => resolvePaths({ home: mkdtempSync(path.join(root, "a user's library ")), userHome: root });
const session = { client: "codex", model: "example/model-2", effort: "xhigh" };
const selection = ["--client", session.client, "--model", session.model, "--effort", session.effort];
const verify = ["verify", ...selection];
function simulatedTask({ id, timeZone, rrule, prompt, nextAt }: ReturnType<typeof weeklyTask>) {
  return { id, enabled: true, ...session, timeZone, rrule, prompt, nextAt };
}
function cli(paths: Paths, args: string[], ok = true, input = "", now?: number) {
  const clock = now === undefined ? [] : ["--import", "data:text/javascript," + encodeURIComponent(
    `import { mock } from "node:test"; mock.timers.enable({ apis: ["Date"], now: ${now} });`)];
  const run = spawnSync(process.execPath, [...clock, paths.cliPath, "weekly", ...args, "--json"], {
    encoding: "utf8", input, timeout: 15000,
    env: { ...process.env, HOME: root, USERPROFILE: root, VIBE_EDIT_USER_HOME: root, VIBE_EDIT_HOME: paths.home },
  });
  if (run.error) throw run.error;
  assert.equal(run.status, ok ? 0 : 1, run.stderr || run.stdout);
  return ok ? JSON.parse(run.stdout) : run.stderr;
}

test("a plan is read-only, tied to a stable local launcher and has no guessed model", async () => {
  const p = library();
  assert.equal(weeklyTask(p).action, "blocked");
  assert.deepEqual(readdirSync(p.home), []);
  await ensureLauncher(p);
  const empty = cli(p, []);
  assert.equal(empty.client, "cli");
  assert.equal(empty.model, null);
  assert.equal(empty.effort, null);
  assert.equal(empty.action, "needs-session");
  assert.equal(empty.prompt, null);
  const plan = cli(p, selection);
  assert.equal(plan.action, "find-or-create");
  assert.equal(plan.launcher, launcherPath(p));
  assert.ok(plan.prompt.includes(JSON.stringify(plan.launcher)));
  assert.match(plan.prompt, /weekly status --json/);
  assert.match(plan.prompt, /update --apply --json/);
  assert.equal(plan.slot, "Sunday 08:00");
  assert.match(plan.rrule, /BYDAY=SU;BYHOUR=8;BYMINUTE=0/);
  assert.deepEqual(readdirSync(p.home), ["bin"]);
  assert.notEqual(weeklyStatus(library()).id, plan.id);
  const alias = path.join(root, "library-alias");
  symlinkSync(p.home, alias, "junction");
  assert.equal(weeklyStatus({ home: alias }).id, plan.id);
  writeFileSync(launcherPath(p), "unrelated");
  assert.equal(weeklyTask(p).action, "blocked");
});

test("verify rejects absent, duplicate, disabled, mismatched and raw host data without a receipt", async () => {
  const p = library();
  await ensureLauncher(p);
  const plan = cli(p, selection);
  const task = simulatedTask(plan);
  const input = JSON.stringify([task]);
  cli(p, [...verify, "--verified", "--actual-model", task.model, "--actual-effort", task.effort,
    "--id", task.id, "--zone", task.timeZone], false, input);
  for (const i of [1, 3, 5]) cli(p, verify.filter((_, n) => n !== i && n !== i + 1), false, input);
  for (const bad of ["", "private-raw-value", " ".repeat(16385), JSON.stringify(task), "[]", JSON.stringify([task, task]),
    JSON.stringify([task, { ...task, enabled: false }]), JSON.stringify([{ ...task, apiKey: "private-raw-value" }])]) {
    const error = cli(p, verify, false, bad);
    assert.match(error, /Cannot verify/);
    assert.doesNotMatch(error, /private-raw-value/);
  }
  for (const wrong of [{ id: "other" }, { enabled: false }, { enabled: "true" }, { client: "other" },
    { model: "other" }, { effort: "low" }, { timeZone: task.timeZone === "UTC" ? "Asia/Tokyo" : "UTC" },
    { rrule: task.rrule.replace("SU", "MO") }, { prompt: task.prompt + " private-raw-value" },
    { nextAt: "yesterday" }, { nextAt: task.nextAt.replace(".000Z", ".0001Z") }, { nextAt: task.nextAt.slice(0, -1) },
    { nextAt: new Date(Date.parse(task.nextAt) + 7 * 86400000).toISOString() },
    ...Object.keys(task).map(key => ({ [key]: undefined }))]) {
    const error = cli(p, verify, false, JSON.stringify([{ ...task, ...wrong }]));
    assert.match(error, /Cannot verify/);
    assert.doesNotMatch(error, /private-raw-value/);
  }
  cli(p, verify.map(x => x === "codex" ? "cli" : x), false, JSON.stringify([{ ...task, client: "cli" }]));
  writeFileSync(launcherPath(p), "unrelated");
  cli(p, verify, false, input);
  assert.deepEqual(readdirSync(p.home), ["bin"]);
});

test("one host owns the task across repeated verification, fallback and conflicting sessions", async () => {
  const p = library();
  await ensureLauncher(p);
  const task = simulatedTask(cli(p, selection));
  const input = JSON.stringify([task]);
  assert.equal(cli(p, verify, true, input).state, "verified");
  assert.equal(cli(p, selection).action, "read-back");
  assert.equal(cli(p, verify, true, input).state, "verified");
  const status = weeklyStatus(p);
  assert.equal(status.effective?.client, session.client);
  assert.equal(status.effective?.model, session.model);
  assert.equal(status.effective?.effort, "xhigh");
  assert.equal(status.lastCheckedAt, null);
  assert.equal(status.due, true);
  const receipt = path.join(p.home, "weekly-update.json");
  const contents = readFileSync(receipt, "utf8");
  assert.ok(!contents.includes(p.home));
  assert.doesNotMatch(contents, /prompt|token|--apply|apiKey|launcher|enabled|rrule|nextAt/i);
  for (const args of [["unsupported"], ["unsupported", "--client", "other"], ["blocked", "--client", "other"]]) {
    assert.equal(cli(p, args).state, "verified");
  }
  for (const key of ["client", "model", "effort"] as const) {
    const conflict = selection.map(x => x === session[key] ? "other" : x);
    assert.equal(cli(p, conflict).action, "blocked");
    cli(p, ["verify", ...conflict], false, JSON.stringify([{ ...task, [key]: "other" }]));
  }
  assert.equal(readFileSync(receipt, "utf8"), contents);
  assert.equal(cli(p, ["unsupported", "--client", session.client]).state, "blocked");
  assert.equal(cli(p, ["blocked", "--client", session.client]).state, "blocked");
  assert.deepEqual(weeklyStatus(p).effective, status.effective);
  assert.equal(weeklyTask(p, session).action, "read-back");
  assert.equal(cli(p, verify, true, input).state, "verified");
  assert.equal(cli(p, ["pause"]).due, false);
  cli(p, verify, false, input);
  cli(p, ["unsupported", "--client", "other"], false);
  assert.equal(weeklyTask(p).action, "skip");
  assert.equal(cli(p, ["disable"]).state, "disabled");
  await recordWeeklyCheck(p);
  assert.equal(weeklyStatus(p).state, "disabled");
  assert.equal(cli(p, ["enable"]).state, "pending");
});

test("a moved time zone needs fresh readback and an overlapping successful check preserves a pause", async () => {
  const p = library();
  await ensureLauncher(p);
  const plan = weeklyTask(p, session);
  const tasks = [simulatedTask(plan)];
  await recordWeeklyState(p, { action: "verify", ...session, tasks });
  const previous = process.env.TZ;
  try {
    process.env.TZ = plan.timeZone === "UTC" ? "Asia/Tokyo" : "UTC";
    assert.equal(weeklyStatus(p).state, "zone-changed");
    assert.equal(weeklyTask(p, session).action, "read-back");
    cli(p, verify, false, JSON.stringify(tasks));
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
  const now = new Date();
  await Promise.all([recordWeeklyState(p, { action: "pause" }), recordWeeklyCheck(p, now)]);
  const result = await recordWeeklyState(p, { action: "pause" });
  assert.equal(result.state, "paused");
  assert.equal(result.lastCheckedAt, now.toISOString());
  assert.equal(result.due, false);
});

test("missed local Sundays cross both DST transitions without fixed-duration drift", async () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    for (const [last, slot] of [["2026-03-01T13:00:00Z", "2026-03-08T12:00:00Z"],
      ["2026-10-25T12:00:00Z", "2026-11-01T13:00:00Z"]]) {
      const p = library();
      await ensureLauncher(p);
      const now = Date.parse(last);
      const task = simulatedTask(cli(p, selection, true, "", now));
      assert.equal(task.nextAt, new Date(slot).toISOString());
      const drift = new Date(now + 7 * 86400000).toISOString();
      cli(p, verify, false, JSON.stringify([{ ...task, nextAt: drift }]), now);
      assert.equal(cli(p, verify, true, JSON.stringify([{ ...task, nextAt: slot }]), now).state, "verified");
      await recordWeeklyCheck(p, new Date(last));
      const before = weeklyStatus(p, new Date(Date.parse(slot) - 1));
      assert.equal(before.due, false);
      assert.equal(before.nextAt, new Date(slot).toISOString());
      assert.equal(weeklyStatus(p, new Date(slot)).due, true);
      await recordWeeklyCheck(p, new Date(slot));
      assert.equal(weeklyStatus(p, new Date(slot)).due, false);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("fallback and paused states survive repeated checks and cannot silently re-enable", async () => {
  const p = library();
  assert.equal(cli(p, ["unsupported"]).due, true);
  await recordWeeklyCheck(p);
  assert.equal(cli(p, ["status"]).due, false);
  assert.equal(cli(p, ["blocked"]).state, "blocked");
  assert.equal(cli(p, ["disable"]).due, false);
  cli(p, ["unsupported"], false);
  assert.equal(weeklyStatus(p, new Date("2030-01-01")).due, false);
  const f = path.join(p.home, "weekly-update.json");
  writeFileSync(f, "{invalid");
  assert.equal(weeklyStatus(p).due, false);
  assert.equal(weeklyTask(p).action, "blocked");
  await assert.rejects(recordWeeklyCheck(p));
  assert.equal(readFileSync(f, "utf8"), "{invalid");
});

test("unexpected fields, placeholders, secrets and extra actions cannot reach the receipt", () => {
  const p = library();
  for (const args of [["--model", "sk-secret-example"], ["--model", "current"], ["--effort", "use a different host"],
    ["--client", "x", "--client", "y"], ["disable", "enable"], ["pause", "--verified"], ["verify", "--verified"]]) {
    const message = cli(p, args, false);
    assert.doesNotMatch(message, /sk-secret-example/);
  }
  assert.equal(existsSync(path.join(p.home, "weekly-update.json")), false);
});
