import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApp, createContext } from "../app.js";
import { learningReview, recordEditReview } from "../learning.js";
import { resolvePaths } from "../paths.js";

async function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-preferences-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home, userHome: home });
  const ctx = createContext(paths);
  const app = createApp(ctx);
  const filePath = path.join(paths.repoRoot, "assets/field-notes.mp4");
  const create = () => ctx.store.create({ name: "Sample", sourceVideoPath: filePath });
  const { id } = await create();
  const note = (text: string) => ctx.store.addNote(id, {
    versionId: "source", marks: [], tab: "review", text, category: "cut", timestampSec: 1,
  });
  return { paths, home, app, id, create, note, filePath, store: ctx.store };
}

test("legacy Markdown and local duplicates have a single stable rule, preserving original files and unrelated prose", async t => {
  const { paths, store, home, id, create } = await fixture(t);
  const md = path.join(home, "rules.md");
  const text = "# Custom\n\n- Unrelated bullet\n- 2026-01-01: Leave time for a breath (from n-abcdef12)\n";
  writeFileSync(md, text);
  await store.update(id, p => {
    p.rules.push({ id: "old", date: "2026-01-01", rule: "Leave time for a breath", sourceNoteId: "n-abcdef12" },
      { id: "project", date: "2026-01-02", rule: "Save this insert" });
  });
  const a = (await store.get(id))!;
  assert.equal(a.rules.length, 2);
  const b = await create();
  assert.equal(b.rules.length, 1);
  const ruleId = b.rules[0].id;
  assert.equal(a.rules[1].id, ruleId);
  assert.equal(b.rules[0].sourceNoteId, "n-abcdef12");
  assert.equal(readFileSync(md, "utf8"), text);
  assert.equal(existsSync(path.join(home, "preferences.json")), false);
  const change = (action: "undo" | "deactivate") =>
    store.withProjectLock(id, p => store.preferences.manage(p, ruleId, { action }));
  await change("deactivate");
  assert.deepEqual((await createContext(paths).store.get(b.id))!.rules, []);
  assert.deepEqual((await store.get(id))!.rules.map(r => r.rule), ["Save this insert"]);
  await change("undo");
  assert.equal((await store.get(id))!.rules.length, 2);
  await store.promoteRule(id, "Another decision");
  assert.ok(readFileSync(md, "utf8").startsWith(text));
  assert.equal((await store.get(b.id))!.rules.length, 2);
});

test("an old Studio promotion keeps its exact source, serializes parallel library updates and refuses damaged data", async t => {
  const { home, paths, app, store, id, note, create } = await fixture(t);
  const n = await note("Tight join");
  const res = await app.request(`/api/projects/${id}/notes/${n.id}`, {
    method: "PATCH", body: JSON.stringify({ promotedToRule: true, text: "Tight join\nWhy it hurts viewers: clipped\nPermanent rule: Preserve final sounds" }),
  });
  assert.equal(res.status, 200);
  assert.equal((await store.get(id))!.notes[0].text, "Tight join");
  assert.equal((await store.get(id))!.rules[0].rule, "Preserve final sounds");
  const b = await create();
  await Promise.all([store.promoteRule(id, "Leave space at titles"), createContext(paths).store.promoteRule(b.id, "Keep the end card")]);
  assert.equal((await store.get(id))!.rules.length, 3);
  assert.equal((await store.get(b.id))!.rules.length, 3);
  const file = path.join(home, "preferences.json");
  writeFileSync(file, "{");
  await assert.rejects(store.promoteRule(id, "No overwrite"), /preferences.json/);
  assert.equal(readFileSync(file, "utf8"), "{");
  const readable = (await store.get(id))!;
  assert.equal(readable.notes.length, 1);
  assert.match(readable.preferenceWarning!, /unavailable/);
  assert.deepEqual(readable.rules, []);
});

test("finishing a cut records once, excludes ambiguous notes, and cannot grant approval or block export", async t => {
  const { store, id, note, filePath, create, app } = await fixture(t);
  const n = await note("Always show the full action");
  const deleted = await note("Always keep the closing frame");
  await store.update(id, p => {
    p.notes.push({ id: "legacy", versionId: "source", text: "Always follow this older comment",
      marks: [], category: "other", tab: "review", timestampSec: 1, createdAt: p.createdAt });
  });
  await store.addVersion(id, { filePath, stage: "first_cut", title: "Cut", resolvesNoteIds: [n.id, deleted.id, "legacy"] });
  const file = path.join(store.dir(id), "learning.json");
  assert.equal((await recordEditReview(store, id, "v0")).status, "skipped");
  assert.equal(existsSync(file), false);
  assert.equal((await recordEditReview(store, id, "v1")).status, "recorded");
  const original = readFileSync(file, "utf8");
  assert.equal((await recordEditReview(store, id, "v1")).status, "unchanged");
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal((await app.request(`/api/projects/${id}/notes/${deleted.id}`, { method: "DELETE" })).status, 200);
  const r = await learningReview(store, (await store.get(id))!);
  assert.equal(r.latest?.finished, true);
  assert.equal(r.latest?.approved, false);
  assert.deepEqual(r.suggestions.map(s => s.rule), [n.text]);
  const next = await create();
  assert.deepEqual(next.rules, []);
  assert.equal((await learningReview(store, next)).suggestions.length, 1);
  await store.promoteRule(id, "Hold each action", n.id, "project");
  assert.deepEqual((await learningReview(store, next)).suggestions, []);
  assert.deepEqual((await store.get(next.id))!.rules, []);
  await assert.rejects(store.promoteRule(id, "Read a legacy comment", "legacy"), /local creator/);
  writeFileSync(file, "truncated");
  assert.equal((await recordEditReview(store, id, "v1")).status, "failed");
  assert.equal(readFileSync(file, "utf8"), "truncated");
  assert.match((await learningReview(store, (await store.get(id))!)).warning!, /learning.json/);
});

test("creator channel labels survive ordinary capitalization without crossing client or ID boundaries", async t => {
  const { store, home, id, create } = await fixture(t);
  const set = (projectId: string, channelId: string, clientId = "Studio") =>
    store.update(projectId, p => { Object.assign(p, { preferenceContext: { clientId, channelId } }); });
  await set(id, "field notes");
  await store.promoteRule(id, "Hold opening title", undefined, "channel");
  const next = (await create()).id;
  await set(next, "Field   Notes");
  assert.deepEqual((await store.get(next))!.rules.map(x => x.rule), ["Hold opening title"]);
  await store.promoteRule(next, "Hold opening title", undefined, "channel");
  await store.promoteRule(next, "Let the demonstration finish", undefined, "channel");
  const file = path.join(home, "preferences.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.rules.map((r: { target: string }) => r.target), ["field notes", "field notes"]);
  await set(next, "field notes", "studio");
  assert.deepEqual((await store.get(next))!.rules, []);
  await set(next, "another project");
  assert.deepEqual((await store.get(next))!.rules, []);
  // Two old channels differing only in case must never be combined.
  saved.rules[1].target = "Field Notes";
  writeFileSync(file, JSON.stringify(saved));
  await set(next, "FIELD NOTES");
  assert.deepEqual((await store.get(next))!.rules, []);
  await set(next, "Field Notes");
  assert.deepEqual((await store.get(next))!.rules.map(x => x.rule), ["Let the demonstration finish"]);
  await set(next, "UCabcdefghijklmnopqrstuv");
  await store.promoteRule(next, "Unlisted show", undefined, "channel");
  await set(next, "UCAbcdefghijklmnopqrstuv");
  assert.deepEqual((await store.get(next))!.rules, []);
});
