import { test } from "node:test";
import assert from "node:assert/strict";
// Load the CLI through its extension hook, the way cli.ts does, so the command modules
// initialize in the same order as in the real binary.
import { EXTENSION_COMMANDS as PLAN_COMMANDS, type CliApi, type CliContext } from "../cli-ext.js";
import type { Paths } from "../paths.js";

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

function fakeContext(reply: (c: Call) => unknown = () => ({ ok: true })): { ctx: CliContext; calls: Call[] } {
  const calls: Call[] = [];
  const api: CliApi = {
    async request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
      const call = { method, path: apiPath, body };
      calls.push(call);
      return reply(call) as T;
    },
  };
  const ctx: CliContext = { paths: {} as Paths, asJson: true, api: async () => api };
  return { ctx, calls };
}

async function quiet<T>(fn: () => Promise<T>): Promise<{ value: T; printed: string[] }> {
  const printed: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => printed.push(args.map(String).join(" "));
  try {
    return { value: await fn(), printed };
  } finally {
    console.log = original;
  }
}

test("plan commands are registered as CLI extensions", () => {
  for (const name of ["plan", "edit", "render", "compose", "mix"]) assert.ok(PLAN_COMMANDS[name]?.usage, name);
});

test("edit add sends one source-time edit with parsed flags", async () => {
  const { ctx, calls } = fakeContext();
  await quiet(() => PLAN_COMMANDS.edit.run(
    ["add", "p1", "zoom", "--start", "1.5", "--end", "3", "--params", '{"scale":1.3}', "--label", "Punch in", "--mix", "short"], ctx));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/api/projects/p1/plan/edits");
  assert.deepEqual(calls[0].body, {
    mixId: "short",
    edits: [{ kind: "zoom", srcStart: 1.5, srcEnd: 3, params: { scale: 1.3 }, label: "Punch in" }],
  });
});

test("edit add --output-time asks the server to map output time", async () => {
  const { ctx, calls } = fakeContext();
  await quiet(() => PLAN_COMMANDS.edit.run(["add", "p1", "music", "--start", "0", "--output-time"], ctx));
  assert.equal((calls[0].body as { timeBase?: string }).timeBase, "output");
});

test("edit keep sends every id as one linked review", async () => {
  const { ctx, calls } = fakeContext();
  await quiet(() => PLAN_COMMANDS.edit.run(["keep", "p1", "e1", "e2", "--note", "looks right"], ctx));
  assert.deepEqual(calls[0], {
    method: "POST", path: "/api/projects/p1/plan/edits/review",
    body: { editIds: ["e1", "e2"], decision: "keep", note: "looks right" },
  });
});

test("render defaults to a final render and waits for the job", async () => {
  let polls = 0;
  const { ctx, calls } = fakeContext((c) => {
    if (c.method === "POST") return { job: { id: "j1", status: "queued", progressPct: 0, stageLabel: "Queued" } };
    polls++;
    return { job: { id: "j1", status: "succeeded", progressPct: 100, stageLabel: "Done", result: { url: "/r.mp4" } } };
  });
  const { printed } = await quiet(() => PLAN_COMMANDS.render.run(["p1", "--range", "2-4", "--include-proposed"], ctx));
  assert.deepEqual(calls[0].body, { mode: "final", range: "2-4", includeProposed: true });
  assert.equal(polls, 1);
  assert.match(printed.join("\n"), /\/r\.mp4/);
});

test("render --preview reports a failed job as an error", async () => {
  const { ctx } = fakeContext((c) => c.method === "POST"
    ? { job: { id: "j2", status: "queued", progressPct: 0, stageLabel: "Queued" } }
    : { job: { id: "j2", status: "failed", progressPct: 40, stageLabel: "Render", error: "Source file is missing" } });
  await assert.rejects(() => quiet(() => PLAN_COMMANDS.render.run(["p1", "--preview"], ctx)), /Source file is missing/);
});

test("bad input fails before any request", async () => {
  const { ctx, calls } = fakeContext();
  await assert.rejects(() => PLAN_COMMANDS.edit.run(["add", "p1", "zoom"], ctx), /--start/);
  await assert.rejects(() => PLAN_COMMANDS.edit.run(["add", "p1", "zoom", "--start", "x"], ctx), /must be a number/);
  await assert.rejects(() => PLAN_COMMANDS.edit.run(["add", "p1", "zoom", "--start", "1", "--params", "[1]"], ctx), /JSON object/);
  await assert.rejects(() => PLAN_COMMANDS.mix.run(["create", "p1", "--name", "Short"], ctx), /--aspect/);
  await assert.rejects(() => PLAN_COMMANDS.compose.run(["plan.json"], ctx), /usage/);
  assert.equal(calls.length, 0);
});

test("mix create and plan undo route to the right endpoints", async () => {
  const { ctx, calls } = fakeContext();
  await quiet(async () => {
    await PLAN_COMMANDS.mix.run(["create", "p1", "--name", "Short", "--aspect", "9:16", "--platform", "shorts"], ctx);
    await PLAN_COMMANDS.plan.run(["undo", "p1"], ctx);
    await PLAN_COMMANDS.plan.run(["validate", "p1", "--mix", "short"], ctx);
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
    "POST /api/projects/p1/mixes", "POST /api/projects/p1/plan/undo", "POST /api/projects/p1/plan/validate",
  ]);
  assert.deepEqual(calls[0].body, { name: "Short", aspect: "9:16", platform: "shorts" });
  assert.deepEqual(calls[2].body, { mixId: "short" });
});
