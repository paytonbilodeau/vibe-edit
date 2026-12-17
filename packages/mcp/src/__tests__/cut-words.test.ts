import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { VibeApi } from "../client.js";
import { createMcpServer, TOOLS } from "../index.js";

type Call = { method: string; path: string; body?: unknown };

class StubApi implements VibeApi {
  calls: Call[] = [];
  async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path: p, body });
    return { ok: true } as T;
  }
}

async function connect(api: VibeApi): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(api);
  const client = new Client({ name: "test", version: "2.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

test("word and span cuts reach their routes and the older cut tools stay", async () => {
  const names = new Set(TOOLS.map((t) => t.name));
  for (const n of ["vibe_cut_words", "vibe_cut_span", "vibe_toggle_cut_range", "vibe_batch_edit_cuts", "vibe_tighten_range", "vibe_select_take"]) {
    assert.ok(names.has(n), n);
  }
  const api = new StubApi();
  const client = await connect(api);
  await client.callTool({ name: "vibe_cut_words", arguments: { projectId: "p1", phrase: "the long pause", occurrence: 2 } });
  assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/cuts/words", body: { phrase: "the long pause", occurrence: 2 } });
  await client.callTool({ name: "vibe_cut_words", arguments: { projectId: "p1", startWord: 3, endWord: 5, keep: true } });
  assert.deepEqual(api.calls.at(-1)!.body, { startWord: 3, endWord: 5, keep: true });
  await client.callTool({ name: "vibe_cut_span", arguments: { projectId: "p1", srcStart: 1, srcEnd: 2, kept: false, snap: "words" } });
  assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/cuts/span", body: { srcStart: 1, srcEnd: 2, kept: false, snap: "words" } });
  await client.callTool({ name: "vibe_tighten_range", arguments: { projectId: "p1", startSec: 1 } });
  assert.deepEqual(api.calls.at(-1)!.body, { startSec: 1 });
});

class ProjectApi extends StubApi {
  override async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    await super.request(method, p, body);
    const project = { id: "p1", cutRanges: Array.from({ length: 400 }, (_, i) => ({ id: `r${i}`, srcStart: i, srcEnd: i + 1, kept: true })) };
    return { project, span: { srcStart: 1, srcEnd: 2, startFrame: 30, endFrame: 60 }, changed: [{ srcStart: 1, srcEnd: 2, now: "cut" }],
      durationSec: { before: 400, after: 399 }, review: [], nextStep: "Render with vibe_apply_cut_feedback." } as T;
  }
}

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;

test("cut edits reply with what changed, not the whole project", async () => {
  const api = new ProjectApi();
  const client = await connect(api);
  for (const [name, args] of [
    ["vibe_cut_words", { projectId: "p1", phrase: "of course" }],
    ["vibe_cut_span", { projectId: "p1", srcStart: 1, srcEnd: 2, kept: false }],
    ["vibe_tighten_range", { projectId: "p1", startSec: 1 }],
    ["vibe_fit_length", { projectId: "p1", targetSec: 30, apply: true }],
  ] as const) {
    const out = JSON.parse(text(await client.callTool({ name, arguments: args }))) as Record<string, unknown>;
    assert.equal(out.project, undefined, name);
    assert.deepEqual(out.changed, [{ srcStart: 1, srcEnd: 2, now: "cut" }], name);
    assert.ok(text(await client.callTool({ name, arguments: args })).length < 1000, name);
  }
});

test("a span cut keeps its times unless asked to snap, like the Studio and CLI", async () => {
  const api = new StubApi();
  const client = await connect(api);
  await client.callTool({ name: "vibe_cut_span", arguments: { projectId: "p1", srcStart: 38.967, srcEnd: 39, kept: false } });
  assert.deepEqual(api.calls.at(-1)!.body, { srcStart: 38.967, srcEnd: 39, kept: false });
  await client.callTool({ name: "vibe_cut_span", arguments: { projectId: "p1", srcStart: 1, srcEnd: 2, kept: false, snap: "words" } });
  assert.deepEqual(api.calls.at(-1)!.body, { srcStart: 1, srcEnd: 2, kept: false, snap: "words" });
  await client.callTool({ name: "vibe_cut_span", arguments: { projectId: "p1", srcStart: 1, srcEnd: 2, kept: false, snap: "none" } });
  assert.deepEqual(api.calls.at(-1)!.body, { srcStart: 1, srcEnd: 2, kept: false, snap: "none" });
});

class PreviewApi extends StubApi {
  override async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    await super.request(method, p, body);
    return { cutRanges: Array.from({ length: 400 }, (_, i) => ({ id: `r${i}`, srcStart: i, srcEnd: i + 1, kept: true })),
      pausesShortened: 3, removedSec: 1.2, applied: false, changed: [{ srcStart: 4, srcEnd: 4.4, now: "cut" }],
      durationSec: { before: 400, after: 398.8 } } as T;
  }
}

test("a tighten preview replies with the change, not every range", async () => {
  const client = await connect(new PreviewApi());
  const raw = text(await client.callTool({ name: "vibe_tighten_range", arguments: { projectId: "p1", apply: false } }));
  const out = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(out.cutRanges, undefined);
  assert.equal(out.pausesShortened, 3);
  assert.ok(raw.length < 1000);
});

test("a take proposal can be rejected so every take stays", async () => {
  assert.ok(TOOLS.some((t) => t.name === "vibe_reject_take"));
  const api = new StubApi();
  const client = await connect(api);
  await client.callTool({ name: "vibe_reject_take", arguments: { projectId: "p1", groupId: "tg 2" } });
  assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/takes/tg%202/reject", body: {} });
});
