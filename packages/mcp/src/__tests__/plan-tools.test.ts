import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { VibeApi } from "../client.js";
import { createMcpServer, TOOLS } from "../index.js";
import { PLAN_TOOLS } from "../tools-plan.js";

const PLAN_NAMES = [
  "vibe_plan_get", "vibe_edit_add", "vibe_edit_update", "vibe_edit_review", "vibe_edits_list", "vibe_render_plan",
  "vibe_preview_edit", "vibe_mix_create", "vibe_mix_list", "vibe_mix_update", "vibe_mix_delete", "vibe_plan_validate",
  "vibe_plan_undo", "vibe_plan_redo",
];
const READ_ONLY = new Set(["vibe_plan_get", "vibe_edits_list", "vibe_mix_list"]);

type Call = { method: string; path: string; body?: unknown };

class StubApi implements VibeApi {
  calls: Call[] = [];
  async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path: p, body });
    if (method === "POST" && (p.endsWith("/plan/render") || p.endsWith("/preview"))) {
      return { job: { id: "j9", kind: "render_plan", status: "queued" } } as T;
    }
    return { ok: true } as T;
  }
}

async function connect(api: VibeApi): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(api, "full");
  const client = new Client({ name: "test", version: "2.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0].text);

describe("edit plan tools", () => {
  test("all 14 plan tools are registered with the right annotations", async () => {
    assert.deepEqual(PLAN_TOOLS.map((t) => t.name), PLAN_NAMES);
    for (const name of PLAN_NAMES) assert.ok(TOOLS.some((t) => t.name === name), name);
    const { tools } = await (await connect(new StubApi())).listTools();
    for (const t of tools.filter((x) => PLAN_NAMES.includes(x.name))) {
      assert.equal(t.annotations?.readOnlyHint, READ_ONLY.has(t.name), `${t.name} readOnlyHint`);
      assert.equal(t.annotations?.destructiveHint, t.name === "vibe_mix_delete", `${t.name} destructiveHint`);
      assert.equal(t.annotations?.openWorldHint, false, t.name);
      assert.ok(/Use|use/.test(t.description ?? ""), `${t.name} says when to use it`);
    }
  });

  test("tools route to the plan API and long work returns a job", async () => {
    const api = new StubApi();
    const client = await connect(api);
    await client.callTool({ name: "vibe_edit_add", arguments: {
      projectId: "p1", link: true, edits: [{ kind: "zoom", srcStart: 1, srcEnd: 2, params: { scale: 1.2 } }],
    } });
    const add = api.calls.at(-1)!;
    assert.equal(add.path, "/api/projects/p1/plan/edits");
    assert.deepEqual(add.body, { link: true, edits: [{ kind: "zoom", srcStart: 1, srcEnd: 2, params: { scale: 1.2 }, createdBy: "agent" }] });

    await client.callTool({ name: "vibe_edit_review", arguments: { projectId: "p1", editIds: ["e1"], decision: "reject" } });
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/plan/edits/review", body: { editIds: ["e1"], decision: "reject" } });

    await client.callTool({ name: "vibe_edits_list", arguments: { projectId: "p1", filter: "needs_review", mixId: "short" } });
    assert.equal(api.calls.at(-1)!.path, "/api/projects/p1/plan/edits?mixId=short&filter=needs_review");

    const render = await client.callTool({ name: "vibe_render_plan", arguments: { projectId: "p1", range: "2-5" } });
    assert.equal(JSON.parse(text(render)).job.id, "j9");
    assert.equal(text(render), JSON.stringify(JSON.parse(text(render))));
    assert.deepEqual(api.calls.at(-1)!.body, { mode: "preview", range: "2-5" });

    await client.callTool({ name: "vibe_preview_edit", arguments: { projectId: "p1", editId: "e/1" } });
    assert.equal(api.calls.at(-1)!.path, "/api/projects/p1/plan/edits/e%2F1/preview");

    await client.callTool({ name: "vibe_mix_delete", arguments: { projectId: "p1", mixId: "short" } });
    assert.deepEqual(api.calls.at(-1), { method: "DELETE", path: "/api/projects/p1/mixes/short", body: undefined });
    await client.callTool({ name: "vibe_plan_undo", arguments: { projectId: "p1" } });
    assert.equal(api.calls.at(-1)!.path, "/api/projects/p1/plan/undo");
  });

  test("bad plan input is refused before any API call", async () => {
    const api = new StubApi();
    const client = await connect(api);
    const res = await client.callTool({ name: "vibe_edit_add", arguments: { projectId: "p1", edits: [{ kind: "explode", srcStart: 1 }] } });
    assert.ok(res.isError);
    assert.equal(api.calls.length, 0);
  });

  test("existing operations can add a plan edit instead of rendering", async () => {
    const api = new StubApi();
    const client = await connect(api);
    const res = await client.callTool({ name: "vibe_reframe_punch_in", arguments: { projectId: "p1", zoom: 1.2, startSec: 3, endSec: 5, asPlanEdit: true } });
    assert.match(text(res), /nothing rendered yet/);
    assert.equal(api.calls.length, 1);
    assert.deepEqual(api.calls[0], {
      method: "POST", path: "/api/projects/p1/plan/edits",
      body: { timeBase: "output", edits: [{ kind: "zoom", srcStart: 3, srcEnd: 5, params: { scale: 1.2, face: true }, createdBy: "agent" }] },
    });

    await client.callTool({ name: "vibe_speed_ramp", arguments: { projectId: "p1", startSec: 1, endSec: 4, speed: 3, asPlanEdit: true } });
    assert.deepEqual((api.calls.at(-1)!.body as { edits: unknown[] }).edits[0],
      { kind: "speed", srcStart: 1, srcEnd: 4, params: { speed: 3, audio: "mute" }, createdBy: "agent" });

    await client.callTool({ name: "vibe_duck_music", arguments: { projectId: "p1", musicPath: "/m.wav", asPlanEdit: true } });
    const duck = (api.calls.at(-1)!.body as { edits: Array<{ kind: string; params: Record<string, unknown> }> }).edits[0];
    assert.equal(duck.kind, "music");
    assert.equal(duck.params.duckDb, -18);

    for (const layout of ["split_lr", "split_tb"]) {
      const split = await client.callTool({ name: "vibe_compose_pip", arguments: {
        projectId: "p1", overlayPath: "/b.mp4", layout, startSec: 1, endSec: 3, audio: "both", asPlanEdit: true,
      } });
      assert.match(text(split), /nothing rendered yet/);
      assert.deepEqual((api.calls.at(-1)!.body as { edits: unknown[] }).edits[0],
        { kind: "overlay", srcStart: 1, srcEnd: 3, params: { path: "/b.mp4", mode: layout, audio: "mix" }, createdBy: "agent" });
    }

    // Without the option the tool still renders through its own route.
    await client.callTool({ name: "vibe_burn_captions", arguments: { projectId: "p1" } });
    assert.equal(api.calls.at(-1)!.path, "/api/projects/p1/ops/captions");
    assert.equal((api.calls.at(-1)!.body as Record<string, unknown>).asPlanEdit, undefined);
  });
});
