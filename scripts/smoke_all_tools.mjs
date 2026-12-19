#!/usr/bin/env node
// Smoke-test every Vibe Edit MCP tool end to end in a throwaway library.
//
//   npm run build && npm run test:tools            all tools, Whisper if installed
//   npm run test:tools -- --fast                    acoustic cuts only (no Whisper)
//   npm run test:tools -- --network                 also run tools that reach the internet (free image search, page capture, clip fetch)
//   npm run test:tools -- --only vibe_run_qa,vibe_status --keep --strict
//
// Tools go through a real MCP client and the HTTP server, like an AI client would.
// Each tool prints PASS, FAIL or SKIP (an optional dependency is missing). Tools in
// TOOLS without a case below are listed as UNTESTED so new tools get noticed.
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const opt = (name) => argv.includes(`--${name}`);
const only = (() => {
  const i = argv.indexOf("--only");
  return i >= 0 && argv[i + 1] ? new Set(argv[i + 1].split(",")) : null;
})();

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-smoke-"));
const media = path.join(tmp, "media");
mkdirSync(media, { recursive: true });

// Sandbox: library, agent config files and skills all go under the temp folder.
Object.assign(process.env, {
  VIBE_EDIT_HOME: path.join(tmp, "library"),
  VIBE_EDIT_USER_HOME: path.join(tmp, "user"),
  CODEX_HOME: path.join(tmp, "user", ".codex"),
  VIBE_EDIT_NO_BROWSER: "1",
  VIBE_EDIT_NO_AUTOSTART: "1",
});
delete process.env.VIBE_EDIT_URL;
if (opt("fast")) process.env.VIBE_EDIT_TRANSCRIBER = "none";
mkdirSync(process.env.VIBE_EDIT_USER_HOME, { recursive: true });

const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const sdk = createRequire(path.join(root, "packages", "mcp", "package.json"));
const [server, mcp, { Client }, { InMemoryTransport }] = await Promise.all([
  load("packages/server/dist/index.js"),
  load("packages/mcp/dist/index.js"),
  import(pathToFileURL(sdk.resolve("@modelcontextprotocol/sdk/client/index.js")).href),
  import(pathToFileURL(sdk.resolve("@modelcontextprotocol/sdk/inMemory.js")).href),
]);

// ------------------------------------------------------------------ generated media
const has = (bin) => spawnSync(process.platform === "win32" ? "where" : "which", [bin]).status === 0;
function ff(args) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}

const SPEECH =
  "Hi, this is a quick test of Vibe Edit. [[slnc 1500]] Today I want to show you how the cut works. [[slnc 900]] " +
  "Um, today I want to show you how the first cut works. [[slnc 1400]] It removes the long pauses and keeps the best take. " +
  "[[slnc 1200]] Colour, sound and captions come after the cut is locked. [[slnc 1000]] That is all for now. Thanks for watching.";

const speech = path.join(media, "speech.wav");
let speechKind = "tone bursts";
if (process.platform === "darwin" && has("say")) {
  const aiff = path.join(media, "speech.aiff");
  if (spawnSync("say", ["-r", "175", "-o", aiff, SPEECH]).status === 0) {
    ff(["-i", aiff, "-af", "apad", "-t", "20", "-ar", "48000", "-ac", "1", speech]);
    speechKind = "macOS speech";
  }
}
if (!existsSync(speech)) {
  const gate = "between(t,0.5,2.5)+between(t,4,6.5)+between(t,7.4,9.8)+between(t,11.5,14)+between(t,15.2,18.5)";
  ff(["-f", "lavfi", "-i", `aevalsrc='0.25*sin(2*PI*220*t)*(${gate})+0.0015*(random(0)-0.5)':s=48000:d=20`, "-ac", "1", speech]);
}
const clip = path.join(media, "talk.mp4");
ff(["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=20", "-i", speech, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
const cam2 = path.join(media, "cam2.mp4");
ff(["-f", "lavfi", "-i", "smptebars=s=1280x720:r=30:d=20", "-i", speech, "-af", "adelay=250", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-t", "20", cam2]);
const music = path.join(media, "music.wav");
ff(["-f", "lavfi", "-i", "aevalsrc='0.12*sin(2*PI*220*t)+0.08*sin(2*PI*277*t)+0.5*exp(-40*mod(t,0.5))*sin(2*PI*1000*t)':s=48000:d=20", "-ac", "2", music]);
const refImage = path.join(media, "reference.jpg");
ff(["-f", "lavfi", "-i", "testsrc2=s=640x360", "-frames:v", "1", "-vf", "colorbalance=rs=0.3:gs=0.05:bs=-0.3,eq=saturation=1.4", refImage]);
const srt = path.join(media, "captions.srt");
writeFileSync(srt, "1\n00:00:00,500 --> 00:00:02,500\nHi, this is a quick test.\n\n2\n00:00:04,000 --> 00:00:06,500\nToday I want to show you how the cut works.\n");
const lutFile = path.join(media, "warm.cube");
writeFileSync(lutFile, "TITLE \"Warm\"\nLUT_3D_SIZE 2\n" + [0, 1].flatMap((b) => [0, 1].flatMap((g) => [0, 1].map((r) => `${Math.min(1, r * 1.05).toFixed(4)} ${g.toFixed(4)} ${(b * 0.95).toFixed(4)}`))).join("\n") + "\n");
const watchDir = path.join(media, "inbox");
mkdirSync(watchDir, { recursive: true });
// a local link for the link-import case, so it runs offline
const fileServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": statSync(cam2).size });
  createReadStream(cam2).pipe(res);
});
await new Promise((resolve) => fileServer.listen(Number(process.env.VIBE_EDIT_SMOKE_MEDIA_PORT ?? 0), "127.0.0.1", resolve));
const cam2Url = `http://127.0.0.1:${fileServer.address().port}/cam2.mp4`;
const html = path.join(media, "graphic.html");
writeFileSync(html, `<!doctype html><html><body style="margin:0;background:transparent"><div id="t" style="font:80px sans-serif;color:#fff;position:absolute;top:40%;left:10%">Smoke</div>
<script>window.vibeSeek = (s) => { document.getElementById("t").style.opacity = String(Math.min(1, s)); };</script></body></html>`);
const blenderScript = path.join(media, "scene.py");
writeFileSync(blenderScript, [
  "import bpy",
  "scene = bpy.context.scene",
  "scene.render.engine = 'BLENDER_WORKBENCH'",
  "scene.render.resolution_x, scene.render.resolution_y = 320, 180",
  "scene.frame_start, scene.frame_end = 1, 6",
  "cube = bpy.data.objects.get('Cube')",
  "if cube:",
  "    cube.rotation_euler = (0, 0, 0)",
  "    cube.keyframe_insert('rotation_euler', frame=1)",
  "    cube.rotation_euler = (0, 0, 1.2)",
  "    cube.keyframe_insert('rotation_euler', frame=6)",
].join("\n") + "\n");

// ------------------------------------------------------------------ server + MCP client
const paths = server.resolvePaths();
const live = await server.startServer({ port: Number(process.env.VIBE_EDIT_SMOKE_PORT ?? 0), paths });
const api = new mcp.HttpVibeClient(live.url, false, paths.home);
const mcpServer = mcp.createMcpServer(api);
const [a, b] = InMemoryTransport.createLinkedPair();
await mcpServer.connect(a);
const client = new Client({ name: "vibe-smoke", version: "1.0.0" });
await client.connect(b);

class Skip extends Error {}
const skip = (why) => {
  throw new Skip(why);
};

/** Call a tool like an MCP client; wait for background jobs and check their output files. */
async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.[0]?.text ?? "";
  if (res.isError) throw new Error(text.replace(/^Error: /, "").slice(0, 600));
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`reply is not JSON: ${text.slice(0, 200)}`);
  }
  if (data?.job?.id) {
    const job = await live.ctx.jobs.wait(data.job.id, 20 * 60 * 1000);
    if (job.status !== "succeeded") throw new Error(`job ${job.kind} ${job.status}: ${job.error ?? job.logs.slice(-3).join(" | ")}`);
    data.finished = job;
    for (const p of outputPaths(job.result)) {
      if (!existsSync(p) || statSync(p).size === 0) throw new Error(`job reported ${p} but the file is missing or empty`);
    }
  }
  return data;
}

