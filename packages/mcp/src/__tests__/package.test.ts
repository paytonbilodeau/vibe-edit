import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import { mediaTool } from "@vibe-edit/server/live";
import type { VibeApi } from "../client.js";
import { TOOLS } from "../tools.js";
import { PACKAGE_TOOLS } from "../tools-package.js";

const home = mkdtempSync(path.join(os.tmpdir(), "vibe-packaging-"));
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
const paths = resolvePaths({ home, userHome: home });

function session() {
  const ctx = createContext(paths, 0);
  const app = createApp(ctx);
  const api: VibeApi = {
    async request<T>(method: string, url: string, body?: unknown) {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(res.status + ": " + await res.text());
      return await res.json() as T;
    },
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = TOOLS.find(t => t.name === name)!;
    const router = TOOLS.find(t => t.name === (tool.annotations.readOnlyHint ? "vibe_read" : "vibe_call"))!;
    return await router.handler(api, { name, arguments: args }) as Record<string, any>;
  };
  return { ctx, call };
}

function generate(name: string, filter: string) {
  const file = path.join(home, name);
  execFileSync(mediaTool("ffmpeg"), ["-v", "error", "-f", "lavfi", "-i", filter,
    ...(name.endsWith(".mp4") ? ["-c:v", "mpeg4"] : ["-frames:v", "1", "-threads", "1"]), file]);
  return file;
}

test("the skill and MCP agree on the public packaging tools and read-only calls", async () => {
  const { call } = session();
  const skill = (await call("vibe_get_skill", { name: "vibe-edit-package" })).skill.content;
  const names = [...new Set<string>(skill.match(/\bvibe_package_\w+/g))].sort();
  assert.deepEqual(names, PACKAGE_TOOLS.map(t => t.name).sort());
  assert.deepEqual(PACKAGE_TOOLS.filter(t => t.annotations.readOnlyHint).map(t => t.name).sort(),
    ["vibe_package_compare", "vibe_package_get", "vibe_package_list"]);
  assert.ok(PACKAGE_TOOLS.every(t => !t.annotations.openWorldHint));
});

test("a pre-film brief survives a restart, rejects stale edits and links to one real project", async () => {
  const { call, ctx } = session();
  const { briefId, revision } = await call("vibe_package_create", {
    topic: "Repair a bicycle light", audience: "Commuters", titles: ["Is the battery dead?"],
    concepts: ["A light at the bench"], hook: "First, look at the contacts.",
  });
  assert.equal(revision, 1);
  const other = session();
  assert.ok((await other.call("vibe_package_list")).briefs.some((b: { briefId: string }) => b.briefId === briefId));
  const report = await other.call("vibe_package_compare", { briefId });
  assert.deepEqual(report.pairs, []);
  assert.match(report.titles[0].findings.join(" "), /yes or no/);
  await assert.rejects(call("vibe_package_update", { briefId, revision, projectId: "missing" }), /404/);
  const concurrent = await Promise.allSettled([call, other.call].map(run =>
    run("vibe_package_update", { briefId, revision, script: "Show the battery contacts." })));
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  assert.match(String(concurrent.find(r => r.status === "rejected")?.reason), /409.*changed/);
  const clip = generate("bike.mp4", "testsrc2=s=360x640:r=5:d=1");
  const project = await ctx.store.create({ name: "Light", sourceVideoPath: clip });
  const projectId = project.id;
  await ctx.store.update(projectId, p => {
    p.notes.push({
      id: "cut-note", text: "Cut earlier", versionId: "source", tab: "review", timestampSec: 0,
      category: "cut", marks: [], createdAt: p.createdAt,
    });
  });
  const projectFile = path.join(ctx.store.dir(projectId), "project.json");
  const original = readFileSync(projectFile);
  const updated = await call("vibe_package_update", { briefId, revision: 2, projectId,
    formats: ["shorts", "reels", "tiktok"], titles: ["Fix a flickering bicycle light"] });
  assert.equal(updated.script, "Show the battery contacts.");
  assert.equal(updated.audience, "Commuters");
  assert.deepEqual(await session().call("vibe_package_get", { projectId }), updated);
  await assert.rejects(call("vibe_package_create", { topic: "Another", projectId }), /409.*already/);
  await assert.rejects(call("vibe_package_get", { briefId, projectId }), /exactly one/);
  const frame = await call("vibe_extract_frame", { projectId, atSec: 0.2, versionId: "source", includeImage: false });
  let rev = updated.revision;
  for (const format of ["shorts", "reels", "tiktok"]) {
    const image = await call("vibe_package_image", { briefId, revision: rev, format, source: "frame",
      filePath: frame.outputPath, thumbnailText: "" });
    assert.equal(image.metrics.height, 640);
    const report = await call("vibe_package_compare", { projectId, format });
    assert.equal(report.images.length, 1);
    assert.equal(report.images[0].variantId, image.variantId);
    assert.match(report.guidance, /9:16/);
    assert.doesNotMatch(report.images[0].fixes.join(" "), /timestamp|Reframe/);
    rev = (await call("vibe_package_annotate", { briefId, revision: image.revision,
      variantId: image.variantId, text: "Clear the controls" })).revision;
  }
  assert.deepEqual(readFileSync(projectFile), original);
});

