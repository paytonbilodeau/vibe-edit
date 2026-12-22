import assert from "node:assert/strict";
import { test } from "node:test";
import { SETUP_TOOLS } from "../tools-setup.js";

/** The connect tool passes a named client to repair, so a repair never reaches other clients. */

const connect = SETUP_TOOLS.find((t) => t.name === "vibe_connect_agent")!;

async function calls(args: Record<string, unknown>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const api = { request: async (...a: unknown[]) => void seen.push(a) };
  await connect.handler(api as never, args);
  return seen;
}

test("a repair with a target repairs only that client", async () => {
  assert.deepEqual(await calls({ target: "cursor", repair: true, dryRun: true }), [["POST", "/api/setup/clients/repair", { dryRun: true, target: "cursor" }]]);
  await assert.rejects(calls({ repair: true }), /target/);
  await assert.rejects(calls({}), /target/);
  assert.deepEqual(await calls({ target: "detected", repair: true }), [["POST", "/api/setup/clients/repair", { target: "detected" }]]);
});

test("the setup tool forwards the same client, skill set and mode for preview and confirmation", async () => {
  const setup = SETUP_TOOLS.find((t) => t.name === "vibe_setup_install")!;
  const seen: unknown[] = [];
  const api = { request: async (...a: unknown[]) => { seen.push(a); return {}; } };
  const opts = { basic: true, client: "cursor", skillSet: "all", skills: true };
  for (const confirm of [false, true]) {
    await setup.handler(api as never, { toolId: "setup", ...opts, confirm });
    assert.deepEqual(seen.pop(), ["POST", "/api/setup/run", { ...opts, confirm }]);
  }
  await setup.handler(api as never, { toolId: "setup" });
  assert.deepEqual(seen.pop(), ["POST", "/api/setup/run", {}]);
  await assert.rejects(async () => setup.handler(api as never, { toolId: "recommended", basic: true }), /toolId setup/);
});
