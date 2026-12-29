import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HttpVibeClient, type VibeApi } from "../client.js";
import { createMcpServer, TOOL_NAMES, TOOLS } from "../index.js";
import { EXTENSION_TOOLS } from "../tools-ext.js";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";

// Feature modules add tools; the counts and annotation rules below cover the core set.
const EXT = new Set(EXTENSION_TOOLS.map((t) => t.name));

const CORE_18 = [
  "vibe_list_projects", "vibe_create_project", "vibe_get_project", "vibe_run_first_cut", "vibe_toggle_cut_range",
  "vibe_lock_cut_and_master", "vibe_list_notes", "vibe_add_note", "vibe_resolve_note", "vibe_promote_rule",
  "vibe_list_versions", "vibe_restore_version", "vibe_list_motion_library", "vibe_curate_template",
  "vibe_save_style_pack", "vibe_plan_beats", "vibe_render_motion", "vibe_export_deliverable",
];

const READ_ONLY = new Set([
  "vibe_package_list", "vibe_package_get", "vibe_package_compare", "vibe_study_reference",
  "vibe_map_time", "vibe_read", "vibe_list_tools", "vibe_export_notes",
  "vibe_list_projects", "vibe_get_project", "vibe_list_notes", "vibe_list_versions", "vibe_list_motion_library",
  "vibe_status", "vibe_get_transcript", "vibe_search_transcript", "vibe_check_transcript", "vibe_get_waveform",
  "vibe_audit_joins", "vibe_check_repeats",
  "vibe_analyze_loudness", "vibe_sync_audio", "vibe_detect_beats",
  "vibe_analyze_color",
  "vibe_contact_sheet", "vibe_extract_frame", "vibe_sound_picture", "vibe_detect_faces", "vibe_detect_screen_activity", "vibe_check_lip_sync", "vibe_run_qa",
  "vibe_setup_check", "vibe_toolbox", "vibe_list_skills", "vibe_get_skill",
  "vibe_version_diff", "vibe_join_strip", "vibe_review_cut", "vibe_find_hooks", "vibe_find_sponsor_segments", "vibe_measure_levels",
  "vibe_assets_list", "vibe_find_images", "vibe_narration_voices", "vibe_export_estimate",
  "vibe_plan_get", "vibe_edits_list", "vibe_mix_list",
]);
const OPEN_WORLD = new Set([
  "vibe_call", "vibe_toolbox",
  "vibe_setup_install", "vibe_render_starter", "vibe_import_url", "vibe_web_capture", "vibe_find_images", "vibe_asset_download", "vibe_brand_icon", "vibe_fetch_video_clip", "vibe_narration_voices",
]);
const DESTRUCTIVE = new Set(["vibe_call", "vibe_delete_project", "vibe_asset_remove", "vibe_mix_delete"]);

type Call = { method: string; path: string; body?: unknown };

const project = {
  id: "p1", name: "Talk", sourceDurationSec: 5, currentTab: "review", cutLocked: false, activeVersionId: "v2",
  versions: [{ id: "v1", parentId: null, stage: "first_cut", title: "First", durationSec: 3, sha256: "abc", createdAt: "x" }],
  notes: [{ id: "n1", resolvedInVersion: undefined }], beats: [], rules: [], config: {}, updatedAt: "x",
  words: [
    { word: "Welcome", start: 0.1, end: 0.4 },
    { word: "to", start: 0.45, end: 0.55 },
    { word: "Vibe", start: 0.6, end: 0.8 },
    { word: "Edit", start: 0.85, end: 1.0 },
  ],
  cutRanges: [{ id: "r0001", srcStart: 0, srcEnd: 1.1, recStart: 0, kept: true, duration: 1.1 }],
  takeGroups: [{ id: "tg001", selectedIndex: 2, takes: [{ takeIndex: 1, start: 0, end: 1, wordCount: 4, score: 55, selected: false, text: "a" }, { takeIndex: 2, start: 1, end: 2, wordCount: 4, score: 85, selected: true, text: "a" }] }],
};

