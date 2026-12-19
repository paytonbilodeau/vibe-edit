import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpVibeClient, requestTimeoutMs, type VibeApi } from "../client.js";
import { advertised } from "../catalog.js";
import { TOOLS } from "../tools.js";

const tool = (name: string) => TOOLS.find(t => t.name === name)!;

test("wait, status, list, legacy poll and cancel keep replies small", async () => {
  const calls: string[] = [];
  let status = "running";
  const api: VibeApi = { async request<T>(method: string, path: string) {
    calls.push(method + " " + path);
    const job = { id: "j", logs: ["a", "b", "c", "d"], status: method === "POST" ? "cancelled" : status };
    return (path.includes("?") ? { jobs: [job] } : { job }) as T;
  } };
  const call = (action: string) => tool("vibe_job").handler(api, { action, jobId: "j", timeoutSec: action === "wait" ? 0.05 : undefined });
  assert.match(JSON.stringify(await call("wait")), /Still running/);
  status = "succeeded";
  assert.deepEqual(await call("wait"), await call("status"));
  const before = calls.length;
  const poll = await tool("vibe_get_project").handler(api, { projectId: "p", jobId: "j" });
  assert.equal(calls.length, before + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(poll)), { job: { id: "j", logs: ["b", "c", "d"], status } });
  await tool("vibe_job").handler(api, { action: "list", projectId: "p", active: true });
  assert.equal(calls.at(-1), "GET /api/jobs?projectId=p&active=1");
  assert.match(JSON.stringify(await call("cancel")), /cancelled/);
  assert.equal(calls.at(-1), "POST /api/jobs/j/cancel");
});

test("media scans allow longer waits, accept a job and never replay a timeout", async t => {
  assert.equal(requestTimeoutMs("/api/projects"), 120000);
  assert.equal(requestTimeoutMs("/api/projects/p/qa"), 270000);
  assert.equal(requestTimeoutMs("/api/projects/p/inspect/sheet"), 180000);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/health")) return Response.json({ ok: true, workspaceRoot: "/lib" });
    assert.equal(new Headers(init.headers).get("prefer"), "respond-async");
    attempts++;
    if (attempts === 1) return Response.json({ job: { id: "j" } }, { status: 202 });
    throw new DOMException("Timed out", "TimeoutError");
  });
  const api = new HttpVibeClient("http://localhost", false);
  assert.deepEqual(await tool("vibe_run_qa").handler(api, { projectId: "p" }), { job: { id: "j" } });
  await assert.rejects(tool("vibe_audit_joins").handler(api, { projectId: "p" }), /still be running.*vibe_job/);
  assert.equal(attempts, 2);
});

test("transcript pages preserve join marks and source indices without duplicate prose", async () => {
  const api: VibeApi = { async request<T>() {
    return { project: { words: ["one", "two", "gone", "three"].map((word, i) => ({ word, start: i, end: i + 0.6 })),
      cutRanges: [{ srcStart: 0, srcEnd: 2, kept: true, recStart: 0, duration: 2 },
        { srcStart: 3, srcEnd: 4, kept: true, recStart: 2, duration: 1 }] } } as T;
  } };
  const read = (override = {}) => tool("vibe_get_transcript").handler(api, { projectId: "p", limit: 1, ...override });
  const page = await read() as { nextOffset: number; lines: string[] };
  assert.deepEqual(page.lines, ["0-1.6s [0-1] one two"]);
  assert.equal(page.nextOffset, 1);
  assert.deepEqual(await read({ offset: page.nextOffset }), { scope: "kept", offset: 1, nextOffset: null, wordCount: 3, lines: ["| 2-2.6s [3] three"] });
  assert.ok(!("text" in page));
  const detailed = await read({ format: "words", offset: 2 }) as { text: string; words: { sourceIndex: number }[] };
  assert.equal(detailed.words[0].sourceIndex, 3);
  // Callers written against the earlier reply read the spoken text beside the word objects.
  assert.equal(detailed.text, "three");
  const all = await read({ format: "words", limit: undefined }) as { text: string; wordCount: number; nextOffset: number | null };
  assert.deepEqual([all.text, all.wordCount, all.nextOffset], ["one two three", 3, null]);
});

