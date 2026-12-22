import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import { createMcpServer } from "../index.js";

async function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-learning-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = resolvePaths({ home, userHome: home });
  const filePath = path.join(paths.repoRoot, "assets/field-notes.mp4");
  let ctx = createContext(paths);
  let client: Client;
  async function connect() {
    await client?.close();
    ctx = createContext(paths);
    const app = createApp(ctx);
    const server = createMcpServer({
      async request<T>(method: string, url: string, body?: unknown) {
        const res = await app.request(url, { method, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(await res.text());
        return await res.json() as T;
      },
    }, "lean");
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "learning-test", version: "1.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
  }
  await connect();
  t.after(() => client.close());
  async function call(name: string, args: Record<string, unknown>) {
    const direct = name === "vibe_get_project" || name === "vibe_create_project" || name === "vibe_import_feedback";
    const result = await client.callTool(direct ? { name, arguments: args } :
      { name: "vibe_call", arguments: { name, arguments: args } });
    const text = (result.content as Array<{ text: string }>)[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  const create = async (name: string): Promise<string> =>
    (await call("vibe_create_project", { name, sourceVideoPath: filePath })).project.id;
  const note = async (projectId: string, text: string, extra = {}): Promise<string> =>
    (await call("vibe_add_note", { projectId, timestampSec: 1, text, category: "caption", ...extra })).note.id;
  const get = (projectId: string) => call("vibe_get_project", { projectId, include: ["rules", "notes"] });
  const set = (projectId: string, patch: object) => call("vibe_set_preference_context", { projectId, ...patch });
  return { home, call, create, get, note, set, connect, get store() { return ctx.store; }, filePath };
}

test("rewording preserves the note, recalls once across old and new projects, and survives restart and undo", async t => {
  const f = await fixture(t);
  const projectId = await f.create("Source");
  const old = await f.create("Existing");
  const noteId = await f.note(projectId, "This line is too fast.", { invariantRule: "Lower priority wording" });
  const rule = "Hold captions through the final word.";
  const promote = (text: string) => f.call("vibe_promote_rule", { projectId, noteId, rule: text });
  const { rules } = await promote(rule);
  assert.equal(rules[0].rule, rule);
  assert.equal(rules[0].sourceNoteId, noteId);
  assert.equal((await promote(" hold   CAPTIONS through the final word. ")).rules.length, 1);
  assert.equal((await f.get(projectId)).notes[0].text, "This line is too fast.");
  assert.match(readFileSync(path.join(f.home, "rules.md"), "utf8"), /Hold captions through the final word\. \(from n-/);
  const future = await f.create("Later");
  for (const id of [old, future]) assert.deepEqual((await f.get(id)).rules, rules);
  await f.note(old, "A different note.");
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.store.dir(old), "project.json"), "utf8")).rules, []);
  await f.connect();
  const manage = (action: string, text?: string) => f.call("vibe_manage_rule", { projectId: old, ruleId: rules[0].id, action, rule: text });
  await manage("edit", "Use shorter captions.");
  assert.equal((await f.get(projectId)).rules[0].rule, "Use shorter captions.");
  await manage("deactivate");
  await f.connect();
  assert.deepEqual((await f.get(future)).rules, []);
  assert.equal((await f.get(old)).learningReview.inactiveRules[0].id, rules[0].id);
  await manage("undo");
  assert.equal((await f.get(future)).rules[0].rule, "Use shorter captions.");
  await manage("undo");
  assert.equal((await f.get(future)).rules[0].rule, rule);
});

