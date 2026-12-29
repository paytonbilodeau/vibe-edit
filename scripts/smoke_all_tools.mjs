#!/usr/bin/env node
// Smoke-test every Vibe Edit MCP tool end to end in a throwaway library.
//
//   npm run build && npm run test:tools            all tools, Whisper if installed
//   npm run test:tools -- --fast                    acoustic cuts only (no Whisper)
//   npm run test:tools -- --speech                  require synthesized speech and timed words
//   npm run test:tools -- --network                 also run free image search and download tools
//   npm run test:tools -- --only vibe_run_qa,vibe_status --keep --strict
//
// Tools go through a real MCP client and the HTTP server, like an AI client would.
// Each tool prints PASS, FAIL or SKIP (e.g. a browser or live service is needed). Tools in
// TOOLS without a case below are listed as UNTESTED so new tools get noticed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const opt = (name) => argv.includes(`--${name}`);
if (opt("fast") && opt("speech")) throw new Error("Choose --fast or --speech.");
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
  BLENDER_USER_RESOURCES: path.join(tmp, "user", "blender"),
});
delete process.env.VIBE_EDIT_URL;
if (opt("fast")) process.env.VIBE_EDIT_TRANSCRIBER = "none";
if (!opt("network")) process.env.VIBE_EDIT_NO_TOOLBOX_NETWORK = "1";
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
if (!existsSync(speech) && opt("speech")) {
  ff(["-stream_loop", "-1", "-i", path.join(root, "assets", "setup-speech.mp4"), "-vn", "-t", "20", "-ar", "48000", "-ac", "1", speech]);
  speechKind = "bundled speech";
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
  if (name === "vibe_study_reference") {
    assert.equal(res.content.length, args.includeImage ? 2 : 1);
    if (args.includeImage) {
      const sheet = res.content[1];
      assert.equal(sheet.type, "image");
      assert.equal(sheet.mimeType, "image/jpeg");
      assert.ok(sheet.data.startsWith("/9j/"), "missing JPEG contact sheet");
    }
  }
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
  const info = p && statSync(p, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) throw new Error(`expected file ${p} is missing or empty`);
  return path.basename(p);
};