class StubApi implements VibeApi {
  calls: Call[] = [];
  async request<T>(method: string, p: string, body?: unknown): Promise<T> {
    this.calls.push({ method, path: p, body });
    if (p === "/api/projects/missing") throw new Error("project missing not found");
    if (p === "/api/health") return { ok: true, version: "2.0.0", port: 4173, workspaceRoot: "/tmp/vibe" } as T;
    if (p.startsWith("/api/jobs/")) return { job: { id: "j1", status: "running", logs: ["a", "b"] } } as T;
    if (method === "POST" && p.endsWith("/first-cut")) return { job: { id: "j1", kind: "first_cut", status: "queued" } } as T;
    if (method === "POST" && p.endsWith("/color/grade")) return { job: { id: "j2", kind: "color_op", status: "queued" } } as T;
    if (method === "POST" && p.endsWith("/render-html")) return { job: { id: "j3", kind: "render_motion", status: "queued" } } as T;
    if (method === "POST" && p.endsWith("/export")) return { job: { id: "j4", kind: "export_nle", status: "queued" } } as T;
    if (method === "POST" && p.includes("/takes/")) return { project } as T;
    if (p.startsWith("/api/projects/p1")) return { project } as T;
    if (p === "/api/projects") return { projects: [project] } as T;
    if (p === "/api/skills") return { skills: [{ name: "vibe-edit-dialogue", description: "Dialogue", filePath: "/skills/vibe-edit-dialogue/SKILL.md" }] } as T;
    return {} as T;
  }
}

async function connect(api: VibeApi, profile = "full"): Promise<Client> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(api, profile);
  const client = new Client({ name: "test", version: "2.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0].text);

test("list sound effects directly or through vibe_call and keep existing WAVs", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-sounds-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home, userHome: home });
  const app = createApp(createContext(paths, 0));
  const api: VibeApi = { async request<T>(method: string, url: string) {
    return (await app.request(url, { method })).json() as Promise<T>;
  } };
  const full = await connect(api);
  const lean = await connect(api, "lean");
  const name = "vibe_list_sfx";
  assert.ok((await full.listTools()).tools.some(tool => tool.name === name));
  assert.ok(!(await lean.listTools()).tools.some(tool => tool.name === name));
  const result = JSON.parse(text(await lean.callTool({ name: "vibe_call", arguments: { name } })));
  assert.ok(result.sounds.length > 0);
  for (const sound of result.sounds) {
    assert.ok(sound.name && sound.durationSec > 0);
    assert.equal(path.dirname(sound.path), paths.sfxDir);
    const wav = readFileSync(sound.path);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal((wav.length - 44) / wav.readUInt32LE(28), sound.durationSec);
  }
  const before = statSync(result.sounds[0].path).mtimeMs;
  assert.deepEqual(JSON.parse(text(await full.callTool({ name, arguments: {} }))), result);
  assert.equal(statSync(result.sounds[0].path).mtimeMs, before);
});

