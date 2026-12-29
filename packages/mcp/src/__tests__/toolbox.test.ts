import assert from "node:assert/strict";
import { test } from "node:test";
import { advertised } from "../catalog.js";
import { TOOLS } from "../index.js";

test("toolbox is a non-default read with a strict schema and a network-aware route", async () => {
  const get = (name: string) => TOOLS.find(t => t.name === name)!;
  const name = "vibe_toolbox";
  const t = get(name);
  assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.openWorldHint], [true, false, true]);
  assert.ok(!advertised(TOOLS, "lean").some(x => x.name === name));
  const seen: unknown[][] = [];
  const api = { request: async (...args: unknown[]) => { seen.push(args); return {}; } } as never;
  const schema = await get("vibe_list_tools").handler(api, { name }) as { inputSchema: { properties: Record<string, unknown> } };
  assert.deepEqual(Object.keys(schema.inputSchema.properties).sort(), ["goals", "includeUnrelated", "names", "page", "refresh"]);
  await assert.rejects(get("vibe_read").handler(api, { name }), /vibe_call/);
  for (const args of [{ goals: "agent" }, { goals: ["other"] }, { page: 0 }, { names: ["bad,tool"] },
    { names: Array(5).fill("ffmpeg") }, { refresh: "yes" }, { url: "https://example.org" }, { confirm: true }]) {
    await assert.rejects(get("vibe_call").handler(api, { name, arguments: args }), /vibe_toolbox/);
  }
  assert.equal(seen.length, 0);
  const previous = process.env.VIBE_EDIT_NO_TOOLBOX_NETWORK;
  try {
    delete process.env.VIBE_EDIT_NO_TOOLBOX_NETWORK;
    await t.handler(api, {});
    await t.handler(api, { names: ["FFmpeg/FFmpeg", "whisperx"], page: 2 });
    await get("vibe_call").handler(api, { name, arguments: { goals: ["motion", "3d"], refresh: true, includeUnrelated: true } });
    process.env.VIBE_EDIT_NO_TOOLBOX_NETWORK = "1";
    await t.handler(api, { refresh: true });
  } finally {
    if (previous === undefined) delete process.env.VIBE_EDIT_NO_TOOLBOX_NETWORK;
    else process.env.VIBE_EDIT_NO_TOOLBOX_NETWORK = previous;
  }
  assert.deepEqual(seen, [
    ["GET", "/api/setup/toolbox"],
    ["GET", "/api/setup/toolbox?names=FFmpeg%2FFFmpeg%2Cwhisperx&page=2"],
    ["GET", "/api/setup/toolbox?goals=motion%2C3d&refresh=true&includeUnrelated=true"],
    ["GET", "/api/setup/toolbox?refresh=true&offline=true"],
  ]);
});