// ------------------------------------------------------------------ cases, in workflow order
const state = { tools: {} };
const S = () => state.sample ?? skip("sample project was not created");
const M = () => state.main ?? skip("main project was not created");
// Field Notes has known timed words even when the generated recording uses acoustic cuts.
const spokenProject = () => state.words?.length ? M() : S();
const preferences = (projectId) => call("vibe_get_project", { projectId, include: ["rules", "notes"] });
const context = { clientId: "Studio A", channelId: "Tutorials", format: "lesson" };
const titles = ["How to cut 20 seconds of footage", "How to cut 20 hours of footage"];
const briefKey = () => ({ briefId: state.brief.briefId, revision: state.brief.revision });
const packageChange = async (name, args) => {
  const key = briefKey();
  const updated = await call(name, { ...key, ...args });
  assert.equal(updated.briefId, key.briefId);
  assert.equal(updated.revision, key.revision + 1);
  state.brief = updated;
  return updated;
};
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
    assert.equal(r.count, names.length);
    assert.deepEqual(r.tools.map(t => t.name).sort(), [...names].sort());
    return `${r.count} tools`;
  }],
  ["vibe_call", async () => {
    const r = await call("vibe_call", { name: "vibe_list_skills", arguments: {} });
    if (!r.skills.length) throw new Error("Missing skills");
    return `${r.skills.length} skills`;
  }],
  ["vibe_status", async () => {
    const r = await call("vibe_status");
    assert.equal(r.home, process.env.VIBE_EDIT_HOME);
    assert.equal(r.attachedUrl, live.url);
    assert.equal(r.projectCount, 0);
    return `home and attached URL reported, ${r.projectCount} projects`;
  }],
  ["vibe_toolbox", async () => {
    const r = await call("vibe_toolbox", { goals: ["motion"] });
    if (!opt("network")) assert.equal(r.source, "bundled");
    assert.ok(r.installedIds.includes("hyperframes") || r.groups.recommended.some(t => t.id === "hyperframes"));
    assert.equal(r.installedIds.length, r.counts.installed);
    return `${r.source} toolbox, ${r.counts.installed} found locally`;
  }],
  ["vibe_setup_check", async () => {
    const r = await call("vibe_setup_check");
    const rows = (r.groups ?? []).flatMap((g) => g.tools);
    for (const t of rows) state.tools[t.id] = t.status === "ok";
    if (!rows.length) throw new Error(`no tool rows: ${JSON.stringify(r).slice(0, 120)}`);
    return `${rows.filter((t) => t.status === "ok").length}/${rows.length} tools ready`;
  }],
  ["vibe_list_skills", async () => {
    const { skills } = await call("vibe_list_skills");
    for (const name of ["vibe-edit", "vibe-edit-package", "vibe-edit-feedback", "vibe-edit-reverse-style"]) {
      assert.ok(skills.some(s => s.name === name), `missing ${name}`);
    }
    return `${skills.length} skills`;
  }],
  ["vibe_get_skill", async () => {
    const { skill } = await call("vibe_get_skill", { name: "vibe-edit-dialogue-pass" });
    assert.equal(skill.content, readFileSync(skill.filePath, "utf8"));
    return `${skill.content.length} chars`;
  }],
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
  ["vibe_study_reference", async () => {
    // Source time differs from elapsed time in the requested window.
    const referencePath = path.join(media, "reference.mkv");
    ff([...["red", "white", "blue"].flatMap(c => ["-f", "lavfi", "-i", `color=${c}:s=96x54:r=8:d=1`]),
      "-f", "lavfi", "-i", "aevalsrc='0.25*sin(2*PI*400*t)*(1-between(t,1,1.5))':s=8000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a",
      "-c:v", "ffv1", "-c:a", "pcm_s16le", referencePath]);
    const original = readFileSync(referencePath);
    const r = await call("vibe_study_reference", { referencePath, startSec: 0.5, endSec: 2.5, includeImage: true });
    assert.equal(r.durationSec, 3);
    assert.equal(r.sampling.sampledSec, 2);
    assert.equal(r.windows.length, 1);
    const [w] = r.windows;
    assert.deepEqual([w.startSec, w.endSec], [0.5, 2.5]);
    assert.deepEqual(w.cutCandidates.map(c => c.atSec), [1, 2]);
    assert.deepEqual(w.sound.quietSpansSec, [[1, 1.5]]);
    assert.equal(w.sound.levelRises[0].atSec, 1.5);
    assert.equal(r.pacing.medianBetweenCutsSec, 1);
    assert.equal(r.sheetJpegBase64, undefined);
    const crop = await call("vibe_study_reference", { referencePath, startSec: 1.25, endSec: 2.75 });
    assert.deepEqual(crop.windows[0].cutCandidates.map(c => c.atSec), [2]);
    assert.ok(original.equals(readFileSync(referencePath)));
    assert.equal((await call("vibe_list_projects")).projects.length, 0);
    return "cuts at 1s and 2s, quiet from 1s to 1.5s, JPEG by request only";
  }],
  ["vibe_package_create", async () => {
    state.brief = await call("vibe_package_create", {
      topic: "Removing pauses from a recording", audience: "Video editors", titles, formats: ["youtube", "shorts"],
    });
    assert.ok(state.brief.briefId);
    assert.equal(state.brief.revision, 1);
    assert.equal(state.brief.projectId, undefined);
    assert.deepEqual(state.brief.titles, titles);
    return "pre-recording brief saved";
  }],
  ["vibe_package_list", async () => {
    const { briefs } = await call("vibe_package_list");
    assert.equal(briefs.length, 1);
    assert.equal(briefs[0].briefId, state.brief.briefId);
    assert.equal(briefs[0].topic, state.brief.topic);
    assert.deepEqual(briefs[0].formats, state.brief.formats);
    return briefs[0].topic;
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
  ["vibe_package_update", async () => {
    const stale = briefKey();
    const updated = await packageChange("vibe_package_update", { projectId: M(), proof: "The recording lasts 20 seconds." });
    assert.equal(updated.projectId, M());
    assert.deepEqual(updated.titles, titles);
    await assert.rejects(call("vibe_package_update", { ...stale, topic: "Stale update" }), /brief changed/i);
    return "linked project and rejected stale revision";
  }],
  ["vibe_package_get", async () => {
    assert.deepEqual(await call("vibe_package_get", { briefId: state.brief.briefId }), state.brief);
    assert.deepEqual(await call("vibe_package_get", { projectId: M() }), state.brief);
    return "same brief by project and brief ID";
  }],
  ["vibe_package_image", async () => {
    const flat = path.join(media, "flat.png");
    ff(["-f", "lavfi", "-i", "color=gray:s=1280x720", "-frames:v", "1", flat]);
    const add = filePath => packageChange("vibe_package_image", { filePath, format: "youtube", thumbnailText: "" });
    const first = await add(flat);
    const second = await add(refImage);
    assert.notEqual(first.variantId, second.variantId);
    assert.notEqual(first.digest, second.digest);
    assert.equal(first.metrics.contrastRange, 0);
    assert.ok(second.metrics.contrastRange > 0);
    assert.deepEqual([first.metrics.width, second.metrics.width], [1280, 640]);
    for (const [saved, original] of [[first, flat], [second, refImage]]) {
      assert.notEqual(saved.filePath, original);
      assert.ok(readFileSync(saved.filePath).equals(readFileSync(original)));
    }
    state.images = [first, second];
    return "two copied and measured variants in one format";
  }],
  ["vibe_package_annotate", async () => {
    const point = { x: 0.25, y: 0.5 };
    for (const image of state.images) {
      const marked = await packageChange("vibe_package_annotate", { variantId: image.variantId, point, text: "Increase contrast" });
      const variant = marked.variants.find(v => v.variantId === image.variantId);
      assert.equal(variant.annotations.length, 1);
      const [note] = variant.annotations;
      assert.equal(note.digest, image.digest);
      assert.deepEqual(note.point, point);
      assert.equal(note.version, 1);
    }
    return "marks attached to their own image versions";
  }],
  ["vibe_package_resolve", async () => {
    const [first, second] = state.brief.variants;
    const { variantId } = first;
    const annotationIds = [first.annotations[0].annotationId];
    const revised = path.join(media, "contrast.png");
    ff(["-f", "lavfi", "-i", "color=black:s=1280x720,drawbox=x=128:y=80:w=480:h=500:color=white:t=fill", "-frames:v", "1", revised]);
    const image = await packageChange("vibe_package_image", {
      variantId, format: "youtube", filePath: revised, summary: "Add a contrasting subject", thumbnailText: "",
    });
    assert.equal(image.version, 2);
    assert.ok(image.metrics.contrastRange > 0);
    await assert.rejects(call("vibe_package_resolve", { ...briefKey(), variantId: second.variantId, annotationIds }), /open annotations/i);
    const saved = await packageChange("vibe_package_resolve", { variantId, annotationIds });
    assert.deepEqual(saved.variants[1], second);
    assert.deepEqual(saved.variants[0].versions[0], first.versions[0]);
    assert.deepEqual(saved.variants[0].annotations, [{ ...first.annotations[0], resolvedInVersion: 2 }]);
    assert.deepEqual(await call("vibe_package_get", { projectId: M() }), saved);
    return "one mark resolved in v2, other variant and v1 preserved";
  }],
  ["vibe_package_compare", async () => {
    const report = await call("vibe_package_compare", { projectId: M(), format: "youtube" });
    assert.equal(report.pairs.length, 4);
    for (const [i, image] of state.images.entries()) {
      const pairs = report.pairs.filter(p => p.variantId === image.variantId);
      assert.equal(pairs.length, 2);
      assert.ok(pairs.every(p => p.version === (i === 0 ? 2 : 1)));
      assert.ok(Number.isFinite(pairs.find(p => p.title === titles[0]).totalScore));
      assert.equal(pairs.find(p => p.title === titles[1]).totalScore, null);
    }
    assert.ok(report.titles[1].unconfirmed.length > 0);
    return "two current images × two titles, unsupported totals withheld";
  }],
  ["vibe_update_config", async () => {
    const r = await call("vibe_update_config", { projectId: M(), removeFillers: true, joinFadeMs: 6 });
    assert.equal(r.config.removeFillers, true);
    assert.equal(r.config.joinFadeMs, 6);
    return "removeFillers and joinFadeMs saved";
  }],
  ["vibe_get_waveform", async () => {
    const r = await call("vibe_get_waveform", { projectId: M() });
    const peaks = r.peaks ?? r.waveform?.peaks ?? [];
    assert.ok(peaks.length > 0 && peaks.some(value => value > 0), "silent or missing waveform");
    return `${peaks.length} peaks`;
  }],
  ["vibe_run_first_cut", async () => {
    const r = await call("vibe_run_first_cut", { projectId: M() });
    state.firstCutJob = r.finished.id;
    const p = (await call("vibe_get_project", { projectId: M(), include: ["cutRanges", "takeGroups", "words"] }));
    state.ranges = p.cutRanges;
    state.groups = p.takeGroups;
    state.words = p.words;
    assert.ok(state.ranges.some(r => r.kept) && state.ranges.some(r => !r.kept), "expected speech and trimmed pauses");
    if (opt("fast")) assert.equal(state.words.length, 0);
    if (opt("speech")) assert.ok(state.words.some(w => w.word.trim() && w.end > w.start), "speech mode needs timed words");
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
  ["vibe_check_transcript", async () => {
    const r = await call("vibe_check_transcript", { projectId: S() });
    assert.ok(Array.isArray(r.issues) && r.count >= r.issues.length);
    return `${r.count} issue(s) in the sample`;
  }],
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
    const r = await call("vibe_get_transcript", { projectId: spokenProject() });
    assert.ok(r.wordCount > 0 && r.lines.length > 0);
    return `${r.wordCount} kept words`;
  }],
  ["vibe_search_transcript", async () => {
    const word = state.words?.length
      ? state.words.find(w => w.word.replace(/\W/g, "").length > 3)?.word.replace(/\W/g, "") ?? state.words[0].word
      : "after the rain";
    const r = await call("vibe_search_transcript", { projectId: spokenProject(), query: word });
    if (!r.matchCount) throw new Error(`no match for ${word}`);
    assert.ok(r.matches[0].endSec > r.matches[0].startSec);
    return `${r.matchCount} match(es) for "${word}"`;
  }],
  ["vibe_fix_transcript", async () => {
    const projectId = S();
    const read = () => call("vibe_get_transcript", { projectId, scope: "all", format: "words", limit: 1 });
    const [before] = (await read()).words;
    for (const replace of ["Travel", before.word]) {
      const r = await call("vibe_fix_transcript", { projectId, replacements: [{ index: before.sourceIndex, replace }] });
      assert.equal(r.changed, 1);
      assert.equal((await read()).words[0].word, replace);
    }
    return "replaced, verified and restored the first sample word";
  }],
  ["vibe_audit_joins", async () => {
    const r = await call("vibe_audit_joins", { projectId: M() });
    const { joinsTotal, flaggedCount } = r.summary ?? r;
    assert.ok(joinsTotal > 0 && flaggedCount >= 0 && flaggedCount <= joinsTotal);
    return `${flaggedCount} of ${joinsTotal} joins flagged`;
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
    const atSec = join?.atSec ?? (await call("vibe_check_repeats", { projectId: M() })).repeats[0]?.secondSrcStart;
    const args = atSec == null ? { projectId: S(), kind: "join", atSec: 2.65 }
      : { projectId: M(), kind: join ? "join" : "repeat", atSec };
    const r = await call("vibe_dismiss_review_item", { ...args, reason: "Smoke check" });
    assert.equal(r.reviewDismissals.length, 1);
    const undo = await call("vibe_dismiss_review_item", { ...args, undo: true });
    assert.deepEqual(undo.reviewDismissals, []);
    return r.message;
  }],
  ["vibe_tighten_range", async () => {
    const r = await call("vibe_tighten_range", { projectId: M(), startSec: 0, endSec: 20, maxPauseSec: 0.15, apply: false });
    if (r.applied !== false || typeof r.removedSec !== "number") throw new Error(`unexpected ${JSON.stringify(r).slice(0, 90)}`);
    return `${r.pausesShortened} pause(s), ${r.removedSec}s in preview`;
  }],
  ["vibe_fit_length", async () => {
    const r = await call("vibe_fit_length", { projectId: spokenProject(), targetSec: state.words?.length ? 8 : 5 });
    if (r.applied !== false || !Array.isArray(r.drops)) throw new Error(`unexpected ${JSON.stringify(r).slice(0, 90)}`);
    assert.ok(r.predictedSec > 0 && r.predictedSec <= r.currentSec);
    return `${r.currentSec}s -> ${r.predictedSec}s with ${r.drops.length} drop(s), preview`;
  }],
  ["vibe_find_hooks", async () => {
    const { hooks } = await call("vibe_find_hooks", { projectId: spokenProject(), count: 3 });
    assert.ok(hooks.length > 0 && hooks.length <= 3 && hooks.every(h => h.text && h.start < h.end));
    return `${hooks.length} timed hook(s)`;
  }],
  ["vibe_find_sponsor_segments", async () => {
    const r = await call("vibe_find_sponsor_segments", { projectId: spokenProject() });
    assert.equal(r.count, 0);
    return "no sponsor in the fixture";
  }],
  ["vibe_check_repeats", async () => {
    const r = await call("vibe_check_repeats", { projectId: M() });
    assert.equal(typeof r.passed, "boolean");
    assert.ok(r.repeats.every(hit => hit.phrase && hit.secondSrcStart >= 0));
    return `${r.repeats.length} repeat(s), ${r.shortClips.length} short clip(s)`;
  }],
  ["vibe_select_take", async () => {
    const g = state.groups?.find((x) => x.takes.length > 1);
    if (!g) {
      await assert.rejects(call("vibe_select_take", { projectId: M(), groupId: "missing", takeIndex: 1 }), /take group .*not found/);
      skip("missing group rejected, no retake group detected");
    }
    const other = g.takes.find((t) => !t.selected) ?? g.takes[0];
    const r = await call("vibe_select_take", { projectId: M(), groupId: g.id, takeIndex: other.takeIndex });
    if (!r.cutsPending) throw new Error("selecting a take should leave the cut pending");
    assert.equal(r.takeGroup.selectedIndex, other.takeIndex);
    await call("vibe_reset_cuts", { projectId: M() });
    return `${g.id} take ${other.takeIndex} selected, then reset`;
  }],
  ["vibe_reject_take", async () => {
    const g = state.groups?.find((x) => x.takes.length > 1);
    if (!g) {
      await assert.rejects(call("vibe_reject_take", { projectId: M(), groupId: "missing" }), /take group .*not found/);
      skip("missing group rejected, no retake group detected");
    }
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
    assert.equal(r.editedCount, kept.length);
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
    assert.equal(v.versions.length, 2);
    assert.equal(v.activeVersionId, v.versions.at(-1).id);
    return `now ${v.versions.length} versions, active ${v.activeVersionId}`;
  }],
  ["vibe_list_versions", async () => {
    const r = await call("vibe_list_versions", { projectId: M() });
    state.versions = r.versions;
    return r.versions.map((v) => `${v.id}:${v.stage}`).join(" ");
  }],
  ["vibe_restore_version", async () => {
    const r = await call("vibe_restore_version", { projectId: M(), versionId: "v1" });
    const { versions } = await call("vibe_list_versions", { projectId: M() });
    assert.notEqual(r.activeVersionId, "v1");
    assert.equal(versions.at(-1).id, r.activeVersionId);
    assert.equal(versions.at(-1).sha256, versions[0].sha256);
    return `restored v1 as ${r.activeVersionId}`;
  }],
  ["vibe_import_feedback", async () => {
    const projectId = S();
    const document = { format: "vibe-note", version: 1, media: { kind: "video" },
      notes: ["A", "B"].map(variant => ({ id: "n1", variant, atSec: 1, text: "Shorten the hold", category: "cut",
        marks: [{ kind: "point", points: [{ x: 0.2, y: 0.3 }] }] })) };
    const r = await call("vibe_import_feedback", { projectId, document });
    assert.deepEqual([r.added, r.duplicates], [2, 0]);
    const { notes } = await call("vibe_list_notes", { projectId });
    assert.equal(notes.length, 2);
    assert.notEqual(notes[0].id, notes[1].id);
    await assert.rejects(call("vibe_promote_rule", { projectId, noteId: notes[0].id }), /local creator/i);
    await call("vibe_resolve_note", { projectId, noteId: notes.find(n => n.variant === "A").id });
    const before = await preferences(projectId);
    const file = path.join(media, "feedback.json");
    writeFileSync(file, JSON.stringify({ ...document, notes: [...document.notes].reverse() }));
    const retry = await call("vibe_import_feedback", { projectId, path: file });
    assert.deepEqual([retry.added, retry.duplicates], [0, 2]);
    const after = await preferences(projectId);
    assert.deepEqual(after.notes, before.notes);
    assert.deepEqual(after.rules, []);
    assert.deepEqual(after.learningReview.suggestions, []);
    return "two variants, reordered file retry kept both notes and resolution";
  }],
  ["vibe_export_notes", async () => {
    const r = await call("vibe_export_notes", { projectId: S() });
    assert.equal(r.format, "vibe-note");
    assert.equal(r.version, 1);
    assert.deepEqual(r.notes.map(n => n.variant).sort(), ["A", "B"]);
    for (const note of r.notes) {
      assert.equal(note.resolved, note.variant === "A");
      assert.equal(note.text, "Shorten the hold");
      assert.equal(note.atSec, 1);
      assert.deepEqual(note.marks[0].points, [{ x: 0.2, y: 0.3 }]);
    }
    return "both timed marks exported, only A resolved";
  }],
  ["vibe_set_preference_context", async () => {
    const saved = await call("vibe_set_preference_context", { projectId: M(), ...context });
    assert.deepEqual(saved.context, context);
    assert.deepEqual((await preferences(M())).learningReview.context, context);
    assert.deepEqual(saved.rules, []);
    return "client, channel and format read back";
  }],
  ["vibe_add_note", async () => {
    const r = await call("vibe_add_note", { projectId: M(), timestampSec: 1.5, text: "Smoke note: pause feels long", category: "pacing", whatFailed: "pause", whyItHurts: "drags", invariantRule: "Keep pauses under a second" });
    state.note = r.id ?? r.note?.id;
    if (!state.note) throw new Error(`no note id in ${JSON.stringify(r).slice(0, 120)}`);
    return state.note;
  }],
  ["vibe_list_notes", async () => {
    const { notes } = await call("vibe_list_notes", { projectId: M(), unresolvedOnly: true });
    assert.deepEqual(notes.map(n => n.id), [state.note]);
    assert.equal(notes[0].timestampSec, 1.5);
    return "one open creator note";
  }],
  ["vibe_resolve_note", async () => {
    const r = await call("vibe_resolve_note", { projectId: M(), noteId: state.note ?? skip("no note") });
    assert.equal(r.note.resolvedInVersion, (await call("vibe_list_versions", { projectId: M() })).activeVersionId);
    assert.equal(r.learningReview.latest.approved, false);
    assert.equal(r.learningReview.suggestions[0].sourceNoteId, state.note);
    assert.deepEqual((await call("vibe_list_notes", { projectId: M(), unresolvedOnly: true })).notes, []);
    return `resolved in ${r.note.resolvedInVersion}`;
  }],
  ["vibe_approve_review", async () => {
    const projectId = M();
    const { activeVersionId: versionId } = await call("vibe_list_versions", { projectId });
    await assert.rejects(call("vibe_approve_review", { projectId, versionId: "source" }), /current version/i);
    const r = await call("vibe_approve_review", { projectId, versionId });
    assert.equal(r.review.approved, true);
    assert.equal(r.review.versionId, versionId);
    const saved = await preferences(projectId);
    assert.equal(saved.learningReview.latest.approved, true);
    assert.equal(saved.learningReview.suggestions[0].scope, "channel");
    assert.deepEqual(saved.rules, []);
    return `approved synthetic ${versionId}, suggestion remains unsaved`;
  }],
  ["vibe_promote_rule", async () => {
    const args = { projectId: M(), noteId: state.note, scope: "channel", rule: "Keep pauses under a second" };
    const { rules } = await call("vibe_promote_rule", args);
    assert.equal(rules.length, 1);
    const [rule] = rules;
    assert.equal(rule.rule, args.rule);
    assert.equal(rule.scope, "channel");
    assert.equal(rule.target, context.channelId);
    assert.equal(rule.clientId, context.clientId);
    assert.equal(rule.sourceNoteId, state.note);
    assert.deepEqual((await call("vibe_promote_rule", args)).rules, rules);
    const other = async patch => {
      await call("vibe_set_preference_context", { projectId: S(), ...context, ...patch });
      return (await preferences(S())).rules;
    };
    assert.deepEqual(await other({ clientId: "Studio B" }), []);
    assert.deepEqual(await other({ channelId: "Podcasts" }), []);
    assert.deepEqual(await other({}), rules);
    // A fresh reader must recover the scoped preference from disk.
    assert.deepEqual((await new server.ProjectStore(paths).get(S())).rules, rules);
    state.rule = rule;
    return "one saved channel rule recalled only for the same client and channel";
  }],
  ["vibe_manage_rule", async () => {
    const ruleId = state.rule.id;
    const manage = (action, rule) => call("vibe_manage_rule", { projectId: S(), ruleId, action, rule });
    const revised = "Keep pauses under half a second";
    await manage("edit", revised);
    assert.equal((await preferences(M())).rules[0].rule, revised);
    await manage("deactivate");
    const hidden = await preferences(M());
    assert.deepEqual(hidden.rules, []);
    assert.equal(hidden.learningReview.inactiveRules[0].id, ruleId);
    await manage("undo");
    assert.equal((await preferences(M())).rules[0].rule, revised);
    await manage("undo");
    const restored = await new server.ProjectStore(paths).get(M());
    assert.equal(restored.rules[0].rule, state.rule.rule);
    assert.equal(restored.rules[0].id, ruleId);
    assert.equal(restored.rules[0].scope, "channel");
    assert.equal(restored.notes[0].text, "Smoke note: pause feels long");
    return "edit, deactivate and two undos persisted across projects";
  }],
  ["vibe_contact_sheet", async () => {
    const r = await call("vibe_contact_sheet", { projectId: M(), count: 6, columns: 3 });
    return fileOk(r.outputPath ?? r.path);
  }],
  ["vibe_extract_frame", async () => fileOk((await call("vibe_extract_frame", { projectId: M(), atSec: 2 })).outputPath)],
  ["vibe_sound_picture", async () => {
    const r = await call("vibe_sound_picture", { projectId: M(), atSec: 3 });
    return fileOk(r.outputPath ?? r.sheetPath ?? r.path);
  }],
  ["vibe_detect_faces", async () => {
    const r = await call("vibe_detect_faces", { projectId: M(), atSec: 2 });
    assert.equal(r.facesDetected, r.faces.length);
    assert.ok(r.recommendedAnchor.x >= 0 && r.recommendedAnchor.x <= 1);
    return `${r.faces.length} face(s) in test pattern, ${r.method}`;
  }],
  ["vibe_detect_screen_activity", async () => {
    const r = await call("vibe_detect_screen_activity", { projectId: M() });
    assert.ok(r.changeCount > 0 && r.changeTimes.every(t => t >= r.startSec && t <= r.endSec));
    return `${r.changeCount} changes`;
  }],
  ["vibe_check_lip_sync", async () => {
    const r = await call("vibe_check_lip_sync", { projectId: M() });
    assert.ok(r.hasVideo && r.hasAudio && r.inSync && r.driftFrames <= 1);
    return `${r.driftFrames} frame(s) of drift`;
  }],
  ["vibe_run_qa", async () => {
    const r = await call("vibe_run_qa", { projectId: M() });
    const qa = r.qa ?? r;
    if (typeof qa.passed !== "boolean") throw new Error(`no qa.passed in ${JSON.stringify(r).slice(0, 120)}`);
    return `passed=${qa.passed}, ${qa.flashFrames?.length ?? 0} flash frame flag(s)`;
  }],
  ["vibe_analyze_loudness", async () => {
    const r = await call("vibe_analyze_loudness", { projectId: M() });
    assert.ok(Number.isFinite(r.integratedLufs ?? r.integrated_lufs));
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
    assert.ok(Math.abs((r.offsetSec ?? r.offset_sec) + 0.25) < 0.05, "expected a 250 ms delay");
    return `offset ${r.offsetSec ?? r.offset_sec}s`;
  }],
  ["vibe_detect_beats", async () => {
    const r = await call("vibe_detect_beats", { projectId: M(), audioPath: music });
    assert.ok(Math.abs(r.bpm - 120) < 3 && r.beats.length > 10);
    return `${Math.round(r.bpm)} BPM, ${r.beats?.length ?? 0} beats`;
  }],
  ["vibe_match_color", async () => {
    const r = await call("vibe_match_color", { projectId: M(), referencePath: refImage, atSec: 2 });
    return fileOk(r.lutPath);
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
    assert.equal(clips.length, 1);
    assert.ok(clips[0].durationSec > 0 && clips[0].durationSec <= 8.1);
    fileOk(clips[0].outputPath);
    return `${clips.length} clip(s)`;
  }],
  ["vibe_save_style_pack", async () => {
    const r = await call("vibe_save_style_pack", { style: STYLE });
    return fileOk(path.join(r.folderPath, "SKILL.md"));
  }],
  ["vibe_curate_template", async () => {
    const r = await call("vibe_curate_template", { templateId: state.template ?? skip("no templates"), curation: "keep", note: "smoke" });
    assert.equal(r.template.curation, "keep");
    return r.template.name;
  }],
  ["vibe_plan_beats", async () => {
    const projectId = spokenProject();
    if (projectId === S()) await call("vibe_lock_cut_and_master", { projectId, micProfile: "off", colorGrade: "off" });
    await call("vibe_plan_beats", { projectId, styleId: STYLE.id });
    const p = await call("vibe_get_project", { projectId, include: ["beats"] });
    state.beats = p.beats;
    assert.ok(p.beats.some(b => b.templateSlug && b.startSec < b.endSec));
    return `${p.beats.length} beats, ${p.beats.filter((x) => x.templateSlug).length} graphic`;
  }],
  ["vibe_render_motion", async () => {
    if (!state.beats?.some((x) => x.templateSlug)) skip("no graphic beats were planned");
    const projectId = spokenProject();
    const rendered = await call("vibe_render_motion", { projectId, engine: "canvas" });
    const v = await call("vibe_list_versions", { projectId });
    assert.equal(v.activeVersionId, rendered.finished.result.versionId);
    assert.equal(v.versions.at(-1).stage, "motion_draft");
    return `active ${v.activeVersionId} (${v.versions.at(-1).stage})`;
  }],
  ["vibe_render_html_graphic", async () => {
    await assert.rejects(call("vibe_render_html_graphic", { projectId: M(), htmlPath: "" }), /htmlPath/);
    skip("empty path rejected, browser rendering disabled");
  }],
  ["vibe_render_blender_scene", async () => {
    needs("blender");
    return fileOk(latestJobPath(await call("vibe_render_blender_scene", { projectId: M(), scriptPath: blenderScript, startFrame: 1, endFrame: 6, fps: 24, alpha: false })));
  }],
  ["vibe_export_deliverable", async () => {
    const timed = ["srt", "vtt", "prores_alpha_plates"];
    const formats = ["mp4", "fcpxml", "otio", "edl", "wav_stem", ...timed];
    const failed = [];
    for (const format of formats) {
      try {
        const projectId = timed.includes(format) ? spokenProject() : M();
        const { finished } = await call("vibe_export_deliverable", { projectId, format });
        assert.equal(finished.result.format, format);
        const out = finished.result.outputPath;
        if (format === "prores_alpha_plates") {
          for (const beat of state.beats.filter(b => b.templateSlug && b.shotType !== "a_roll")) fileOk(path.join(out, beat.id + ".mov"));
        } else {
          fileOk(out);
          if (format === "srt" || format === "vtt") assert.match(readFileSync(out, "utf8"), /-->/);
        }
      } catch (e) {
        failed.push(`${format}: ${e.message.slice(0, 160)}`);
      }
    }
    if (failed.length) throw new Error(failed.join("; "));
    return `${formats.length} formats${state.words?.length ? "" : ", timed exports from Field Notes"}`;
  }],
  ["vibe_scaffold_starter", async () => {
    state.starterDir = path.join(tmp, "starter");
    const r = await call("vibe_scaffold_starter", { template: "blender", outDir: state.starterDir });
    assert.ok(r.files.length >= 3);
    fileOk(path.join(state.starterDir, "scene.py"));
    fileOk(path.join(state.starterDir, "vibe-starter.json"));
    return `${r.files.length} files`;
  }],
  ["vibe_render_starter", async () => {
    needs("blender");
    // Bound the supplied starter to six small frames, rendered headlessly.
    const dir = state.starterDir;
    const manifest = path.join(dir, "vibe-starter.json");
    const plan = JSON.parse(readFileSync(manifest, "utf8"));
    assert.equal(plan.template, "blender");
    writeFileSync(manifest, JSON.stringify({ ...plan, width: 320, height: 180, durationSec: 0.25, fps: 24 }));
    writeFileSync(path.join(dir, "scene.py"), "\nscene.render.engine = 'BLENDER_WORKBENCH'\nscene.render.resolution_x, scene.render.resolution_y = 320, 180\n", { flag: "a" });
    const { finished } = await call("vibe_render_starter", { dir, projectId: M() });
    const plate = finished.result;
    assert.ok(plate.ok && plate.alpha);
    assert.deepEqual([plate.width, plate.height, plate.durationSec], [320, 180, 0.25]);
    fileOk(plate.outputPath);
    return fileOk(plate.importedPath);
  }],
  ["vibe_connect_agent", async () => {
    const r = await call("vibe_connect_agent", { target: "cursor" });
    if (!r.ok) throw new Error(r.message);
    const config = path.join(process.env.VIBE_EDIT_USER_HOME, ".cursor", "mcp.json");
    assert.ok(JSON.parse(readFileSync(config, "utf8")).mcpServers["vibe-edit"]);
    return fileOk(config);
  }],
  ["vibe_install_skills", async () => {
    const r = await call("vibe_install_skills", { target: "agents" });
    if (!r.ok) throw new Error(r.message);
    const folder = path.join(process.env.VIBE_EDIT_USER_HOME, ".agents", "skills");
    assert.deepEqual(r.paths, [folder]);
    assert.ok(r.installedCount > 0);
    for (const name of r.results[0].installed) fileOk(path.join(folder, name, "SKILL.md"));
    return `${r.installedCount} skills into the sandbox`;
  }],
  ["vibe_setup_install", async () => {
    const r = await call("vibe_setup_install", { toolId: "setup", client: "cli", basic: true, confirm: false });
    assert.equal(r.dryRun, true);
    assert.equal(r.job, undefined);
    assert.equal(r.plan.mode, "basic");
    assert.equal(r.plan.installs.dryRun, true);
    assert.equal(r.plan.client, "cli");
    assert.deepEqual(r.plan.clients, []);
    assert.deepEqual(r.plan.skills.dirs, []);
    return "basic CLI dry run, no install or connection";
  }],
  ["vibe_diagnostics", async () => {
    const r = await call("vibe_diagnostics");
    return `${fileOk(r.path)} (${r.files.length} files, ${r.summary.failedJobs} failed jobs)`;
  }],
  ["vibe_mix_list", async () => {
    const { mixes } = await call("vibe_mix_list", { projectId: M() });
    assert.deepEqual(mixes.map(m => m.id), ["main"]);
    return "main mix";
  }],
  ["vibe_plan_get", async () => {
    const r = await call("vibe_plan_get", { projectId: M() });
    assert.equal(r.mixId, "main");
    assert.deepEqual(r.mix.plan.edits, []);
    return "empty edit plan";
  }],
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
    assert.equal(r.edit.label, "Push in slowly");
    assert.equal(r.edit.params.rampSec, 0.6);
    assert.equal(r.edit.params.scale, 1.15);
    return r.edit.label;
  }],
  ["vibe_plan_validate", async () => {
    const r = await call("vibe_plan_validate", { projectId: M() });
    assert.equal(r.checked, 2);
    assert.deepEqual(r.problems, []);
    return "both edits validated";
  }],
  ["vibe_edit_review", async () => {
    const r = await call("vibe_edit_review", { projectId: M(), editIds: state.edits ?? skip("no edits"), decision: "keep" });
    assert.equal(r.changed.length, 2);
    return `${r.changed.length} kept`;
  }],
  ["vibe_plan_undo", async () => {
    await call("vibe_plan_undo", { projectId: M() });
    const { edits } = await call("vibe_edits_list", { projectId: M(), filter: "proposed" });
    assert.deepEqual(new Set(edits.map(e => e.id)), new Set(state.edits));
    return "both edits returned to proposed";
  }],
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
  ["vibe_render_plan", async () => {
    const r = await call("vibe_render_plan", { projectId: M(), mode: "preview", previewHeight: 360 });
    assert.deepEqual(new Set(r.finished.result.rendered), new Set(state.edits));
    return fileOk(latestJobPath(r));
  }],
  ["vibe_mix_create", async () => {
    const r = await call("vibe_mix_create", { projectId: M(), name: "Vertical", aspect: "9:16", platform: "shorts" });
    state.mix = r.mix?.id;
    assert.ok(state.mix && r.mix.width < r.mix.height && r.mix.aspect === "9:16");
    return `${state.mix} ${r.mix?.width}x${r.mix?.height}`;
  }],
  ["vibe_mix_update", async () => {
    const { mix } = await call("vibe_mix_update", { projectId: M(), mixId: state.mix, name: "Vertical cut" });
    assert.equal(mix.name, "Vertical cut");
    return mix.name;
  }],
  ["vibe_mix_delete", async () => {
    const { deleted } = await call("vibe_mix_delete", { projectId: M(), mixId: state.mix });
    assert.equal(deleted, state.mix);
    const { mixes } = await call("vibe_mix_list", { projectId: M() });
    assert.deepEqual(mixes.map(m => m.id), ["main"]);
    return deleted;
  }],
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
    assert.equal(r.asset.kind, "lut");
    assert.ok(readFileSync(lutFile).equals(readFileSync(r.cubePath)));
    return fileOk(r.cubePath);
  }],
  ["vibe_captions_import", async () => {
    const r = await call("vibe_captions_import", { projectId: M(), path: srt });
    const cues = r.track?.cueCount ?? r.track?.cues?.length ?? r.cueCount;
    assert.equal(cues, 2);
    return "2 imported cues";
  }],
  ["vibe_export_captions", async () => {
    const r = await call("vibe_export_captions", { projectId: M(), format: "vtt" });
    assert.match(readFileSync(r.outputPath ?? r.path, "utf8"), /^WEBVTT[\s\S]*-->/);
    return fileOk(r.outputPath ?? r.path);
  }],
  ["vibe_export_premiere_xml", async () => {
    const r = await call("vibe_export_premiere_xml", { projectId: M(), sequenceName: "Smoke" });
    const out = r.outputPath ?? r.path ?? latestJobPath(r);
    assert.ok(readFileSync(out, "utf8").includes("<name>Smoke</name>"));
    return fileOk(out);
  }],
  ["vibe_export_chapters", async () => {
    const r = await call("vibe_export_chapters", { projectId: M(), minSec: 5, minCount: 1 });
    assert.ok(r.chapters.length > 0);
    fileOk(r.chaptersPath);
    fileOk(r.descriptionPath);
    return `${(r.chapters ?? []).length} chapter(s)`;
  }],
  ["vibe_export_estimate", async () => {
    const r = await call("vibe_export_estimate", { projectId: M() });
    assert.ok(r.durationSec > 0 && r.presets.length > 1 && r.presets.every(p => p.bytes > 0));
    return `${r.presets.length} size estimates`;
  }],
  ["vibe_narration_voices", async () => {
    const r = await call("vibe_narration_voices", { includeCloud: false });
    assert.ok(Array.isArray(r.voices) && !r.voices.some(v => v.engine === "elevenlabs"));
    state.narrator = r.defaultEngine;
    return `${r.voices.length} local voice(s)`;
  }],
  ["vibe_narration_generate", async () => {
    if (!state.narrator) skip("no local voice engine installed");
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
    assert.ok(readFileSync(cam2).equals(readFileSync(out)));
    return fileOk(out);
  }],
  ["vibe_web_capture", async () => {
    await assert.rejects(call("vibe_web_capture", { projectId: M(), url: "data:text/plain,smoke" }), /http, https or file/);
    skip("unsupported scheme rejected, browser capture disabled");
  }],
  ["vibe_find_images", async () => {
    if (!opt("network")) {
      await assert.rejects(call("vibe_find_images", { query: "   " }), /query/);
      skip("empty query rejected, live search needs --network");
    }
    const r = await call("vibe_find_images", { query: "harbor at night", limit: 3 });
    state.image = (r.results ?? r.images ?? [])[0]?.title;
    assert.ok(state.image, "no Commons image to download");
    return `${(r.results ?? r.images ?? []).length} image(s)`;
  }],
  ["vibe_asset_download", async () => {
    if (!opt("network") || !state.image) {
      await assert.rejects(call("vibe_asset_download", { projectId: M(), title: "   " }), /title/);
      skip("empty title rejected, download needs --network and a search result");
    }
    const r = await call("vibe_asset_download", { projectId: M(), title: state.image, maxWidth: 1280 });
    return `${fileOk(latestJobPath(r) || r.asset?.path)}, ${r.asset?.license ?? "license unknown"}`;
  }],
  ["vibe_brand_icon", async () => {
    if (!opt("network")) {
      await assert.rejects(call("vibe_brand_icon", { projectId: M(), name: "   " }), /product name/);
      skip("missing name and site rejected, download needs --network");
    }
    const r = await call("vibe_brand_icon", { projectId: M(), name: "nodedotjs" });
    return fileOk(r.asset?.path ?? latestJobPath(r));
  }],
  ["vibe_fetch_video_clip", async () => {
    const args = { projectId: M(), url: cam2Url, startSec: 1, endSec: 3 };
    await assert.rejects(call("vibe_fetch_video_clip", { ...args, endSec: 1 }), /after startSec/);
    needs("yt-dlp");
    const { asset } = (await call("vibe_fetch_video_clip", args)).finished.result;
    assert.equal(asset.source, "clip");
    assert.equal(asset.needsReview, true);
    assert.deepEqual([asset.meta.startSec, asset.meta.endSec], [1, 3]);
    assert.ok(Math.abs(asset.durationSec - 2) < 0.2, "expected a two-second clip");
    return fileOk(asset.path);
  }],
  ["vibe_asset_remove", async () => {
    const r = await call("vibe_asset_remove", { projectId: M(), assetId: state.asset ?? skip("no asset") });
    assert.equal(r.removed.id, state.asset);
    assert.equal(r.fileDeleted, false);
    fileOk(r.removed.path);
    assert.ok(!(await call("vibe_assets_list", { projectId: M() })).assets.some(a => a.id === state.asset));
    return "removed from project, file preserved";
  }],
  ["vibe_make", async () => {
    // A different level should start a new project for the same recording.
    const r = await call("vibe_make", { sourceVideoPath: clip, level: "tight", out: path.join(media, "made.mp4") });
    const res = r.finished.result;
    assert.notEqual(r.projectId, M());
    assert.equal(res.reused, false);
    assert.deepEqual(res.stages.map(s => s.id), ["project", "cut", "master", "export"]);
    assert.ok(res.stages.every(s => s.status === "done"));
    assert.equal(res.outputPath, path.join(media, "made.mp4"));
    assert.ok(res.durationSec > 0 && res.durationSec < 20 && res.removedSec > 0);
    const info = await server.probeMedia(res.outputPath);
    assert.ok(info.hasVideo && info.hasAudio && Math.abs(info.durationSec - res.durationSec) < 0.2);
    assert.equal(res.qa.checked, true);
    assert.equal(res.qa.passed, true, JSON.stringify(res.qa.failed));
    assert.equal(res.learningReview.approved, false);
    assert.equal(res.speech.timedWords > 0, state.words.length > 0);
    const fresh = await preferences(r.projectId);
    assert.equal(fresh.project.activeVersionId, res.version);
    assert.deepEqual(fresh.rules, []);
    return `${fileOk(res.outputPath)}, ${res.durationSec.toFixed(1)}s, QA ${res.qa.passed ? "passed" : "failed"}`;
  }],
  ["vibe_delete_project", async () => {
    const preview = await call("vibe_delete_project", { projectId: S() });
    if (!preview.dryRun || preview.id !== S()) throw new Error("Missing deletion preview");
    const r = await call("vibe_delete_project", { projectId: S(), confirm: true });
    if (!r.ok) throw new Error("delete failed");
    const ids = (await call("vibe_list_projects")).projects.map(p => p.id);
    assert.ok(!ids.includes(S()) && ids.includes(M()));
    return `deleted ${S()}`;
  }],
];

