import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot, SESSION_HEADER, sessionKey } from "@vibe-edit/server/live";
import { VERSION } from "@vibe-edit/server";
import { HttpVibeClient, requestTimeoutMs, timeoutAdvice, type VibeApi } from "../client.js";
import { advertised } from "../catalog.js";
import { TOOLS } from "../tools.js";
import { INSTRUCTIONS } from "../index.js";

const tool = (name: string) => TOOLS.find(t => t.name === name)!;

test("wait, status, list, legacy poll and cancel keep replies small", async () => {
  const calls: string[] = [];
  let status = "running";
  const api: VibeApi = { async request<T>(method: string, path: string) {
    calls.push(method + " " + path);
    const job = { id: "j", logs: ["a", "b", "c", "d"], status: method === "POST" ? "cancelled" : status, startedAt: "2026-01-01T00:00:00.000Z",
      ...(status === "succeeded" ? { finishedAt: "2026-01-01T00:01:30.000Z" } : {}) };
    return (path.includes("?") ? { jobs: [job] } : { job }) as T;
  } };
  const call = (action: string) => tool("vibe_job").handler(api, { action, jobId: "j", timeoutSec: action === "wait" ? 0.05 : undefined });
  const running = await call("wait") as { job: Record<string, unknown> };
  assert.match(JSON.stringify(running), /Still running/);
  // A poll keeps the start time, so an agent can estimate what is left from progressPct.
  assert.equal(running.job.startedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(running.job.finishedAt, undefined);
  status = "succeeded";
  assert.deepEqual(await call("wait"), await call("status"));
  const before = calls.length;
  const poll = await tool("vibe_get_project").handler(api, { projectId: "p", jobId: "j" });
  assert.equal(calls.length, before + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(poll)), { job: { id: "j", logs: ["b", "c", "d"], status,
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:30.000Z" } });
  await tool("vibe_job").handler(api, { action: "list", projectId: "p", active: true });
  assert.equal(calls.at(-1), "GET /api/jobs?projectId=p&active=1");
  assert.match(JSON.stringify(await call("cancel")), /cancelled/);
  assert.equal(calls.at(-1), "POST /api/jobs/j/cancel");
});

test("media scans allow longer waits, reply inline and never replay a timeout", async t => {
  assert.equal(requestTimeoutMs("/api/projects"), 120000);
  assert.equal(requestTimeoutMs("/api/projects/p/qa"), 270000);
  assert.equal(requestTimeoutMs("/api/projects/p/inspect/sheet"), 180000);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/health")) return Response.json({ ok: true, version: VERSION, port: 80, workspaceRoot: "/lib" },
      { headers: { [SESSION_HEADER]: sessionKey("/lib") } });
    attempts++;
    // QA answers in the same request, as the server does: there is no job to wait for.
    if (attempts === 1) {
      assert.equal(new Headers(init.headers).get("prefer"), "respond-async");
      return Response.json({ qa: { passed: true } });
    }
    throw new DOMException("Timed out", "TimeoutError");
  });
  const api = new HttpVibeClient("http://localhost", false, "/lib");
  assert.deepEqual(await tool("vibe_run_qa").handler(api, { projectId: "p" }), { qa: { passed: true } });
  // A scan that timed out is not in the job list: say so, and do not send the agent looking there.
  const scan = await tool("vibe_audit_joins").handler(api, { projectId: "p" }).catch((e: Error) => e.message) as string;
  assert.match(scan, /audit-joins timed out after 270s\. This call is not a job/);
  assert.doesNotMatch(scan, /vibe_job list/);
  // A batch of cuts may still save after the client gave up: look at the project, not the job list.
  const cuts = await tool("vibe_cut_batch").handler(api, { projectId: "p", cuts: [{ startWord: 0 }], dryRun: false }).catch((e: Error) => e.message) as string;
  assert.match(cuts, /not a job.*cutsPending.*vibe_get_project.*before retrying/);
  assert.doesNotMatch(cuts, /vibe_job list/);
  // A call that starts a job keeps the job advice.
  await assert.rejects(tool("vibe_run_first_cut").handler(api, { projectId: "p" }), /still be running.*vibe_job list/);
  assert.equal(attempts, 4);
});

