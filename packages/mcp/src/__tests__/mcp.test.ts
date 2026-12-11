import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HttpVibeClient, type VibeApi } from "../client.js";
import { createMcpServer, TOOL_NAMES } from "../index.js";

const EXPECTED = [
  "vibe_list_projects", "vibe_create_project", "vibe_get_project", "vibe_run_first_cut", "vibe_toggle_cut_range",
  "vibe_lock_cut_and_master", "vibe_list_notes", "vibe_add_note", "vibe_resolve_note", "vibe_promote_rule",
  "vibe_list_versions", "vibe_restore_version", "vibe_list_motion_library", "vibe_curate_template",
  "vibe_save_style_pack", "vibe_plan_beats", "vibe_render_motion", "vibe_export_deliverable",
];
const READ_ONLY = ["vibe_list_projects", "vibe_get_project", "vibe_list_notes", "vibe_list_versions", "vibe_list_motion_library"];

type Call = { method: string; path: string; body?: unknown };

const project = {
  id: "p1", name: "Talk", sourceDurationSec: 5, currentTab: "review", cutLocked: false, activeVersionId: "v2",
  versions: [{ id: "v1", parentId: null, stage: "first_cut", title: "First", durationSec: 3, sha256: "abc", createdAt: "x" }],
  notes: [{ id: "n1", resolvedInVersion: undefined }], beats: [], rules: [], config: {}, updatedAt: "x",
  cutRanges: [{ id: "r0001", srcStart: 0, srcEnd: 1, kept: true, duration: 1 }],
};

class StubApi implements VibeApi {
  calls: Call[] = [];
  async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path: p, body });
    if (p === "/api/projects/missing") throw new Error("project missing not found");
    if (p.startsWith("/api/jobs/")) return { job: { id: "j1", status: "running", logs: ["a", "b"] } } as T;
    if (method === "POST" && p.endsWith("/first-cut")) return { job: { id: "j1", kind: "first_cut", status: "queued" } } as T;
    if (p.startsWith("/api/projects/p1")) return { project } as T;
    if (p === "/api/projects") return { projects: [project] } as T;
    return {} as T;
  }
}

async function connect(api: VibeApi): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(api);
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0].text);

describe("tool registry", () => {
  test("exactly the 18 tools, with annotations and object schemas", async () => {
    assert.deepEqual(TOOL_NAMES, EXPECTED);
    const client = await connect(new StubApi());
    const { tools } = await client.listTools();
    assert.equal(tools.length, 18);
    assert.deepEqual(tools.map((t) => t.name).sort(), [...EXPECTED].sort());
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.ok(t.description && t.description.length > 20, t.name);
      assert.equal(t.annotations?.readOnlyHint, READ_ONLY.includes(t.name), `${t.name} readOnlyHint`);
      assert.equal(t.annotations?.openWorldHint, false);
    }
    const note = tools.find((t) => t.name === "vibe_add_note")!;
    assert.deepEqual([...(note.inputSchema.required ?? [])].sort(), ["category", "projectId", "text", "timestampSec"]);
  });

  test("invalid arguments are rejected by schema validation", async () => {
    const api = new StubApi();
    const client = await connect(api);
    let rejected = false;
    try {
      const res = await client.callTool({ name: "vibe_add_note", arguments: { projectId: "p1", text: "x", category: "not-a-category" } });
      rejected = Boolean(res.isError);
    } catch {
      rejected = true;
    }
    assert.ok(rejected);
    assert.equal(api.calls.length, 0, "no API call for invalid input");
  });
});

describe("tool behaviour against the API", () => {
  test("toggle maps to PATCH cuts", async () => {
    const api = new StubApi();
    const client = await connect(api);
    const res = await client.callTool({ name: "vibe_toggle_cut_range", arguments: { projectId: "p1", rangeId: "r0001", kept: false } });
    assert.ok(!res.isError);
    assert.deepEqual(api.calls[0], { method: "PATCH", path: "/api/projects/p1/cuts/r0001", body: { kept: false } });
  });

  test("long work returns a job immediately", async () => {
    const api = new StubApi();
    const client = await connect(api);
    const res = await client.callTool({ name: "vibe_run_first_cut", arguments: { projectId: "p1", cutLevel: "tight" } });
    const out = JSON.parse(text(res));
    assert.equal(out.job.id, "j1");
    assert.match(out.next, /vibe_get_project/);
    assert.deepEqual(api.calls[0].body, { config: { cutLevel: "tight" } });
    const status = JSON.parse(text(await client.callTool({ name: "vibe_get_project", arguments: { projectId: "p1", jobId: "j1", include: ["cutRanges"] } })));
    assert.equal(status.job.status, "running");
    assert.equal(status.cutRanges.length, 1);
    assert.equal(status.project.openNotes, 1);
  });

  test("add note defaults to the active version", async () => {
    const api = new StubApi();
    const client = await connect(api);
    await client.callTool({ name: "vibe_add_note", arguments: { projectId: "p1", timestampSec: 2.5, text: "Too tight", category: "cut", invariantRule: "Keep 80 ms after plosives" } });
    const post = api.calls.find((c) => c.method === "POST")!;
    assert.equal(post.path, "/api/projects/p1/notes");
    assert.equal((post.body as { versionId: string }).versionId, "v2");
    assert.equal((post.body as { bikeMethod: { invariantRule: string } }).bikeMethod.invariantRule, "Keep 80 ms after plosives");
  });

  test("API errors come back as tool errors", async () => {
    const client = await connect(new StubApi());
    const res = await client.callTool({ name: "vibe_get_project", arguments: { projectId: "missing" } });
    assert.equal(res.isError, true);
    assert.match(text(res), /not found/);
  });
});

describe("live server round trip", () => {
  let tmp: string;
  let close: () => Promise<void>;
  let client: Client;
  let clip: string;

  before(async () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-mcp-test-"));
    clip = path.join(tmp, "clip.mp4");
    const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x120:r=30:d=2",
      "-f", "lavfi", "-i", "sine=f=220:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
    assert.equal(r.status, 0);
    const serverPkg = "@vibe-edit/server";
    const { startServer, resolvePaths } = (await import(serverPkg)) as typeof import("@vibe-edit/server");
    const server = await startServer({ port: 0, paths: resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: tmp }) });
    close = server.close;
    client = await connect(new HttpVibeClient(server.url, false));
  });

  after(async () => {
    await close?.();
    rmSync(tmp, { recursive: true, force: true });
  });

  test("create, list and read through MCP", async () => {
    const created = JSON.parse(text(await client.callTool({ name: "vibe_create_project", arguments: { name: "Clip", sourceVideoPath: clip, cutLevel: "tight" } })));
    assert.equal(created.project.config.cutLevel, "tight");
    const list = JSON.parse(text(await client.callTool({ name: "vibe_list_projects", arguments: {} })));
    assert.equal(list.projects.length, 1);
    const versions = JSON.parse(text(await client.callTool({ name: "vibe_list_versions", arguments: { projectId: created.project.id } })));
    assert.deepEqual(versions.versions, []);
    const lib = JSON.parse(text(await client.callTool({ name: "vibe_list_motion_library", arguments: { kind: "sfx" } })));
    assert.equal(lib.sfx.length, 5);
  });
});