describe("tool registry", () => {
  test("every tool, including the 18 core tools, is registered once with annotations and object schemas", async () => {
    const n = TOOLS.length;
    assert.ok(n >= 106, `expected at least 106 tools, got ${n}`);
    assert.ok(TOOLS.length - EXT.size >= 55, "core tools present");
    assert.equal(TOOL_NAMES.length, n);
    assert.equal(new Set(TOOL_NAMES).size, n, "duplicate tool names");
    for (const core of CORE_18) assert.ok(TOOL_NAMES.includes(core), `missing core tool ${core}`);
    const client = await connect(new StubApi());
    const { tools } = await client.listTools();
    assert.equal(tools.length, n);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.ok(t.description && t.description.length > 20, t.name);
      assert.equal(t.annotations?.readOnlyHint, READ_ONLY.has(t.name), `${t.name} readOnlyHint`);
      assert.equal(t.annotations?.openWorldHint, OPEN_WORLD.has(t.name), `${t.name} openWorldHint`);
      assert.equal(t.annotations?.destructiveHint, DESTRUCTIVE.has(t.name), `${t.name} destructiveHint`);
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
    const res = await client.callTool({ name: "vibe_run_first_cut", arguments: { projectId: "p1", cutLevel: "tight", autoRetakes: true } });
    const out = JSON.parse(text(res));
    assert.equal(out.job.id, "j1");
    assert.match(out.next, /vibe_job.*wait/);
    assert.deepEqual(api.calls[0].body, { config: { cutLevel: "tight", autoRetakes: true } });
    const status = JSON.parse(text(await client.callTool({ name: "vibe_get_project", arguments: { projectId: "p1", jobId: "j1", include: ["cutRanges", "takeGroups"] } })));
    assert.equal(status.job.status, "running");
    assert.equal(status.cutRanges.length, 1);
    assert.equal(status.takeGroups.length, 1);
    assert.equal(status.project.openNotes, 1);
  });

  test("v2 transcript search, take select, color grade, and status tools route properly", async () => {
    const api = new StubApi();
    const client = await connect(api);
    const st = JSON.parse(text(await client.callTool({ name: "vibe_status", arguments: {} })));
    assert.equal(st.ok, true);
    assert.equal(st.projectCount, 1);

    const search = JSON.parse(text(await client.callTool({ name: "vibe_search_transcript", arguments: { projectId: "p1", query: "Vibe Edit" } })));
    assert.equal(search.matchCount, 1);
    assert.equal(search.matches[0].match, "Vibe Edit");

    const take = JSON.parse(text(await client.callTool({ name: "vibe_select_take", arguments: { projectId: "p1", groupId: "tg001", takeIndex: 1 } })));
    assert.equal(take.takeGroup.id, "tg001");
    assert.equal(api.calls.at(-1)?.path, "/api/projects/p1/takes/tg001/select");

    const grade = JSON.parse(text(await client.callTool({ name: "vibe_apply_grade", arguments: { projectId: "p1", preset: "warm_editorial" } })));
    assert.equal(grade.job.id, "j2");

    const preview = JSON.parse(text(await client.callTool({
      name: "vibe_render_html_graphic",
      arguments: { projectId: "p1", htmlPath: "/tmp/card.html", previewOnly: true, checkTimes: [0.3, 1.5], overSec: 2.0 },
    })));
    assert.equal(preview.job.id, "j3");
    const lastCall = api.calls.at(-1)!;
    assert.equal(lastCall.path, "/api/projects/p1/render-html");
    assert.equal((lastCall.body as { previewOnly: boolean }).previewOnly, true);
    assert.deepEqual((lastCall.body as { checkTimes: number[] }).checkTimes, [0.3, 1.5]);
    assert.equal((lastCall.body as { overSec: number }).overSec, 2.0);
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
    client = await connect(new HttpVibeClient(server.url, false, server.ctx.paths.home));
  });

  after(async () => {
    await close?.();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test("create, inspect color, list skills, setup check, and delete through MCP", async () => {
    const created = JSON.parse(text(await client.callTool({ name: "vibe_create_project", arguments: { name: "Clip", sourceVideoPath: clip, cutLevel: "tight" } })));
    assert.equal(created.project.config.cutLevel, "tight");
    const list = JSON.parse(text(await client.callTool({ name: "vibe_list_projects", arguments: {} })));
    assert.equal(list.projects.length, 1);
    const color = JSON.parse(text(await client.callTool({ name: "vibe_analyze_color", arguments: { projectId: created.project.id, scopes: true, skin: true } })));
    assert.ok(color.scopes?.histogram?.luma?.length === 16);
    const skills = JSON.parse(text(await client.callTool({ name: "vibe_list_skills", arguments: {} })));
    assert.ok(skills.skills.length >= 25);
    const setup = JSON.parse(text(await client.callTool({ name: "vibe_setup_check", arguments: {} })));
    assert.deepEqual(setup.groups.map((g: { title: string }) => g.title), ["Core", "Speech and audio", "Motion and 3D", "Framing and sources"]);
    assert.ok(setup.groups.flatMap((g: { tools: unknown[] }) => g.tools).length >= 20);
    const full = JSON.parse(text(await client.callTool({ name: "vibe_setup_check", arguments: { detail: true } })));
    assert.ok(full.tools.length >= 20);
    assert.equal(full.categories.length, 4);
    const one = JSON.parse(text(await client.callTool({ name: "vibe_setup_check", arguments: { toolId: "ffprobe" } })));
    assert.equal(one.tool.id, "ffprobe");
    const plan = JSON.parse(text(await client.callTool({ name: "vibe_setup_install", arguments: { toolId: "blender" } })));
    assert.equal(plan.dryRun, true);
    if (full.tools.find((t: { id: string }) => t.id === "blender")?.status === "ok") {
      assert.equal(plan.skipped, true);
      assert.match(plan.message, /already installed/);
      assert.deepEqual(plan.commandLines, []);
    } else {
      assert.equal(plan.manual, true);
    }
    const download = JSON.parse(text(await client.callTool({
      name: "vibe_setup_install", arguments: { toolId: "blender", method: "download" },
    })));
    assert.equal(download.manual, true);
    assert.match(download.downloadUrl, /blender\.org/);
    const starter = JSON.parse(text(await client.callTool({ name: "vibe_scaffold_starter", arguments: { template: "html", outDir: path.join(tmp, "mcp-starter") } })));
    assert.equal(starter.ok, true);
    assert.match(starter.next, /vibe_render_starter/);
    const render = JSON.parse(text(await client.callTool({ name: "vibe_render_starter", arguments: { dir: starter.outDir } })));
    assert.ok(render.job.id);
    let jobRead = JSON.parse(text(await client.callTool({ name: "vibe_setup_check", arguments: { jobId: render.job.id } })));
    assert.equal(jobRead.job.id, render.job.id);
    for (let i = 0; i < 600 && ["queued", "running"].includes(jobRead.job.status); i++) {
      await new Promise((r) => setTimeout(r, 200));
      jobRead = JSON.parse(text(await client.callTool({ name: "vibe_setup_check", arguments: { jobId: render.job.id } })));
    }
    assert.ok(["succeeded", "failed"].includes(jobRead.job.status), jobRead.job.status);
    const dry = JSON.parse(text(await client.callTool({ name: "vibe_connect_agent", arguments: { target: "zed", dryRun: true } })));
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    const lib = JSON.parse(text(await client.callTool({ name: "vibe_list_motion_library", arguments: { kind: "sfx" } })));
    assert.equal(lib.sfx.length, 5);
    const preview = JSON.parse(text(await client.callTool({ name: "vibe_delete_project", arguments: { projectId: created.project.id } })));
    assert.equal(preview.dryRun, true);
    assert.equal(preview.name, "Clip");
    assert.equal(JSON.parse(text(await client.callTool({ name: "vibe_list_projects" }))).projects.length, 1);
    const del = JSON.parse(text(await client.callTool({ name: "vibe_delete_project", arguments: { projectId: created.project.id, confirm: true } })));
    assert.equal(del.ok, true);
  });
});

test("lean discovery leaves the full catalog callable with the same validation", async () => {
  const api = new StubApi();
  const client = await connect(api, "lean");
  const { tools } = await client.listTools();
  assert.equal(tools.length, 24);
  for (const name of ["vibe_cut_words", "vibe_cut_span", "vibe_list_tools"]) assert.ok(tools.some(t => t.name === name));
  const call = tools.find(t => t.name === "vibe_call")!;
  const hidden = TOOLS.filter(t => !tools.some(v => v.name === t.name));
  const read = tools.find(t => t.name === "vibe_read")!;
  for (const t of hidden) {
    // A read tool that reaches outside only on request is listed with the local reads.
    const route = t.annotations.readOnlyHint && (!t.annotations.openWorldHint || t.openWorldWhen) ? read : call;
    assert.ok(route.description?.split(/\s+/).includes(t.name), t.name);
  }
  const late = await client.callTool({ name: "vibe_get_transcript", arguments: { projectId: "p1", startSec: 99 } });
  assert.ok(late.isError);
  assert.match(text(late), /startSec.*past the end/);
  const list = JSON.parse(text(await client.callTool({ name: "vibe_list_tools", arguments: {} })));
  assert.equal(list.count, TOOLS.length);
  const name = "vibe_search_transcript";
  const schema = JSON.parse(text(await client.callTool({ name: "vibe_list_tools", arguments: { name } })));
  assert.equal(schema.inputSchema.additionalProperties, false);
  const args = { projectId: "p1", query: "Vibe Edit" };
  const direct = await client.callTool({ name, arguments: args });
  const nested = await client.callTool({ name: "vibe_call", arguments: { name, arguments: args } });
  assert.ok(!direct.isError);
  assert.deepEqual(direct, nested);
  api.calls.length = 0;
  for (const target of ["vibe_get_transcript", "vibe_sound_picture", "vibe_mix_create", "vibe_edit_review"]) {
    const bad = { projectId: "p1", typo: true };
    for (const input of [{ name: target, arguments: bad }, { name: "vibe_call", arguments: { name: target, arguments: bad } }]) {
      const error = await client.callTool(input);
      assert.ok(error.isError);
      assert.match(text(error), /typo.*Accepted.*projectId/);
    }
  }
  for (const invalid of ["vibe_call", "missing"]) {
    assert.ok((await client.callTool({ name: "vibe_call", arguments: { name: invalid } })).isError);
  }
  assert.equal(api.calls.length, 0);
  await client.close();
});

test("MP4 export can name the result to use when both the plan and the active version changed", async () => {
  const api = new StubApi();
  const client = await connect(api);
  const { tools } = await client.listTools();
  const tool = tools.find(t => t.name === "vibe_export_deliverable")!;
  const source = (tool.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>).source;
  assert.deepEqual(source.enum, ["active", "plan"]);
  assert.match(source.description ?? "", /MP4 only\..*"active".*"plan"/);
  assert.ok(!(tool.inputSchema.required ?? []).includes("source"));
  for (const choice of ["active", "plan"]) {
    const res = await client.callTool({ name: "vibe_export_deliverable", arguments: { projectId: "p1", format: "mp4", source: choice } });
    assert.ok(!res.isError, text(res));
    assert.deepEqual(api.calls.at(-1), { method: "POST", path: "/api/projects/p1/export", body: { format: "mp4", source: choice } });
  }
  await client.callTool({ name: "vibe_export_deliverable", arguments: { projectId: "p1", format: "mp4" } });
  assert.deepEqual(api.calls.at(-1)?.body, { format: "mp4" });
  const mix = { format: "mp4", mixId: "portrait", preset: "phone" };
  const response = await client.callTool({ name: "vibe_export_deliverable", arguments: { projectId: "p1", ...mix } });
  assert.ok(!response.isError, text(response));
  assert.deepEqual(api.calls.at(-1)?.body, mix);
  const batch = { format: "mp4", mixIds: ["portrait", "wide"] };
  const exported = await client.callTool({ name: "vibe_export_deliverable", arguments: { projectId: "p1", ...batch } });
  assert.ok(!exported.isError, text(exported));
  assert.deepEqual(api.calls.at(-1)?.body, batch);
  const calls = api.calls.length;
  const bad = await client.callTool({ name: "vibe_export_deliverable", arguments: { projectId: "p1", format: "mp4", source: "newest" } });
  assert.ok(bad.isError);
  assert.equal(api.calls.length, calls);
  await client.close();
});