function outputPaths(result) {
  const out = [];
  const walk = (v, key = "") => {
    if (typeof v === "string" && /(path|Path)$/.test(key) && path.isAbsolute(v) && /\.\w{2,5}$/.test(v)) out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(result);
  return out;
}

const fileOk = (p) => {
  if (!p || !existsSync(p) || statSync(p).size === 0) throw new Error(`expected file ${p} is missing or empty`);
  return path.basename(p);
};

// ------------------------------------------------------------------ cases, in workflow order
const state = { tools: {} };
const S = () => state.sample ?? skip("sample project was not created");
const M = () => state.main ?? skip("main project was not created");
const needs = (...ids) => {
  const missing = ids.filter((id) => state.tools[id] === false);
  if (missing.length) skip(`${missing.join(", ")} not installed`);
};
const latestJobPath = (r) => r.finished?.result?.outputPath ?? r.finished?.result?.outPath ?? r.finished?.result?.asset?.path ?? r.finished?.result?.path ?? "";

const STYLE = {
  id: "smoke-style", name: "Smoke Style", mode: "dark",
  palette: { bg: "#101114", surface: "#1a1c21", ink: "#f2f2f2", muted: "#9aa0a6", accent: "#72dfa5", accentDeep: "#2f8f62" },
  fonts: { display: "Inter", body: "Inter", mono: "JetBrains Mono" },
  cardStyle: "flat", backgroundTexture: "flat", faceCamSlot: true, neverList: ["neon gradients"],
  pacingRules: { maxConsecutiveAnimations: 2, minHoldSec: 1.2, maxSfxPer30s: 3, sfxLevelLuUnderVoice: [-18, -12] },
};

const CASES = [
  ["vibe_list_tools", async () => {
    const r = await call("vibe_list_tools");
    if (r.count !== mcp.TOOLS.length) throw new Error("Incomplete tool catalog");
    return `${r.count} tools`;
  }],
  ["vibe_call", async () => {
    const r = await call("vibe_call", { name: "vibe_list_skills", arguments: {} });
    if (!r.skills.length) throw new Error("Missing skills");
    return `${r.skills.length} skills`;
  }],
  ["vibe_status", async () => {
    const r = await call("vibe_status");
    if (!r.home || r.attachedUrl !== live.url) throw new Error(`unexpected status ${JSON.stringify(r)}`);
    return `home and attached URL reported, ${r.projectCount} projects`;
  }],
  ["vibe_setup_check", async () => {
    const r = await call("vibe_setup_check");
    const rows = (r.groups ?? []).flatMap((g) => g.tools);
    for (const t of rows) state.tools[t.id] = t.status === "ok";
    if (!rows.length) throw new Error(`no tool rows: ${JSON.stringify(r).slice(0, 120)}`);
    return `${rows.filter((t) => t.status === "ok").length}/${rows.length} tools ready`;
  }],
  ["vibe_list_skills", async () => `${(await call("vibe_list_skills")).skills.length} skills`],
  ["vibe_get_skill", async () => `${(await call("vibe_get_skill", { name: "vibe-edit-dialogue-pass" })).skill.content.length} chars`],
  ["vibe_list_sfx", async () => {
    const { sounds } = await call("vibe_list_sfx");
    if (!sounds.length) throw new Error("No built-in sounds");
    for (const sound of sounds) fileOk(sound.path);
    return `${sounds.length} sounds`;
  }],
  ["vibe_list_motion_library", async () => {
    const r = await call("vibe_list_motion_library", { kind: "all" });
    state.template = r.templates?.[0]?.id ?? r.templates?.[0]?.slug;
    return `${r.templates.length} templates, ${r.styles.length} styles, ${r.sfx.length} sounds`;
  }],
  ["vibe_create_sample", async () => {
    state.sample = (await call("vibe_create_sample")).project.id;
    return state.sample;
  }],
  ["vibe_create_project", async () => {
    const r = await call("vibe_create_project", { name: "Smoke talk", sourceVideoPath: clip, cutLevel: "balanced", micProfile: "no_mic" });
    state.main = r.project.id;
    return `${state.main} from ${speechKind}, ${r.project.sourceDurationSec.toFixed(1)}s`;
  }],
  ["vibe_list_projects", async () => {
    const r = await call("vibe_list_projects");
    if (r.projects.length < 2) throw new Error(`expected 2 projects, got ${r.projects.length}`);
    return `${r.projects.length} projects`;
  }],
  ["vibe_update_config", async () => {
    const r = await call("vibe_update_config", { projectId: M(), removeFillers: true, joinFadeMs: 6 });
    if (r.config.removeFillers !== true) throw new Error("config not saved");
    return "removeFillers and joinFadeMs saved";
  }],
  ["vibe_get_waveform", async () => {
    const r = await call("vibe_get_waveform", { projectId: M() });
    const peaks = r.peaks ?? r.waveform?.peaks ?? [];
    return `${peaks.length || Object.keys(r).join(",")} peaks`;
  }],
  ["vibe_run_first_cut", async () => {
    const r = await call("vibe_run_first_cut", { projectId: M() });
    state.firstCutJob = r.finished.id;
    const p = (await call("vibe_get_project", { projectId: M(), include: ["cutRanges", "takeGroups", "words"] }));
    state.ranges = p.cutRanges;
    state.groups = p.takeGroups;
    state.words = p.words;
    return `${p.cutRanges.length} ranges, ${p.takeGroups.length} take groups, ${p.words.length} words`;
  }],
  ["vibe_job", async () => {
    const r = await call("vibe_job", { action: "wait", jobId: state.firstCutJob });
    if (r.job.status !== "succeeded" || r.job.logs.length > 3) throw new Error("Unexpected job summary");
    return r.job.status;
  }],
  ["vibe_read", async () => {
    const r = await call("vibe_read", { name: "vibe_get_transcript", arguments: { projectId: S(), limit: 1 } });
    if (r.lines.length !== 1) throw new Error("Expected one phrase");
    return r.lines[0];
  }],
  ["vibe_hear", async () => {
    const clip = await call("vibe_hear", { projectId: S(), atSec: 2.65 });
    return fileOk(clip.outputPath);
  }],
  ["vibe_map_time", async () => {
    const r = await call("vibe_map_time", { projectId: S(), sourceSec: 4 });
    if (!r.kept || r.cutSec >= 4) throw new Error("Expected a kept moment after a cut");
    return String(r.cutSec);
  }],
  ["vibe_cut_batch", async () => {
    const r = await call("vibe_cut_batch", { projectId: S(), cuts: [{ phrase: "after the rain" }, { startWord: 999 }] });
    if (r.applied || r.passed !== 1 || r.failed !== 1) throw new Error("Unexpected preview");
    return r.results[0].words;
  }],
  ["vibe_get_project", async () => {
    const r = await call("vibe_get_project", { projectId: M(), include: ["versions", "notes"], jobId: state.firstCutJob });
    if (r.job?.status !== "succeeded" || !r.versions.length) throw new Error("job or versions missing");
    return `job ${r.job.status}, ${r.versions.length} version(s)`;
  }],
  ["vibe_check_transcript", async () => JSON.stringify(await call("vibe_check_transcript", { projectId: S() })).slice(0, 90)],
  ["vibe_cut_words", async () => {
    const r = await call("vibe_cut_words", { projectId: S(), phrase: "after the rain" });
    if (!r.changed?.length || r.project) throw new Error(`No short word cut reply: ${JSON.stringify(r).slice(0, 90)}`);
    await call("vibe_reset_cuts", { projectId: S() });
    return "word cut and reset";
  }],
  ["vibe_cut_span", async () => {
    const r = await call("vibe_cut_span", { projectId: S(), srcStart: 0.5, srcEnd: 1, kept: false });
    if (!r.changed?.length || r.project) throw new Error(`No short span cut reply: ${JSON.stringify(r).slice(0, 90)}`);
    await call("vibe_reset_cuts", { projectId: S() });
    return "span cut and reset";
  }],
  ["vibe_get_transcript", async () => {
    const r = await call("vibe_get_transcript", { projectId: M() });
    return `${r.wordCount} kept words`;
  }],
  ["vibe_search_transcript", async () => {
    if (!state.words?.length) skip("no transcript words (Whisper not installed or --fast)");
    const word = state.words.find((w) => w.word.replace(/\W/g, "").length > 3)?.word.replace(/\W/g, "") ?? state.words[0].word;
    const r = await call("vibe_search_transcript", { projectId: M(), query: word });
    if (!r.matchCount) throw new Error(`no match for ${word}`);
    return `${r.matchCount} match(es) for "${word}"`;
  }],
  ["vibe_fix_transcript", async () => {
    if (!state.words?.length) skip("no transcript words (Whisper not installed or --fast)");
    const r = await call("vibe_fix_transcript", { projectId: M(), replacements: [{ index: 0, replace: state.words[0].word }] });
    if (r.changed !== 1) throw new Error(`expected 1 change, got ${JSON.stringify(r).slice(0, 120)}`);
    return `${r.changed} word changed of ${r.wordCount}`;
  }],
  ["vibe_audit_joins", async () => {
    const r = await call("vibe_audit_joins", { projectId: M() });
    return JSON.stringify(r.summary ?? r).slice(0, 90);
  }],
  ["vibe_join_strip", async () => {
    const r = await call("vibe_join_strip", { projectId: M(), includeImage: false });
    if (!Array.isArray(r.rows) || r.rows.length !== r.shown || (r.shown && !r.outputPath)) throw new Error("Missing join strip");
    return `${r.shown} of ${r.joinsTotal} joins`;
  }],
  ["vibe_version_diff", async () => {
    const projectId = M();
    const { activeVersionId } = await call("vibe_list_versions", { projectId });
    const r = await call("vibe_version_diff", { projectId, from: activeVersionId, to: activeVersionId });
    if (r.removedSec !== 0 || r.restoredSec !== 0 || r.takes.length) throw new Error("Identical cuts differ");
    return r.summary;
  }],
  ["vibe_review_cut", async () => {
    const r = await call("vibe_review_cut", { projectId: M() });
    if (!Array.isArray(r.items)) throw new Error(`no review items list: ${JSON.stringify(r).slice(0, 90)}`);
    return `${r.joins} joins, ${r.items.length} item(s)`;
  }],
  ["vibe_dismiss_review_item", async () => {
    const review = await call("vibe_review_cut", { projectId: M() });
    const join = (review.items ?? []).find((i) => ["edge_in_sound", "tail_contact", "head_contact", "connected_cut"].includes(i.kind));
    if (!join) skip("no join item in the review to dismiss");
    const r = await call("vibe_dismiss_review_item", { projectId: M(), kind: "join", atSec: join.atSec, reason: "Smoke check" });
    await call("vibe_dismiss_review_item", { projectId: M(), kind: "join", atSec: join.atSec, undo: true });
    return r.message;
  }],
  ["vibe_tighten_range", async () => {
    const r = await call("vibe_tighten_range", { projectId: M(), startSec: 0, endSec: 20, maxPauseSec: 0.15, apply: false });
    if (r.applied !== false || typeof r.removedSec !== "number") throw new Error(`unexpected ${JSON.stringify(r).slice(0, 90)}`);
    return `${r.pausesShortened} pause(s), ${r.removedSec}s in preview`;
  }],
  ["vibe_fit_length", async () => {
    if (!state.words?.length) skip("no transcript words (Whisper not installed or --fast)");
    const r = await call("vibe_fit_length", { projectId: M(), targetSec: 8 });
    if (r.applied !== false || !Array.isArray(r.drops)) throw new Error(`unexpected ${JSON.stringify(r).slice(0, 90)}`);
    return `${r.currentSec}s -> ${r.predictedSec}s with ${r.drops.length} drop(s), preview`;
  }],
  ["vibe_find_hooks", async () => {
    if (!state.words?.length) skip("no transcript words (Whisper not installed or --fast)");
    return `${(await call("vibe_find_hooks", { projectId: M(), count: 3 })).hooks.length} hook(s)`;
  }],
  ["vibe_find_sponsor_segments", async () => `${(await call("vibe_find_sponsor_segments", { projectId: M() })).count} segment(s)`],
  ["vibe_check_repeats", async () => {
    const r = await call("vibe_check_repeats", { projectId: M() });
    return JSON.stringify(r.summary ?? r).slice(0, 90);
  }],
  ["vibe_select_take", async () => {
    const g = state.groups?.find((x) => x.takes.length > 1);
    if (!g) skip("no retake group detected in this clip");
    const other = g.takes.find((t) => !t.selected) ?? g.takes[0];
    const r = await call("vibe_select_take", { projectId: M(), groupId: g.id, takeIndex: other.takeIndex });
    if (!r.cutsPending) throw new Error("selecting a take should leave the cut pending");
    await call("vibe_reset_cuts", { projectId: M() });
    return `${g.id} take ${other.takeIndex} selected, then reset`;
  }],
  ["vibe_reject_take", async () => {
    const g = state.groups?.find((x) => x.takes.length > 1);
    if (!g) skip("no retake group detected in this clip");
    const r = await call("vibe_reject_take", { projectId: M(), groupId: g.id });
    if (!r.rejected) throw new Error(`group not rejected: ${JSON.stringify(r).slice(0, 90)}`);
    await call("vibe_reset_cuts", { projectId: M() }).catch(() => undefined);
    return `${g.id} rejected, ${r.restored} take(s) put back`;
  }],
  ["vibe_toggle_cut_range", async () => {
    const removed = state.ranges.find((r) => !r.kept) ?? skip("no removed range to restore");
    const r = await call("vibe_toggle_cut_range", { projectId: M(), rangeId: removed.id, kept: true });
    if (!r.range?.kept) throw new Error("range not kept");
    state.toggled = removed.id;
    return `${removed.id} restored`;
  }],
  ["vibe_batch_edit_cuts", async () => {
    // The first range's start and the last range's end are fixed, so trim interior kept ranges only.
    const kept = state.ranges.filter((r, i) => r.kept && i > 0 && r.srcEnd - r.srcStart > 0.1).slice(0, 2);
    if (!kept.length) skip("no interior kept ranges");
    const r = await call("vibe_batch_edit_cuts", { projectId: M(), edits: kept.map((x) => ({ rangeId: x.id, srcStart: x.srcStart + 0.02 })) });
    return `${r.editedCount} range(s) trimmed`;
  }],
  ["vibe_reset_cuts", async () => {
    const r = await call("vibe_reset_cuts", { projectId: M() });
    if (r.cutsPending) throw new Error("still pending after reset");
    return `${r.cutRangesCount} ranges restored`;
  }],
  ["vibe_apply_cut_feedback", async () => {
    const removed = state.ranges.find((r) => !r.kept) ?? skip("no removed range to restore");
    await call("vibe_toggle_cut_range", { projectId: M(), rangeId: removed.id, kept: true });
    await call("vibe_apply_cut_feedback", { projectId: M() });
    const v = await call("vibe_list_versions", { projectId: M() });
    return `now ${v.versions.length} versions, active ${v.activeVersionId}`;
  }],
  ["vibe_list_versions", async () => {
    const r = await call("vibe_list_versions", { projectId: M() });
    state.versions = r.versions;
    return r.versions.map((v) => `${v.id}:${v.stage}`).join(" ");
  }],
  ["vibe_restore_version", async () => {
    const r = await call("vibe_restore_version", { projectId: M(), versionId: "v1" });
    return `restored v1 as ${r.activeVersionId}`;
  }],
  ["vibe_import_feedback", async () => {
    const document = { format: "vibe-note", version: 1, media: { kind: "video" },
      notes: [{ id: "n1", atSec: 1, text: "Shorten the hold", category: "cut" }] };
    const r = await call("vibe_import_feedback", { projectId: S(), document });
    if (r.added !== 1) throw new Error("Missing note");
    return r.summary;
  }],
  ["vibe_export_notes", async () => {
    const r = await call("vibe_export_notes", { projectId: S() });
    if (r.format !== "vibe-note" || !r.notes.length) throw new Error("Missing note export");
    return `${r.notes.length} notes`;
  }],
  ["vibe_add_note", async () => {
    const r = await call("vibe_add_note", { projectId: M(), timestampSec: 1.5, text: "Smoke note: pause feels long", category: "pacing", whatFailed: "pause", whyItHurts: "drags", invariantRule: "Keep pauses under a second" });
    state.note = r.id ?? r.note?.id;
    if (!state.note) throw new Error(`no note id in ${JSON.stringify(r).slice(0, 120)}`);
    return state.note;
  }],
  ["vibe_list_notes", async () => `${(await call("vibe_list_notes", { projectId: M(), unresolvedOnly: true })).notes.length} open note(s)`],
  ["vibe_resolve_note", async () => {
    const r = await call("vibe_resolve_note", { projectId: M(), noteId: state.note ?? skip("no note") });
    if (!r.note?.resolvedInVersion) throw new Error("note not resolved");
    return `resolved in ${r.note.resolvedInVersion}`;
  }],
  ["vibe_promote_rule", async () => `${(await call("vibe_promote_rule", { projectId: M(), noteId: state.note ?? skip("no note") })).rules.length} rule(s)`],
  ["vibe_contact_sheet", async () => {
    const r = await call("vibe_contact_sheet", { projectId: M(), count: 6, columns: 3 });
    return fileOk(r.outputPath ?? r.path);
  }],
  ["vibe_extract_frame", async () => fileOk((await call("vibe_extract_frame", { projectId: M(), atSec: 2 })).outputPath)],
  ["vibe_sound_picture", async () => {
    const r = await call("vibe_sound_picture", { projectId: M(), atSec: 3 });
    return fileOk(r.outputPath ?? r.sheetPath ?? r.path);
  }],
  ["vibe_detect_faces", async () => `${(await call("vibe_detect_faces", { projectId: M(), atSec: 2 })).faces?.length ?? 0} face(s) in test pattern`],
  ["vibe_detect_screen_activity", async () => JSON.stringify(await call("vibe_detect_screen_activity", { projectId: M() })).slice(0, 80)],
  ["vibe_check_lip_sync", async () => JSON.stringify(await call("vibe_check_lip_sync", { projectId: M() })).slice(0, 80)],
  ["vibe_run_qa", async () => {
    const r = await call("vibe_run_qa", { projectId: M() });
    const qa = r.qa ?? r;
    if (typeof qa.passed !== "boolean") throw new Error(`no qa.passed in ${JSON.stringify(r).slice(0, 120)}`);
    return `passed=${qa.passed}, ${qa.flashFrames?.length ?? 0} flash frame flag(s)`;
  }],
  ["vibe_analyze_loudness", async () => {
    const r = await call("vibe_analyze_loudness", { projectId: M() });
    return `${r.integratedLufs ?? r.integrated_lufs} LUFS`;
  }],
  ["vibe_analyze_color", async () => {
    const r = await call("vibe_analyze_color", { projectId: M(), atSec: 2 });
    if (!r.scopes) throw new Error("no scopes");
    return "scopes and skin measured";
  }],
  ["vibe_extract_audio_clip", async () => fileOk((await call("vibe_extract_audio_clip", { projectId: M(), startSec: 1, endSec: 3 })).outputPath)],
  ["vibe_sync_audio", async () => {
    const r = await call("vibe_sync_audio", { projectId: M(), secondaryPath: cam2 });
    return `offset ${r.offsetSec ?? r.offset_sec}s`;
  }],
  ["vibe_detect_beats", async () => {
    const r = await call("vibe_detect_beats", { projectId: M(), audioPath: music });
    return `${Math.round(r.bpm)} BPM, ${r.beats?.length ?? 0} beats`;
  }],
  ["vibe_match_color", async () => {
    const r = await call("vibe_match_color", { projectId: M(), referencePath: refImage, atSec: 2 });
    return r.lutPath ? fileOk(r.lutPath) : JSON.stringify(r).slice(0, 80);
  }],
  ["vibe_create_lut", async () => {
    const r = await call("vibe_create_lut", { projectId: M(), name: "Smoke Look", preset: "warm_editorial" });
    return fileOk(r.outputPath ?? r.lutPath ?? r.path);
  }],
  ["vibe_lock_cut_and_master", async () => {
    const r = await call("vibe_lock_cut_and_master", { projectId: M(), micProfile: "wireless", colorGrade: "light" });
    const p = await call("vibe_get_project", { projectId: M() });
    if (!p.project.cutLocked) throw new Error("cut is not locked");
    return `locked, ${JSON.stringify(r.finished.stageLabel)}`;
  }],
  ["vibe_apply_grade", async () => fileOk(latestJobPath(await call("vibe_apply_grade", { projectId: M(), level: "light", preset: "warm_editorial" })))],
  ["vibe_duck_music", async () => fileOk(latestJobPath(await call("vibe_duck_music", { projectId: M(), musicPath: music })))],
  ["vibe_measure_levels", async () => {
    const r = await call("vibe_measure_levels", { projectId: M() });
    return `${r.phrases} phrase(s), spread ${r.rangeP10P90Db} dB`;
  }],
  ["vibe_even_levels", async () => {
    const r = await call("vibe_even_levels", { projectId: M() });
    const res = r.finished?.result ?? {};
    return `${fileOk(latestJobPath(r))}, spread ${res.before?.rangeP10P90Db} -> ${res.after?.rangeP10P90Db} dB`;
  }],
  ["vibe_reframe_punch_in", async () => fileOk(latestJobPath(await call("vibe_reframe_punch_in", { projectId: M(), aspect: "9:16", zoom: 1.1 })))],
  ["vibe_compose_pip", async () => fileOk(latestJobPath(await call("vibe_compose_pip", { projectId: M(), overlayPath: cam2, endSec: 6 })))],
  ["vibe_apply_transition", async () => fileOk(latestJobPath(await call("vibe_apply_transition", { projectId: M(), secondClipPath: cam2, kind: "dissolve" })))],
  ["vibe_speed_ramp", async () => fileOk(latestJobPath(await call("vibe_speed_ramp", { projectId: M(), startSec: 2, endSec: 4, speed: 2 })))],
  ["vibe_split_edit", async () => fileOk(latestJobPath(await call("vibe_split_edit", { projectId: M(), secondClipPath: cam2, mode: "l_cut" })))],
  ["vibe_multicam_switch", async () => fileOk(latestJobPath(await call("vibe_multicam_switch", { projectId: M(), cameraPaths: [cam2], switchMinSec: 3 })))],
  ["vibe_burn_captions", async () => {
    const args = { projectId: M(), style: "bold_pop" };
    if (!state.words?.length) args.srtPath = srt;
    return fileOk(latestJobPath(await call("vibe_burn_captions", args)));
  }],
  ["vibe_extract_clips", async () => {
    const r = await call("vibe_extract_clips", { projectId: M(), count: 1, minSec: 3, maxSec: 8 });
    const clips = r.finished.result?.clips ?? [];
    return `${clips.length} clip(s)`;
  }],
  ["vibe_save_style_pack", async () => {
    const r = await call("vibe_save_style_pack", { style: STYLE });
    return fileOk(path.join(r.folderPath, "SKILL.md"));
  }],
  ["vibe_curate_template", async () => {
    const r = await call("vibe_curate_template", { templateId: state.template ?? skip("no templates"), curation: "keep", note: "smoke" });
    return JSON.stringify(r).slice(0, 80);
  }],
  ["vibe_plan_beats", async () => {
    if (!state.words?.length) skip("beat planning needs transcript words (Whisper)");
    await call("vibe_plan_beats", { projectId: M(), styleId: STYLE.id });
    const p = await call("vibe_get_project", { projectId: M(), include: ["beats"] });
    state.beats = p.beats;
    return `${p.beats.length} beats, ${p.beats.filter((x) => x.templateSlug).length} graphic`;
  }],
  ["vibe_render_motion", async () => {
    if (!state.beats?.some((x) => x.templateSlug)) skip("no graphic beats were planned");
    await call("vibe_render_motion", { projectId: M(), engine: "canvas" });
    const v = await call("vibe_list_versions", { projectId: M() });
    return `active ${v.activeVersionId} (${v.versions.at(-1).stage})`;
  }],
  ["vibe_render_html_graphic", async () => {
    needs("playwright", "chromium");
    return fileOk(latestJobPath(await call("vibe_render_html_graphic", { projectId: M(), htmlPath: html, width: 320, height: 180, durationSec: 0.5, fps: 12 })));
  }],
  ["vibe_render_blender_scene", async () => {
    needs("blender");
    return fileOk(latestJobPath(await call("vibe_render_blender_scene", { projectId: M(), scriptPath: blenderScript, startFrame: 1, endFrame: 6, fps: 24, alpha: false })));
  }],
  ["vibe_export_deliverable", async () => {
    // Caption formats need timed words and alpha plates need graphic beats, so each is left out when missing.
    const captions = state.words?.length ? ["srt", "vtt"] : [];
    const plates = state.beats?.some((x) => x.templateSlug) ? ["prores_alpha_plates"] : [];
    const formats = ["mp4", "fcpxml", "otio", "edl", ...captions, "wav_stem", ...plates];
    const left = [captions.length ? "" : "srt and vtt need a transcript", plates.length ? "" : "alpha plates need graphic beats"].filter(Boolean);
    const failed = [];
    for (const format of formats) {
      try {
        await call("vibe_export_deliverable", { projectId: M(), format });
      } catch (e) {
        failed.push(`${format}: ${e.message.slice(0, 160)}`);
      }
    }
    if (failed.length) throw new Error(failed.join("; "));
    return `${formats.length} formats${left.length ? ` (${left.join("; ")})` : ""}`;
  }],
  ["vibe_scaffold_starter", async () => {
    state.starterDir = path.join(tmp, "starter");
    const r = await call("vibe_scaffold_starter", { template: "html", outDir: state.starterDir });
    return `${r.files?.length ?? 0} files`;
  }],
  ["vibe_render_starter", async () => {
    needs("playwright", "chromium");
    const r = await call("vibe_render_starter", { dir: state.starterDir ?? skip("no starter"), projectId: M() });
    return fileOk(latestJobPath(r) || r.outputPath || r.plate?.path);
  }],
  ["vibe_connect_agent", async () => {
    const r = await call("vibe_connect_agent", { target: "cursor" });
    if (!r.ok) throw new Error(r.message);
    return fileOk(path.join(process.env.VIBE_EDIT_USER_HOME, ".cursor", "mcp.json"));
  }],
  ["vibe_install_skills", async () => {
    const r = await call("vibe_install_skills", { target: "agents" });
    if (!r.ok) throw new Error(r.message);
    return `${r.installedCount} skills into the sandbox`;
  }],
  ["vibe_setup_install", async () => skip("installs system software; run it by hand")],
  ["vibe_open_studio", async () => {
    const r = await call("vibe_open_studio", { projectId: M(), launch: false });
    const page = await fetch(r.url);
    if (!page.ok) throw new Error(`Studio URL answered ${page.status}`);
    return r.url.replace(live.url, "<server>");
  }],
  ["vibe_diagnostics", async () => {
    const r = await call("vibe_diagnostics");
    return `${fileOk(r.path)} (${r.files.length} files, ${r.summary.failedJobs} failed jobs)`;
  }],
  ["vibe_mix_list", async () => `${(await call("vibe_mix_list", { projectId: M() })).mixes.length} mix(es)`],
  ["vibe_plan_get", async () => JSON.stringify(Object.keys(await call("vibe_plan_get", { projectId: M() }))).slice(0, 80)],
  ["vibe_edit_add", async () => {
    // Place both edits inside kept source time so the preview and render have a moment to show.
    const p = await call("vibe_get_project", { projectId: M(), include: ["cutRanges"] });
    const spans = (p.cutRanges ?? []).filter((x) => x.kept && x.srcEnd - x.srcStart >= 1.5).sort((a, b) => (b.srcEnd - b.srcStart) - (a.srcEnd - a.srcStart));
    if (!spans.length) skip("no kept range long enough for an edit");
    const a = spans[0], b = spans[1] ?? spans[0];
    const r = await call("vibe_edit_add", { projectId: M(), edits: [
      { kind: "title", srcStart: a.srcStart + 0.1, label: "Opening title", params: { text: "Smoke test", durationSec: 1.2 } },
      { kind: "zoom", srcStart: b.srcStart + 0.1, srcEnd: Math.min(b.srcEnd - 0.1, b.srcStart + 2.5), label: "Push in", params: { scale: 1.15, rampSec: 0.4 } },
    ] });
    state.edits = (r.added ?? []).map((e) => e.id);
    if (state.edits.length !== 2) throw new Error(`expected 2 edits: ${JSON.stringify(r).slice(0, 120)}`);
    return `${state.edits.length} proposed edits`;
  }],
  ["vibe_edits_list", async () => {
    const r = await call("vibe_edits_list", { projectId: M(), filter: "proposed" });
    if (r.edits.length < 2) throw new Error("proposed edits not listed");
    return `${r.edits.length} proposed`;
  }],
  ["vibe_edit_update", async () => {
    const r = await call("vibe_edit_update", { projectId: M(), editId: state.edits?.[1] ?? skip("no edit"), label: "Push in slowly", params: { rampSec: 0.6 } });
    return r.edit.label;
  }],
  ["vibe_plan_validate", async () => JSON.stringify(await call("vibe_plan_validate", { projectId: M() })).slice(0, 90)],
  ["vibe_edit_review", async () => {
    const r = await call("vibe_edit_review", { projectId: M(), editIds: state.edits ?? skip("no edits"), decision: "keep" });
    return `${r.changed.length} kept`;
  }],
  ["vibe_plan_undo", async () => JSON.stringify(await call("vibe_plan_undo", { projectId: M() })).slice(0, 70)],
  ["vibe_plan_redo", async () => {
    await call("vibe_plan_redo", { projectId: M() });
    const kept = (await call("vibe_edits_list", { projectId: M(), filter: "kept" })).edits.length;
    if (kept !== 2) throw new Error(`expected 2 kept edits after redo, got ${kept}`);
    return "undo and redo restored 2 kept edits";
  }],
  ["vibe_preview_edit", async () => {
    const r = await call("vibe_preview_edit", { projectId: M(), editId: state.edits?.[1] ?? skip("no edit"), previewHeight: 360 });
    return `${fileOk(r.finished?.result?.beforePath)} and ${fileOk(r.finished?.result?.afterPath)}`;
  }],
  ["vibe_render_plan", async () => fileOk(latestJobPath(await call("vibe_render_plan", { projectId: M(), mode: "preview", previewHeight: 360 })))],
  ["vibe_mix_create", async () => {
    const r = await call("vibe_mix_create", { projectId: M(), name: "Vertical", aspect: "9:16", platform: "shorts" });
    state.mix = r.mix?.id;
    return `${state.mix} ${r.mix?.width}x${r.mix?.height}`;
  }],
  ["vibe_mix_update", async () => (await call("vibe_mix_update", { projectId: M(), mixId: state.mix ?? skip("no mix"), name: "Vertical cut" })).mix.name],
  ["vibe_mix_delete", async () => (await call("vibe_mix_delete", { projectId: M(), mixId: state.mix ?? skip("no mix") })).deleted],
  ["vibe_asset_add", async () => {
    const r = await call("vibe_asset_add", { projectId: M(), path: refImage, mode: "copy", license: "CC0", attribution: "smoke test" });
    state.asset = r.asset?.id ?? r.id;
    if (!state.asset) throw new Error(`no asset id: ${JSON.stringify(r).slice(0, 120)}`);
    return `${state.asset} added`;
  }],
  ["vibe_assets_list", async () => {
    const r = await call("vibe_assets_list", { projectId: M() });
    const list = r.assets ?? [];
    if (!list.some((a) => a.id === state.asset)) throw new Error("added asset not listed");
    return `${list.length} asset(s)`;
  }],
  ["vibe_lut_import", async () => {
    const r = await call("vibe_lut_import", { projectId: M(), path: lutFile, name: "Smoke Warm" });
    return JSON.stringify(r.asset?.name ?? r.name ?? r).slice(0, 60);
  }],
  ["vibe_captions_import", async () => {
    const r = await call("vibe_captions_import", { projectId: M(), path: srt });
    const cues = r.track?.cueCount ?? r.track?.cues?.length ?? r.cueCount;
    if (!cues) throw new Error(`no cues: ${JSON.stringify(r).slice(0, 120)}`);
    return `${typeof cues === "number" ? cues : cues.length} cue(s)`;
  }],
  ["vibe_export_captions", async () => {
    const r = await call("vibe_export_captions", { projectId: M(), format: "vtt" });
    return fileOk(r.outputPath ?? r.path);
  }],
  ["vibe_export_premiere_xml", async () => {
    const r = await call("vibe_export_premiere_xml", { projectId: M(), sequenceName: "Smoke" });
    return fileOk(r.outputPath ?? r.path ?? latestJobPath(r));
  }],
  ["vibe_export_chapters", async () => {
    const r = await call("vibe_export_chapters", { projectId: M(), minSec: 5, minCount: 1 });
    return `${(r.chapters ?? []).length} chapter(s)`;
  }],
  ["vibe_export_estimate", async () => {
    const r = await call("vibe_export_estimate", { projectId: M() });
    return JSON.stringify(r).slice(0, 80);
  }],
  ["vibe_narration_voices", async () => `${((await call("vibe_narration_voices")).voices ?? []).length} voice(s)`],
  ["vibe_narration_generate", async () => {
    const r = await call("vibe_narration_generate", { projectId: M(), text: "This is a short narration test.", engine: "auto" });
    const out = latestJobPath(r) || r.asset?.path || r.outputPath;
    if (!out) throw new Error(`no output: ${JSON.stringify({ ...r, finished: r.finished?.result }).slice(0, 300)}`);
    return fileOk(out);
  }],
  ["vibe_watch_folder", async () => {
    await call("vibe_watch_folder", { projectId: M(), action: "set", path: watchDir, mode: "copy" });
    ff(["-f", "lavfi", "-i", "sine=f=440:d=1", "-ac", "1", path.join(watchDir, "drop.wav")]);
    await new Promise((r) => setTimeout(r, 1500));
    await call("vibe_watch_folder", { projectId: M(), action: "scan" });
    await call("vibe_watch_folder", { projectId: M(), action: "clear" });
    const assets = (await call("vibe_assets_list", { projectId: M() })).assets ?? [];
    const hit = assets.filter((a) => /drop/.test(a.name ?? a.path ?? ""));
    if (hit.length !== 1) throw new Error(`expected the dropped file imported once, found ${hit.length}`);
    return "dropped file imported once";
  }],
  ["vibe_import_url", async () => {
    const r = await call("vibe_import_url", { projectId: M(), url: cam2Url, name: "Linked camera" });
    const out = latestJobPath(r) || r.asset?.path;
    if (!out) throw new Error(`no output: ${JSON.stringify({ ...r, finished: r.finished?.result }).slice(0, 300)}`);
    return fileOk(out);
  }],
  ["vibe_web_capture", async () => {
    if (!opt("network")) skip("needs --network");
    return fileOk(latestJobPath(await call("vibe_web_capture", { projectId: M(), url: "https://example.com", width: 1280, height: 720 })));
  }],
  ["vibe_find_images", async () => {
    if (!opt("network")) skip("needs --network");
    const r = await call("vibe_find_images", { query: "harbor at night", limit: 3 });
    state.image = (r.results ?? r.images ?? [])[0]?.title;
    return `${(r.results ?? r.images ?? []).length} image(s)`;
  }],
  ["vibe_asset_download", async () => {
    if (!opt("network") || !state.image) skip("needs --network and a search result");
    const r = await call("vibe_asset_download", { projectId: M(), title: state.image, maxWidth: 1280 });
    return `${fileOk(latestJobPath(r) || r.asset?.path)}, ${r.asset?.license ?? "license unknown"}`;
  }],
  ["vibe_brand_icon", async () => {
    if (!opt("network")) skip("needs --network");
    const r = await call("vibe_brand_icon", { projectId: M(), name: "nodedotjs" });
    return fileOk(r.asset?.path ?? latestJobPath(r));
  }],
  ["vibe_fetch_video_clip", async () => {
    if (!opt("network")) skip("needs --network (downloads from a public video page)");
    skip("run by hand with a video URL you have the right to use");
  }],
  ["vibe_asset_remove", async () => {
    const r = await call("vibe_asset_remove", { projectId: M(), assetId: state.asset ?? skip("no asset") });
    return JSON.stringify(r).slice(0, 60);
  }],
  ["vibe_make", async () => {
    // A level the main project does not use, so the road starts its own project from the same recording.
    const r = await call("vibe_make", { sourceVideoPath: clip, level: "tight", out: path.join(media, "made.mp4") });
    const res = r.finished.result;
    if (r.projectId === M() || res.stages.length !== 4) throw new Error(`unexpected road: ${JSON.stringify(res.stages).slice(0, 200)}`);
    fileOk(path.join(media, "made.mp4"));
    return `${fileOk(res.outputPath)}, ${res.durationSec.toFixed(1)}s, QA ${res.qa.passed ? "passed" : "failed"}`;
  }],
  ["vibe_delete_project", async () => {
    const preview = await call("vibe_delete_project", { projectId: S() });
    if (!preview.dryRun || preview.id !== S()) throw new Error("Missing deletion preview");
    const r = await call("vibe_delete_project", { projectId: S(), confirm: true });
    if (!r.ok) throw new Error("delete failed");
    return `deleted ${S()}`;
  }],
];

// ------------------------------------------------------------------ run
const names = mcp.TOOLS.map((t) => t.name);
const caseNames = new Set(CASES.map(([n]) => n));
const results = [];
const started = Date.now();
console.log(`Vibe Edit tool smoke test: ${names.length} tools, library ${paths.home}`);
console.log(`Media: ${speechKind}, transcriber ${process.env.VIBE_EDIT_TRANSCRIBER ?? "auto"}\n`);
for (const [name, run] of CASES) {
  if (!names.includes(name)) {
    results.push({ name, status: "FAIL", note: "case exists but the tool is not registered" });
    continue;
  }
  if (only && !only.has(name) && !["vibe_setup_check", "vibe_create_sample", "vibe_create_project", "vibe_run_first_cut"].includes(name)) continue;
  const t0 = Date.now();
  let status = "PASS";
  let note = "";
  try {
    note = (await run()) ?? "";
  } catch (e) {
    status = e instanceof Skip ? "SKIP" : "FAIL";
    note = e instanceof Error ? e.message : String(e);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  results.push({ name, status, note, secs });
  console.log(`${status.padEnd(5)} ${name.padEnd(28)} ${secs.padStart(6)}s  ${String(note).replace(/\s+/g, " ").slice(0, 160)}`);
}
const untested = names.filter((n) => !caseNames.has(n));
for (const name of untested) {
  results.push({ name, status: "UNTESTED", note: "add a case to scripts/smoke_all_tools.mjs" });
  console.log(`UNTESTED ${name}`);
}

const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped, ${untested.length} untested in ${((Date.now() - started) / 1000).toFixed(0)}s`);
if (opt("json")) console.log(JSON.stringify({ results }, null, 2));

await client.close().catch(() => undefined);
await live.close();
fileServer.close();
if (opt("keep")) console.log(`Kept ${tmp}`);
else rmSync(tmp, { recursive: true, force: true });
process.exit(count("FAIL") || (opt("strict") && untested.length) ? 1 : 0);
