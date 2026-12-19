import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { VibeApi } from "../client.js";
import { createMcpServer, TOOL_NAMES } from "../index.js";
import { SOURCES_TOOLS } from "../tools-sources.js";

type Call = { method: string; path: string; body?: unknown };

class StubApi implements VibeApi {
  calls: Call[] = [];
  async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path: p, body });
    if (p.startsWith("/api/jobs/")) return { job: { id: "j9", kind: "import_media", status: "succeeded", logs: ["x"], result: { projectId: "new-1" } } } as T;
    if (method === "POST" && /(import-url|web-capture|clip|narration|premiere-xml)$/.test(p)) {
      return { job: { id: "j1", kind: "import_media", status: "queued", logs: [] }, rightsReminder: "Check the rights." } as T;
    }
    if (p.startsWith("/api/projects/p1/assets?") || p === "/api/projects/p1/assets") {
      return method === "GET"
        ? ({ assets: [{ id: "a-1", kind: "video", name: "talk.mp4", path: "/w/talk.mp4", source: "local", addedAt: "x", meta: { big: 1 } }] } as T)
        : ({ asset: { id: "a-2" }, duplicate: false } as T);
    }
    if (p === "/api/projects/p1/captions") return { tracks: [{ id: "ct-1", cueCount: 2 }] } as T;
    if (p === "/api/projects/p1/watch-folder") return { config: { path: "/in", mode: "copy" }, running: true } as T;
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

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
const call = async (c: Client, name: string, args: Record<string, unknown>) => {
  const res = await c.callTool({ name, arguments: args });
  return { res, out: res.isError ? text(res) : JSON.parse(text(res)) };
};

const READ_ONLY = new Set(["vibe_assets_list", "vibe_find_images", "vibe_narration_voices", "vibe_export_estimate"]);
const OPEN_WORLD = new Set(["vibe_import_url", "vibe_web_capture", "vibe_find_images", "vibe_asset_download", "vibe_brand_icon", "vibe_fetch_video_clip", "vibe_narration_voices"]);

describe("sources tools", () => {
  test("registered with honest annotations", async () => {
    assert.equal(SOURCES_TOOLS.length, 18);
    for (const t of SOURCES_TOOLS) assert.ok(TOOL_NAMES.includes(t.name), t.name);
    const { tools } = await (await connect(new StubApi())).listTools();
    for (const name of SOURCES_TOOLS.map((t) => t.name)) {
      const t = tools.find((x) => x.name === name)!;
      assert.equal(t.inputSchema.type, "object", name);
      assert.ok(!/—/.test(t.description ?? ""), `${name} has no em dash`);
      assert.equal(t.annotations?.readOnlyHint, READ_ONLY.has(name), `${name} readOnlyHint`);
      assert.equal(t.annotations?.openWorldHint, OPEN_WORLD.has(name), `${name} openWorldHint`);
      assert.equal(t.annotations?.destructiveHint, name === "vibe_asset_remove", `${name} destructiveHint`);
    }
  });

  test("asset tools map to the routes", async () => {
    const api = new StubApi();
    const c = await connect(api);
    await call(c, "vibe_asset_add", { projectId: "p1", path: "/media/a.mov", mode: "reference" });
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/assets", body: { path: "/media/a.mov", mode: "reference" } });
    const { out } = await call(c, "vibe_assets_list", { projectId: "p1", kind: "video" });
    assert.equal(out.count, 1);
    assert.equal(out.assets[0].meta, undefined, "internal metadata stays out of the listing");
    assert.equal(out.captionTracks.length, 1);
    assert.equal(out.watchFolder.path, "/in");
    assert.ok(api.calls.some((x) => x.path === "/api/projects/p1/assets?kind=video"));
    await call(c, "vibe_asset_remove", { projectId: "p1", assetId: "a-1", deleteFile: true });
    assert.deepEqual(api.calls.at(-1), { method: "DELETE", path: "/api/projects/p1/assets/a-1?deleteFile=1", body: undefined });
  });

  test("import from a link starts a job and can be checked by job id", async () => {
    const api = new StubApi();
    const c = await connect(api);
    const fresh = await call(c, "vibe_import_url", { url: "https://example.com/a.mp4", name: "Clip" });
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/import-url", body: { url: "https://example.com/a.mp4", name: "Clip" } });
    assert.equal(fresh.out.job.id, "j1");
    assert.match(fresh.out.next, /vibe_job.*wait/);
    const into = await call(c, "vibe_import_url", { url: "https://example.com/a.mp4", projectId: "p1" });
    assert.equal(api.calls.at(-1)!.path, "/api/projects/p1/assets/import-url");
    assert.match(into.out.next, /vibe_job.*wait/);
    const status = await call(c, "vibe_import_url", { jobId: "j9" });
    assert.equal(status.out.job.result.projectId, "new-1");
    const bad = await call(c, "vibe_import_url", {});
    assert.ok(bad.res.isError);
  });

  test("jobs, exports and validation", async () => {
    const api = new StubApi();
    const c = await connect(api);
    const clip = await call(c, "vibe_fetch_video_clip", { projectId: "p1", url: "https://vimeo.com/1", startSec: 3, endSec: 9 });
    assert.equal(clip.out.rightsReminder, "Check the rights.");
    assert.deepEqual(api.calls.at(-1)!.body, { url: "https://vimeo.com/1", startSec: 3, endSec: 9, maxHeight: 1080 });
    await call(c, "vibe_export_captions", { projectId: "p1", startSec: 10, endSec: 20 });
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/captions/export", body: { format: "srt", startSec: 10, endSec: 20, rebase: true } });
    const xml = await call(c, "vibe_export_premiere_xml", { projectId: "p1" });
    assert.equal(xml.out.job.status, "queued");
    await call(c, "vibe_narration_voices", { includeCloud: true });
    assert.equal(api.calls.at(-1)!.path, "/api/sources/narration/voices?cloud=1");
    await call(c, "vibe_brand_icon", { projectId: "p1", name: "Node.js", site: "nodejs.org" });
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/assets/brand-icon", body: { name: "Node.js", site: "nodejs.org" } });
    await call(c, "vibe_find_images", { query: "harbor" });
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/sources/commons/search", body: { query: "harbor", limit: 12, type: "photo" } });
    const before = api.calls.length;
    const rejected = await c.callTool({ name: "vibe_web_capture", arguments: { projectId: "p1", url: "https://x.org", scale: 9 } })
      .then((r) => Boolean(r.isError), () => true);
    assert.ok(rejected);
    assert.equal(api.calls.length, before, "no API call for invalid input");
  });
});