test("timeout advice names the job list only for routes that start a job", () => {
  // Read every route the built server registers and whether its handler starts a job.
  const dist = path.join(findRepoRoot(), "packages/server/dist");
  const routes = new Map<string, boolean>();
  for (const file of readdirSync(dist).filter(f => /^(app|routes-[\w-]+)\.js$/.test(f))) {
    const parts = readFileSync(path.join(dist, file), "utf8").split(/\bapp\.(?:post|patch|put|delete)\(\s*"/).slice(1);
    for (const part of parts) routes.set(part.slice(0, part.indexOf('"')), /\bstart\w*Job\(/.test(part));
  }
  const sample = (route: string) => route.replace(/:\w+/g, "x");
  const starters = [...routes].filter(([, job]) => job).map(([route]) => route);
  assert.ok(starters.length > 20, String(starters.length));
  for (const route of starters) assert.match(timeoutAdvice(sample(route)), /vibe_job list/, route);
  // Every route told "not a job" exists and starts none.
  const inline = ["qa", "audit-joins", "check-repeats", "cuts/review", "cuts/remove", "cuts/tighten", "cuts/words", "cuts/span", "cuts/batch",
    "story/fit", "inspect/screen-activity", "inspect/lip-sync", "inspect/sound-picture", "inspect/faces", "inspect/sheet", "audio/levels", "audio/loudness"];
  for (const tail of inline) {
    const route = `/api/projects/:id/${tail}`;
    assert.equal(routes.get(route), false, `${route} is a route that starts no job`);
    assert.match(timeoutAdvice(sample(route)), /This call is not a job/, route);
    assert.doesNotMatch(timeoutAdvice(sample(route)), /vibe_job list/, route);
  }
  for (const tail of ["cuts/remove", "cuts/tighten", "cuts/words", "cuts/span", "cuts/batch", "story/fit"]) {
    assert.match(timeoutAdvice(`/api/projects/p/${tail}`), /cutsPending/, tail);
  }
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

test("the default listing fits in 19 KB, names and types every input and leaves the full schema to vibe_list_tools", async () => {
  type Schema = { properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[]; type?: unknown; description?: string; anyOf?: unknown; oneOf?: unknown };
  const lean = advertised(TOOLS, undefined);
  const bytes = Buffer.byteLength(JSON.stringify(lean));
  assert.ok(bytes < 19_000, `the default listing is ${bytes} bytes`);
  assert.equal(lean.length, 24);
  const calls: unknown[] = [];
  const api: VibeApi = { async request<T>(_method: string, _path: string, body?: unknown) { calls.push(body); return { job: { id: "j", status: "queued" } } as T; } };
  // Inputs listed by shape only: named and typed, with the help and choices one call away.
  const typed = (s: Schema) => s.type !== undefined || s.anyOf !== undefined || s.oneOf !== undefined || s.enum !== undefined;
  const untyped = (schema: Schema, at = ""): string[] => Object.entries(schema.properties ?? {}).flatMap(([key, value]) =>
    [...(typed(value) ? [] : [at + key]), ...untyped(value, `${at}${key}.`), ...untyped(value.items ?? {}, `${at}${key}.`)]);
  const node = (schema: Schema, at: string) => at.split(".").reduce((s, key) => (s.properties ?? s.items?.properties ?? {})[key], schema);
  const shortened: string[] = [];
  for (const brief of lean) {
    const short = brief.inputSchema as Schema;
    const whole = (await tool("vibe_list_tools").handler(api, { name: brief.name }) as { inputSchema: Schema; description: string }).inputSchema;
    assert.deepEqual(Object.keys(short.properties ?? {}), Object.keys(whole.properties ?? {}), brief.name);
    assert.deepEqual(short.required ?? [], whole.required ?? [], brief.name);
    const hidden = tool(brief.name).detail ?? [];
    for (const at of hidden) {
      assert.ok(!(short.required ?? []).includes(at), `${brief.name} hides the required input ${at}`);
      assert.ok(Object.keys(node(whole, at)).length > 0, `${brief.name} ${at} has no full schema`);
      assert.ok(!("description" in node(short, at)) && !("enum" in node(short, at)), `${brief.name} ${at} is listed in full`);
    }
    // Some AI apps refuse or mistype an input that has no type: only an input that takes any value may lack one.
    assert.deepEqual(untyped(short).filter(at => typed(node(whole, at))), [], brief.name);
    if (hidden.length) shortened.push(brief.name);
    // A hint left out is the protocol default, and a read-only tool needs no destructive hint.
    const real = tool(brief.name).annotations;
    const hints = { readOnlyHint: false, destructiveHint: !real.readOnlyHint, idempotentHint: false, openWorldHint: true, ...brief.annotations };
    assert.deepEqual(hints, { ...real, destructiveHint: real.readOnlyHint ? false : real.destructiveHint }, brief.name);
    assert.ok(!("$schema" in short), brief.name);
  }
  assert.ok(shortened.includes("vibe_edit_add") && shortened.includes("vibe_lock_cut_and_master"));
  // The listing and the server instructions both say where an input listed by shape is described.
  assert.match(lean.find(t => t.name === "vibe_list_tools")!.description, /name or names.*only a type/);
  assert.match(INSTRUCTIONS, /vibe_list_tools \{ names \}.*only a type/);
  // A first cut, a review, a lock and an export need no second call for the inputs that choose the result.
  const props = (name: string) => (lean.find(t => t.name === name)!.inputSchema as Schema).properties!;
  for (const name of ["vibe_cut_words", "vibe_export_deliverable", "vibe_review_cut"]) assert.equal(tool(name).detail, undefined, name);
  assert.deepEqual((props("vibe_lock_cut_and_master").colorLook.anyOf as Schema[])[0].properties!.exposure, { type: "number" });
  assert.equal(props("vibe_edit_add").edits.items!.properties!.status.type, "string");
  assert.equal(props("vibe_create_project").sourceVideoPath.type, "string");
  assert.deepEqual(props("vibe_run_first_cut").cutLevel.enum, ["tight", "balanced", "conservative"]);
  assert.ok(props("vibe_lock_cut_and_master").micProfile.enum?.includes("wireless"));
  assert.ok(props("vibe_lock_cut_and_master").colorGrade.enum?.includes("normal"));
  assert.equal(props("vibe_lock_cut_and_master").targetLufs.type, "number");
  for (const key of ["format", "preset", "source", "channels"]) assert.ok(props("vibe_export_deliverable")[key].enum, key);
  const edit = props("vibe_edit_add").edits.items!.properties!;
  assert.ok(edit.kind.enum?.includes("captions"));
  for (const key of ["srcStart", "srcEnd", "params"]) assert.ok(edit[key].type, key);
  assert.equal(edit.atWord.properties!.phrase.type, "string");
  // An input listed by shape is still checked by its full schema when it is sent.
  calls.length = 0;
  await tool("vibe_lock_cut_and_master").handler(api, { projectId: "p", colorLook: { exposure: 0.2 }, declick: true });
  assert.deepEqual(calls.at(-1), { colorLook: { exposure: 0.2 }, declick: true });
  await assert.rejects(tool("vibe_lock_cut_and_master").handler(api, { projectId: "p", colorLook: { exposure: 9 } }), /colorLook: exposure/);
  const added = { kind: "zoom", atWord: { phrase: "hello", occurrence: 2 }, reason: "Lands on the point", status: "kept" };
  await tool("vibe_edit_add").handler(api, { projectId: "p", link: true, edits: [added] });
  assert.deepEqual(calls.at(-1), { link: true, edits: [{ ...added, params: {}, createdBy: "agent" }] });
  await assert.rejects(tool("vibe_edit_add").handler(api, { projectId: "p", edits: [{ kind: "zoom", status: "done" }] }), /edits: 0: status/);
  await assert.rejects(tool("vibe_edit_add").handler(api, { projectId: "p", edits: [{ kind: "zoom", atWord: { phrase: "a", typo: 1 } }] }), /typo.*Accepted/);
  assert.equal(calls.length, 2);
});

test("time mapping resolves a join to the right and handles the final endpoint", async () => {
  const api: VibeApi = { async request<T>() {
    return { project: { sourceDurationSec: 5, cutRanges: [
      { id: "a", srcStart: 0, srcEnd: 2, kept: true, recStart: 0, duration: 2 },
      { id: "b", srcStart: 3, srcEnd: 5, kept: true, recStart: 2, duration: 2 }] } } as T;
  } };
  const map = (args: Record<string, unknown>) => tool("vibe_map_time").handler(api, { projectId: "p", ...args });
  assert.deepEqual(await map({ cutSec: 2 }), { kept: true, sourceSec: 3, cutSec: 2, rangeId: "b", cutsPending: false });
  assert.deepEqual(await map({ sourceSec: 2 }), { kept: false, sourceSec: 2, cutSec: null, boundaryCutSec: 2, cutsPending: false });
  assert.deepEqual(await map({ cutSec: 4 }), await map({ sourceSec: 5 }));
  await assert.rejects(map({ cutSec: 5 }), /past the end/);
  await assert.rejects(map({ cutSec: 2, sourceSec: 3 }), /exactly one/);
});

test("time mapping and listening say when pending cuts put them on different clocks", async () => {
  const calls: string[] = [];
  let cutsPending = true;
  const api: VibeApi = { async request<T>(method: string, url: string, body?: unknown) {
    calls.push(method + " " + url);
    if (method === "POST") return { outputPath: "clip.wav", ...(body as object) } as T;
    return { project: { sourceDurationSec: 6, cutsPending, activeVersionId: "v2", versions: [{ id: "v2", durationSec: 5 }], cutRanges: [
      { id: "a", srcStart: 0, srcEnd: 2, kept: true, recStart: 0, duration: 2 },
      { id: "b", srcStart: 3, srcEnd: 6, kept: true, recStart: 2, duration: 3 }] } } as T;
  } };
  const map = tool("vibe_map_time"), hear = tool("vibe_hear");
  // The mapped cut time belongs to the unrendered cut.
  const mapped = await map.handler(api, { projectId: "p", sourceSec: 4 }) as { cutSec: number; cutsPending: boolean; note: string };
  assert.deepEqual([mapped.cutSec, mapped.cutsPending], [3, true]);
  assert.match(mapped.note, /pending.*vibe_hear.*rendered version.*vibe_apply_cut_feedback/);
  const gone = await map.handler(api, { projectId: "p", sourceSec: 2.5 }) as { cutsPending: boolean; note: string };
  assert.equal(gone.cutsPending, true);
  assert.ok(gone.note);
  // The clip plays the rendered version, by join or by span, and says the clocks differ.
  for (const args of [{ atSec: mapped.cutSec }, { startSec: 2, endSec: 4 }]) {
    const clip = await hear.handler(api, { projectId: "p", ...args }) as { cutsPending: boolean; note: string; outputPath: string };
    assert.equal(clip.outputPath, "clip.wav");
    assert.equal(clip.cutsPending, true);
    assert.match(clip.note, /pending.*rendered version v2.*vibe_map_time.*vibe_apply_cut_feedback/);
  }
  // The recording has one clock whatever is pending.
  const source = await hear.handler(api, { projectId: "p", versionId: "source", atSec: 4 }) as Record<string, unknown>;
  assert.ok(!("note" in source) && !("cutsPending" in source));
  cutsPending = false;
  assert.ok(!("note" in (await map.handler(api, { projectId: "p", sourceSec: 4 }) as object)));
  const clean = await hear.handler(api, { projectId: "p", startSec: 2, endSec: 4 }) as Record<string, unknown>;
  assert.ok(!("note" in clean) && !("cutsPending" in clean));
  assert.match(map.description, /cutsPending/);
});

test("the local read router lists voices on this computer and leaves the cloud list to an explicit call", async () => {
  const paths: string[] = [];
  const api: VibeApi = { async request<T>(_method: string, url: string) { paths.push(url); return { voices: [] } as T; } };
  const voices = tool("vibe_narration_voices");
  // The tool can reach a cloud voice service, and says so.
  assert.deepEqual([voices.annotations.readOnlyHint, voices.annotations.openWorldHint], [true, true]);
  const read = (args: Record<string, unknown>) => tool("vibe_read").handler(api, { name: voices.name, arguments: args });
  await read({});
  await read({ includeCloud: false });
  assert.deepEqual(paths, ["/api/sources/narration/voices", "/api/sources/narration/voices"]);
  // Asked for the cloud list, the local router refuses before any request leaves.
  await assert.rejects(read({ includeCloud: true }), /external service.*vibe_call/);
  assert.equal(paths.length, 2);
  await tool("vibe_call").handler(api, { name: voices.name, arguments: { includeCloud: true } });
  assert.equal(paths.at(-1), "/api/sources/narration/voices?cloud=1");
  // No other tool marked as reaching outside is callable through the local router.
  for (const t of TOOLS.filter(x => x.annotations.openWorldHint && x.name !== voices.name && x.name !== "vibe_call")) {
    await assert.rejects(tool("vibe_read").handler(api, { name: t.name, arguments: {} }), /vibe_call/, t.name);
  }
  assert.match(tool("vibe_read").description, /vibe_narration_voices/);
  assert.match(voices.description, /vibe_call/);
});
