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
