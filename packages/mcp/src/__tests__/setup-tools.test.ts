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
  assert.deepEqual(await calls({ repair: true }), [["POST", "/api/setup/clients/repair", {}]]);
  assert.deepEqual(await calls({ target: "detected", repair: true }), [["POST", "/api/setup/clients/repair", { target: "detected" }]]);
});