// ------------------------------------------------------------------ run
const names = mcp.TOOLS.map((t) => t.name);
const caseNames = new Set(CASES.map(([n]) => n));
assert.equal(new Set(names).size, names.length, "duplicate tool registration");
assert.equal(caseNames.size, CASES.length, "duplicate smoke case");
if (only) {
  // Later operations require the state produced by earlier cases in each workflow.
  for (const steps of [
    [...caseNames].filter(name => name.startsWith("vibe_package_")),
    ["vibe_import_feedback", "vibe_export_notes"],
    ["vibe_set_preference_context", "vibe_add_note", "vibe_list_notes", "vibe_resolve_note", "vibe_approve_review", "vibe_promote_rule", "vibe_manage_rule"],
    ["vibe_lock_cut_and_master", "vibe_save_style_pack", "vibe_plan_beats", "vibe_render_motion", "vibe_export_deliverable"],
    ["vibe_scaffold_starter", "vibe_render_starter"],
    ["vibe_edit_add", "vibe_edits_list", "vibe_edit_update", "vibe_plan_validate", "vibe_edit_review", "vibe_plan_undo", "vibe_plan_redo", "vibe_preview_edit", "vibe_render_plan"],
    ["vibe_mix_create", "vibe_mix_update", "vibe_mix_delete"],
    ["vibe_asset_add", "vibe_assets_list", "vibe_asset_remove"],
    ["vibe_captions_import", "vibe_export_captions", "vibe_export_chapters"],
    ["vibe_narration_voices", "vibe_narration_generate"],
    ["vibe_find_images", "vibe_asset_download"],
  ]) {
    const through = steps.findLastIndex(name => only.has(name));
    for (const name of steps.slice(0, through + 1)) only.add(name);
  }
}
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