test("the transcript fix tool points at the word format for its index", () => {
  assert.match(tool("vibe_fix_transcript").description, /format: "words"/);
  assert.match(tool("vibe_get_transcript").description, /nextOffset.*until.*null/);
});

test("all JSON schemas use homogeneous items and still accept fixed arrays", async () => {
  const full = advertised(TOOLS, "full");
  assert.doesNotMatch(JSON.stringify(full), /"items":\[|"prefixItems"/);
  const api: VibeApi = { async request<T>(_method: string, _path: string, body?: unknown) { return body as T; } };
  const frame = tool("vibe_extract_frame");
  const args = { projectId: "p", atSec: 0, crop: [0, 10, 90, 100] };
  assert.deepEqual(await frame.handler(api, args), { atSec: 0, crop: args.crop, includeBase64: false });
  await assert.rejects(frame.handler(api, { ...args, crop: [1, 2] }));
  assert.match(JSON.stringify(full.find(t => t.name === frame.name)), /"minItems":4/);
  assert.match(JSON.stringify(full.find(t => t.name === frame.name)), /"maxItems":4/);
});

test("report multiple paths, accepted keys and conflicting selectors without calling the API", async () => {
  const api: VibeApi = { request: async () => assert.fail("invalid calls must not run") };
  const bad = { projectId: "", edits: [{ kind: "bad", srcStart: -1, typo: true }], extra: true };
  await assert.rejects(tool("vibe_edit_add").handler(api, bad), /projectId.*edits: 0: kind.*srcStart.*typo.*Accepted.*extra.*retry/s);
  await assert.rejects(tool("vibe_cut_words").handler(api, { projectId: "p", startWord: 1, phrase: "a" }), /remove phrase.*Accepted/);
  await assert.rejects(tool("vibe_edit_add").handler(api, { projectId: "p", edits: Array(30).fill({ kind: "bad" }) }), /10 more issues/);
});

test("local read routing rejects writes, external calls and nesting, catalog supports brief and multi-name", async () => {
  const api: VibeApi = { async request<T>() { return { projects: [] } as T; } };
  const read = (name: string) => tool("vibe_read").handler(api, { name });
  assert.deepEqual(await read("vibe_list_projects"), { projects: [] });
  for (const name of ["vibe_delete_project", "vibe_find_images", "vibe_job", "vibe_read", "vibe_call"]) await assert.rejects(read(name), /vibe_call|router/);
  const list = tool("vibe_list_tools");
  const names = ["vibe_get_project", "vibe_cut_span"];
  const schemas = await list.handler(api, { names }) as { tools: { name: string; inputSchema: unknown }[] };
  assert.deepEqual(schemas.tools.map(t => t.name), names);
  assert.ok(schemas.tools.every(t => t.inputSchema));
  const brief = await list.handler(api, { names, brief: true }) as { lines: string[] };
  assert.equal(brief.lines.length, 2);
  assert.match(brief.lines[0], /\[read\]/);
});

test("default listing stays below the original size and full edit help appears once", () => {
  assert.ok(JSON.stringify(advertised(TOOLS, undefined)).length < 30275);
  assert.equal(JSON.stringify(advertised(TOOLS, "full")).split("Params by kind.").length, 2);
});

test("time mapping resolves a join to the right and handles the final endpoint", async () => {
  const api: VibeApi = { async request<T>() {
    return { project: { sourceDurationSec: 5, cutRanges: [
      { id: "a", srcStart: 0, srcEnd: 2, kept: true, recStart: 0, duration: 2 },
      { id: "b", srcStart: 3, srcEnd: 5, kept: true, recStart: 2, duration: 2 }] } } as T;
  } };
  const map = (args: Record<string, unknown>) => tool("vibe_map_time").handler(api, { projectId: "p", ...args });
  assert.deepEqual(await map({ cutSec: 2 }), { kept: true, sourceSec: 3, cutSec: 2, rangeId: "b" });
  assert.deepEqual(await map({ sourceSec: 2 }), { kept: false, sourceSec: 2, cutSec: null, boundaryCutSec: 2 });
  assert.deepEqual(await map({ cutSec: 4 }), await map({ sourceSec: 5 }));
  await assert.rejects(map({ cutSec: 5 }), /past the end/);
  await assert.rejects(map({ cutSec: 2, sourceSec: 3 }), /exactly one/);
});
