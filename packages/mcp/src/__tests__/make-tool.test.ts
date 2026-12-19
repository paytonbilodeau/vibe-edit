import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LEAN_TOOLS } from "../catalog.js";
import type { VibeApi } from "../client.js";
import { createMcpServer, TOOLS } from "../index.js";
import { MAKE_TOOLS } from "../tools-make.js";

/** vibe_make starts the road from a recording to a finished video as one background job. */

const recording = path.resolve("/recordings/talk.mp4");
const out = path.resolve("/recordings/final.mp4");
const make = MAKE_TOOLS.find((t) => t.name === "vibe_make")!;

function stub() {
  const calls: unknown[][] = [];
  const api = {
    request: async (...a: unknown[]) => {
      calls.push(a);
      return { job: { id: "job-1", kind: "make", status: "queued", progressPct: 0, logs: [] }, projectId: "talk-1", reused: false };
    },
  } as unknown as VibeApi;
  return { api, calls };
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

test("vibe_make is a registered tool outside the default listing, with a one-line description", () => {
  assert.ok(TOOLS.some((t) => t.name === "vibe_make"));
  assert.equal(LEAN_TOOLS.has("vibe_make"), false);
  assert.ok(make.description.length > 40 && !make.description.includes("\n"));
  assert.doesNotMatch(make.description, /\u2014/);
  assert.deepEqual(Object.keys(make.inputSchema).sort(), ["level", "micProfile", "out", "sourceVideoPath"]);
  assert.equal(make.annotations.readOnlyHint, false);
  assert.equal(make.annotations.destructiveHint, false);
});

test("it starts one job on the make route and returns the job and the project", async () => {
  const { api, calls } = stub();
  const reply = await make.handler(api, { sourceVideoPath: recording }) as { job: { id: string }; projectId: string; next: string };
  assert.deepEqual(calls, [["POST", "/api/make", { sourceVideoPath: recording }]]);
  assert.deepEqual(reply.job, { id: "job-1", kind: "make", status: "queued" });
  assert.equal(reply.projectId, "talk-1");
  assert.match(reply.next, /vibe_job/);
  assert.match(reply.next, /outputPath/);

  const all = stub();
  await make.handler(all.api, { sourceVideoPath: recording, level: "tight", micProfile: "wireless", out });
  assert.deepEqual(all.calls, [["POST", "/api/make", { sourceVideoPath: recording, level: "tight", micProfile: "wireless", out }]]);
});

test("paths must be absolute and the output must be an MP4", async () => {
  const { api, calls } = stub();
  await assert.rejects(async () => make.handler(api, { sourceVideoPath: "talk.mp4" }), /sourceVideoPath must be an absolute path/);
  await assert.rejects(async () => make.handler(api, { sourceVideoPath: recording, out: "final.mp4" }), /out must be an absolute path/);
  await assert.rejects(async () => make.handler(api, { sourceVideoPath: recording, out: path.resolve("/recordings/final.mov") }), /out must end in \.mp4/);
  assert.equal(calls.length, 0);
});

test("it runs by name and through vibe_call, and rejects a bad level", async () => {
  const { api, calls } = stub();
  const server = createMcpServer(api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(b);

  const listed = (await client.listTools()).tools.map((t) => t.name);
  assert.equal(listed.includes("vibe_make"), false, "not in the default listing");
  const schema = JSON.parse(text(await client.callTool({ name: "vibe_list_tools", arguments: { name: "vibe_make" } })));
  assert.match(JSON.stringify(schema), /sourceVideoPath/);

  const direct = JSON.parse(text(await client.callTool({ name: "vibe_make", arguments: { sourceVideoPath: recording, micProfile: "auto" } })));
  assert.equal(direct.job.id, "job-1");
  assert.equal(direct.projectId, "talk-1");
  const nested = JSON.parse(text(await client.callTool({ name: "vibe_call", arguments: { name: "vibe_make", arguments: { sourceVideoPath: recording, level: "conservative" } } })));
  assert.equal(nested.projectId, "talk-1");
  assert.deepEqual(calls.map((c) => c[2]), [
    { sourceVideoPath: recording, micProfile: "auto" },
    { sourceVideoPath: recording, level: "conservative" },
  ]);

  const bad = await client.callTool({ name: "vibe_make", arguments: { sourceVideoPath: recording, level: "fast" } });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 2);
});