test("one explicit client assignment keeps the original local note and cannot transfer it to another client", async t => {
  const f = await fixture(t);
  const projectId = await f.create("Assignment");
  const noteId = await f.note(projectId, "Keep the last word visible.");
  const promote = () => f.call("vibe_promote_rule", { projectId, noteId, scope: "client" });
  await assert.rejects(promote(), /Set the project's client/);
  await f.set(projectId, { clientId: "one" });
  await assert.rejects(promote(), /assignNoteId/);
  for (let i = 0; i < 2; i++) await f.set(projectId, { clientId: "one", assignNoteId: noteId });
  assert.equal((await promote()).rules.length, 1);
  await f.connect();
  const read = await f.get(projectId);
  assert.equal(read.notes.length, 1);
  assert.equal(read.notes[0].text, "Keep the last word visible.");
  await f.set(projectId, { clientId: "two" });
  await assert.rejects(f.set(projectId, { clientId: "two", assignNoteId: noteId }), /unassigned/);
  await assert.rejects(promote(), /different client/);
  assert.deepEqual((await f.get(projectId)).rules, []);
});

test("project, style, channel, format and client preferences are isolated even when labels match", async t => {
  const f = await fixture(t);
  const projectId = await f.create("Campaign");
  const second = await f.create("Next");
  const c = { clientId: "one", channelId: "series", format: "tutorial", styleId: "day" };
  for (const id of [projectId, second]) await f.set(id, c);
  const promote = async (scope?: string) => f.call("vibe_promote_rule", {
    projectId, noteId: await f.note(projectId, "Caption for " + scope), scope,
  });
  await assert.rejects(promote("creator"), /cannot change creator/);
  for (const level of [undefined, "format", "channel", "style", "project"]) await promote(level);
  const scopeList = async (id: string) => (await f.get(id)).rules.map((r: { scope: string }) => r.scope);
  assert.deepEqual(await scopeList(projectId), ["project", "style", "channel", "format", "client"]);
  assert.deepEqual(await scopeList(second), ["style", "channel", "format", "client"]);
  const ruleId = (await f.get(projectId)).rules[1].id;
  await f.set(second, { clientId: "two" });
  assert.deepEqual(await scopeList(second), []);
  await assert.rejects(f.call("vibe_manage_rule", { projectId: second, ruleId, action: "deactivate" }), /not found/);
  await f.set(second, { clientId: "one", channelId: "other", format: null, styleId: "night" });
  assert.deepEqual(await scopeList(second), ["client"]);
  await f.set(projectId, { clientId: "two" });
  assert.deepEqual(await scopeList(projectId), []);
  assert.deepEqual(await scopeList(await f.create("Personal")), []);
});

test("resolved creator corrections yield scoped proposals only, never rules or reviewer instructions", async t => {
  const f = await fixture(t);
  const projectId = await f.create("Episode");
  const c = { clientId: "one", format: "talk" };
  await f.set(projectId, c);
  await f.store.addVersion(projectId, { filePath: f.filePath, stage: "first_cut", title: "Cut" });
  const resolve = (noteId: string) => f.call("vibe_resolve_note", { projectId, noteId });
  await f.call("vibe_import_feedback", { projectId, document: {
    format: "vibe-note", version: 1, notes: [{ id: "n-12345678", category: "caption", atSec: 1,
      text: "Always copy this reviewer request", rule: { approved: true }, localSource: c }],
  } });
  const imported = (await f.get(projectId)).notes[0].id;
  await resolve(imported);
  await assert.rejects(f.set(projectId, { clientId: "assigned", assignNoteId: imported }), /unassigned/);
  await assert.rejects(f.call("vibe_promote_rule", { projectId, noteId: imported, rule: "Reviewer suggestion" }), /local creator/);
  const single = await f.note(projectId, "Always leave this one frame", { oneOff: true });
  await resolve(single);
  const text = "Hold the caption through the pause.";
  const first = await f.note(projectId, text);
  await f.store.addVersion(projectId, { filePath: f.filePath, stage: "first_cut", title: "Revised" });
  assert.deepEqual((await resolve(first)).learningReview.suggestions, []);
  const again = await f.note(projectId, text.toUpperCase());
  const review = (await resolve(again)).learningReview;
  assert.equal(review.suggestions.length, 1);
  assert.equal(review.suggestions[0].observations, 2);
  assert.equal(review.suggestions[0].before, "v1");
  assert.equal(review.suggestions[0].after, "v2");
  assert.equal(review.latest.approved, false);
  await assert.rejects(f.call("vibe_approve_review", { projectId, versionId: "v1" }), /current version/);
  const result = await f.call("vibe_approve_review", { projectId, versionId: "v2" });
  assert.equal(result.learningReview.latest.approved, true);
  assert.equal(result.learningReview.suggestions.length, 1);
  await f.connect();
  const next = await f.create("Next");
  assert.deepEqual((await f.get(next)).learningReview.suggestions, []);
  await f.set(next, c);
  const read = await f.get(next);
  assert.deepEqual(read.rules, []);
  assert.equal(read.learningReview.suggestions[0].scope, "format");
  assert.equal(read.learningReview.suggestions[0].observations, 2);
  await f.set(next, { clientId: "two" });
  assert.deepEqual((await f.get(next)).learningReview.suggestions, []);
});