test("compare real files, keep distinct image histories and never move marks between variants", async () => {
  const { call } = session();
  const flat = generate("flat.png", "color=gray:s=1280x720");
  const subject = generate("subject.png", "color=black:s=1280x720,drawbox=x=320:y=100:w=500:h=400:color=white:t=fill");
  const original = readFileSync(flat);
  const { briefId } = await call("vibe_package_create", { topic: "Camera test", proof: "3 days of tests",
    titles: ["I tested a camera for 3 days", "I tested a camera for 3 hours"], hook: "Hey guys!" });
  const input = { briefId, format: "youtube" };
  const a = await call("vibe_package_image", { ...input, filePath: flat, revision: 1, thumbnailText: "" });
  const b = await call("vibe_package_image", { ...input, filePath: subject, revision: 2, thumbnailText: "CAMERA" });
  assert.notEqual(a.filePath, flat);
  assert.deepEqual(readFileSync(a.filePath), original);
  assert.equal(a.metrics.contrastRange, 0);
  assert.equal(b.metrics.contrastRange, 100);
  const report = await call("vibe_package_compare", input);
  assert.equal(report.pairs.length, 4);
  assert.equal(report.pairs[0].variantId, b.variantId);
  assert.match(report.pairs[0].fixes.join(" "), /repeats/);
  assert.match(report.checks.join(" "), /greeting/);
  assert.ok(report.pairs.slice(2).every((p: { totalScore: number | null }) => p.totalScore === null));
  assert.deepEqual(report.titles[1].unconfirmed, ["3 hours"]);
  const note = { briefId, text: "Move the light", point: { x: 0.2, y: 0.9 } };
  await call("vibe_package_annotate", { ...note, variantId: a.variantId, revision: 3 });
  const marked = await call("vibe_package_annotate", { ...note, variantId: b.variantId, revision: 4 });
  const [first, second] = marked.variants;
  const revision = await call("vibe_package_image", { ...input, filePath: subject, source: "generated",
    variantId: a.variantId, summary: "Move light", revision: 5, thumbnailText: "50%" });
  assert.equal(revision.version, 2);
  assert.equal(revision.digest, b.digest);
  assert.notEqual(revision.variantId, b.variantId);
  assert.match((await call("vibe_package_compare", input)).checks.join(" "), /identical image bytes/);
  const revised = await session().call("vibe_package_get", { briefId });
  assert.deepEqual(revised.variants[1], second);
  assert.deepEqual(revised.variants[0].annotations, first.annotations);
  assert.equal(first.annotations[0].digest, a.digest);
  assert.deepEqual(revised.variants[0].versions[0], first.versions[0]);
  const single = await call("vibe_package_compare", { ...input, variantIds: [a.variantId], titles: ["Try this"] });
  assert.deepEqual(single.images[0].unconfirmed, ["50%"]);
  assert.equal(single.pairs[0].totalScore, null);
  const ids = [first.annotations[0].annotationId];
  const resolve = { briefId, revision: 6, variantId: a.variantId };
  await assert.rejects(call("vibe_package_resolve", { ...resolve, annotationIds: [...ids, second.annotations[0].annotationId] }), /only open/);
  const saved = await call("vibe_package_resolve", { ...resolve, annotationIds: ids });
  assert.equal(saved.variants[0].annotations[0].resolvedInVersion, 2);
  assert.deepEqual(saved.variants[1], second);
  assert.deepEqual(readFileSync(flat), original);
  assert.deepEqual(readFileSync(a.filePath), original);
  writeFileSync(revision.filePath, original);
  await assert.rejects(call("vibe_package_compare", input), /409.*missing or changed/);
});

test("reject malformed requests and fake images without saving a version", async () => {
  const { call } = session();
  const brief = await call("vibe_package_create", { topic: "How a wheel turns" });
  const fake = path.join(home, "broken.png");
  writeFileSync(fake, "a text file");
  for (const filePath of [fake, "relative.png", "https://example.invalid/test.png"]) {
    await assert.rejects(call("vibe_package_image", { briefId: brief.briefId, revision: 1, format: "youtube", filePath }), /PNG/);
  }
  writeFileSync(fake, Buffer.from("89504e470d0a1a0a", "hex"));
  await assert.rejects(call("vibe_package_image", { briefId: brief.briefId, revision: 1, format: "youtube", filePath: fake }));
  await assert.rejects(call("vibe_package_get", { briefId: "../outside" }));
  await assert.rejects(call("vibe_package_create", { topic: "x", extra: true }));
  assert.deepEqual(await call("vibe_package_get", { briefId: brief.briefId }), brief);
});
