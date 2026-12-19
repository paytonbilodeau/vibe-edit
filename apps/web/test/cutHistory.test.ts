import test, { after } from "node:test";
import assert from "node:assert/strict";
import type { CutRange, ProjectState } from "@vibe-edit/shared";
import { applyRangePatch } from "@vibe-edit/server";
// The server's span code is not part of its public entry, so read the build beside it.
import { applySpanWithBounds, sameCut } from "../../../packages/server/dist/cut-span.js";
import { CUT_CHANGED, applyEdit, cutKey, rememberEdit, signature, undoRequests, type Change, type CutClient, type History } from "../src/cutHistory.ts";
import { groupCuts } from "../src/cutGroups.ts";
import { RequestFailed, cutServer, range, shape } from "./cutServer.ts";

const server = await cutServer();
after(() => server.close());

const FRAME = 1 / 30;
const snap = (t: number) => Number((Math.round(t / FRAME) * FRAME).toFixed(6));
// Speech, a pause the first cut removed, more speech.
const pause = () => [range("r1", 0, 2, true), range("r2", 2, 2.5, false), range("r3", 2.5, 5, true)];
// "um so basically" is a removed retake between two kept lines.
const words = [{ word: "um", start: 2.0, end: 2.3 }, { word: "so", start: 2.4, end: 2.6 }, { word: "basically", start: 2.7, end: 3.2 }];
const retake = () => [
  range("r1", 0, 2, true),
  range("r2", 2, 3.3, false, { reason: "retake", takeGroupId: "g1", takeIndex: 1, text: "um so basically", beforeText: "", afterText: "" }),
  range("r3", 3.3, 6, true),
];

/** Run Studio edits one after another, as a creator clicking through the Review tab would. */
async function session(p: Awaited<ReturnType<typeof server.project>>) {
  let local = await p.load();
  let history: History | undefined;
  return {
    get local() { return local; },
    get history() { return history; },
    async do(change: Change | "undo" | "redo") {
      const out = await applyEdit(p.client, local, history, change);
      local = out.project;
      history = out.history;
      return out;
    },
  };
}

test("undo after a no-op nudge on a put-back pause adds no cut", async () => {
  const p = await server.project(pause());
  // An AI client put the pause back first, so the history cannot fall back on a reset.
  await p.elsewhere("cuts/batch", { edits: [{ rangeId: "r2", kept: true }] });
  const s = await session(p);
  const before = s.local.cutRanges;
  // One frame earlier on the kept row: the kept speech before it gets shorter, the cut is the same.
  await s.do({ edits: [{ rangeId: "r2", srcStart: snap(2 - FRAME) }] });
  assert.ok(sameCut(s.local.cutRanges, before), shape(s.local.cutRanges));
  const undone = await s.do("undo");
  assert.equal(undone.message, undefined);
  assert.ok(sameCut(undone.project.cutRanges, before), "undo opened a cut: " + shape(undone.project.cutRanges));
  assert.deepEqual(undone.project.cutRanges.map(r => r.reason), ["speech", "silence", "speech"]);
  // The same on the out edge.
  await s.do({ edits: [{ rangeId: "r2", srcEnd: snap(2.5 + FRAME) }] });
  assert.ok(sameCut((await s.do("undo")).project.cutRanges, before));
});

test("from a rendered version, undo resets and replays, so every row comes back as it was", async () => {
  const p = await server.project(pause());
  const s = await session(p);
  const states = [s.local];
  await s.do({ edits: [{ rangeId: "r2", kept: true }] });
  states.push(s.local);
  await s.do({ srcStart: 3, srcEnd: 3.5, kept: false });
  states.push(s.local);
  await s.do({ edits: [{ rangeId: "r3-1", srcStart: snap(3 - FRAME) }] });
  states.push(s.local);
  await s.do({ edits: [{ rangeId: "r1", kept: false }] });
  states.push(s.local);
  assert.equal(s.history!.exact, true);
  for (let i = states.length - 2; i >= 0; i--) {
    const out = await s.do("undo");
    assert.equal(out.message, undefined);
    assert.equal(signature(out.project), signature(states[i]), `undo to step ${i}`);
  }
  assert.equal(s.local.cutsPending, false);
  for (let i = 1; i < states.length; i++) {
    const out = await s.do("redo");
    assert.equal(signature(out.project), signature(states[i]), `redo to step ${i}`);
  }
  // Whole-range edits that follow each other replay in one request.
  assert.deepEqual(undoRequests(s.history!).map(r => r.route), ["reset-cuts", "cuts/batch", "cuts/span", "cuts/batch"]);
});

test("undoing a keep inside a removed retake brings back its words and its take", async () => {
  const p = await server.project(retake(), words);
  const s = await session(p);
  const start = s.local.cutRanges;
  await s.do({ srcStart: 2.35, srcEnd: 2.65, kept: true }); // keep just "so"
  assert.deepEqual(s.local.cutRanges.map(r => r.kept), [true, false, true, false, true]);
  assert.deepEqual((await s.do("undo")).project.cutRanges, start);
  // A keep that covers the whole retake drops its take link; undo restores it.
  await s.do({ srcStart: 2, srcEnd: 3.3, kept: true });
  assert.equal(s.local.cutRanges[1].takeGroupId, undefined);
  const back = (await s.do("undo")).project.cutRanges[1];
  assert.deepEqual([back.kept, back.reason, back.takeGroupId, back.text], [false, "retake", "g1", "um so basically"]);
});

test("when a reset is not possible, undo still restores the cut and the row reads from the words", async () => {
  const p = await server.project(retake(), words);
  await p.elsewhere("cuts/batch", { edits: [{ rangeId: "r1", srcEnd: 1.9 }] }); // unrendered edit from elsewhere
  const s = await session(p);
  const start = s.local;
  await s.do({ srcStart: 2.35, srcEnd: 2.65, kept: true });
  assert.equal(s.history!.exact, false);
  const out = await s.do("undo");
  assert.equal(out.message, undefined);
  assert.ok(sameCut(out.project.cutRanges, start.cutRanges), shape(out.project.cutRanges));
  assert.deepEqual(p.requests, ["cuts/span", "cuts/batch"], "no reset: that would drop the edit made elsewhere");
  const row = groupCuts(out.project.cutRanges, { words }).find(g => g.rangeIds.includes("r2"))!;
  assert.equal(row.text, "um so basically");
  assert.equal(row.afterText, "");
  assert.equal(out.project.cutRanges.find(r => r.id === "r2")!.takeGroupId, "g1");
});

test("an edit made elsewhere is never undone or overwritten from a stale screen", async () => {
  const p = await server.project(pause());
  const s = await session(p);
  // An AI client makes the first unrendered edit. The Studio has not heard yet and still shows a clean version.
  const agent = (await p.elsewhere("cuts/span", { srcStart: 3, srcEnd: 4, kept: false })).project;
  const out = await s.do({ edits: [{ rangeId: "r2", kept: true }] });
  assert.equal(out.message, CUT_CHANGED);
  assert.equal(out.history, undefined);
  assert.deepEqual(p.requests, [], "the click was not sent");
  assert.equal(signature(out.project), signature(agent));
  // After the refresh the creator's edit and its undo leave the other edit alone.
  await s.do({ edits: [{ rangeId: "r2", kept: true }] });
  const undone = await s.do("undo");
  assert.ok(sameCut(undone.project.cutRanges, agent.cutRanges), shape(undone.project.cutRanges));
  assert.equal(undone.project.cutsPending, true);
  assert.ok(!p.requests.includes("reset-cuts"));
  // Undo and redo make the same check.
  await s.do("redo");
  await p.elsewhere("cuts/batch", { edits: [{ rangeId: "r1", kept: false }] });
  const stale = await s.do("undo");
  assert.equal(stale.message, CUT_CHANGED);
  assert.equal(stale.history, undefined);
});

test("a step whose range is gone clears the history with a plain message", async () => {
  const p = await server.project(pause());
  await p.elsewhere("cuts/batch", { edits: [{ rangeId: "r3", srcStart: 2.6 }] });
  const s = await session(p);
  await s.do({ edits: [{ rangeId: "r2", kept: true }] });
  // Later edits renamed the range this step needs.
  const gone = { ...s.history!, past: [{ ...s.history!.past[0], undo: { edits: [{ rangeId: "r9-1", kept: false }] } }] };
  const out = await applyEdit(p.client, s.local, gone, "undo");
  assert.equal(out.message, "That step can no longer be undone because the cut changed. Use Reset edits to go back to the last render.");
  assert.equal(out.history, undefined);
  assert.equal(signature(out.project), signature(s.local), "nothing changed");
});

test("a busy service leaves the history in place", async () => {
  const p = await server.project(pause());
  const s = await session(p);
  await s.do({ edits: [{ rangeId: "r2", kept: true }] });
  const busy: CutClient<ProjectState> = { load: p.client.load, send: async () => { throw new RequestFailed("Wait for the current job before editing cuts.", 409); } };
  await assert.rejects(applyEdit(busy, s.local, s.history, "undo"), /Wait for the current job/);
  assert.equal((await s.do("undo")).project.cutsPending, false);
});

test("an undo that stops partway or lands somewhere else says so and clears the history", async () => {
  const p = await server.project(pause());
  const s = await session(p);
  await s.do({ edits: [{ rangeId: "r2", kept: true }] });
  await s.do({ srcStart: 3, srcEnd: 3.5, kept: false });
  await s.do({ edits: [{ rangeId: "r1", kept: false }] });
  let n = 0;
  const flaky: CutClient<ProjectState> = { load: p.client.load, send: (route, body) => ++n === 2 ? Promise.reject(new RequestFailed("offline", 503)) : p.client.send(route, body) };
  const out = await applyEdit(flaky, s.local, s.history, "undo");
  assert.match(out.message!, /^Undo stopped partway, so the undo history was cleared\./);
  assert.equal(out.history, undefined);
  assert.equal(signature(out.project), signature(await p.load()), "the screen shows what the server has");
  // A step that lands on a different cut than the one recorded is reported, not trusted.
  const q = await server.project(pause());
  const t = await session(q);
  await t.do({ edits: [{ rangeId: "r2", kept: true }] });
  const wrong = { ...t.history!, past: [{ ...t.history!.past[0], from: "elsewhere" }] };
  const off = await applyEdit(q.client, t.local, wrong, "undo");
  assert.match(off.message!, /^The cut did not come back exactly as it was/);
  assert.equal(off.history, undefined);
});

// ------------------------------------------------------------------ random sequences

/** The cut routes without the HTTP layer: the same server functions, a few thousand times faster. */
function routes(start: ProjectState) {
  let state = start;
  let base: ProjectState | undefined;
  const fail = (message: string, status: number) => { throw new RequestFailed(message, status); };
  const client: CutClient<ProjectState> = {
    load: async () => state,
    send: async (route, body) => {
      if (route === "reset-cuts") {
        if (!state.cutsPending || !base) fail("No pending edits available to reset.", 409);
        state = base!;
        return { project: state };
      }
      let ranges: CutRange[];
      try {
        if (route === "cuts/batch") {
          ranges = state.cutRanges;
          for (const { rangeId, ...patch } of (body as { edits: { rangeId: string }[] }).edits) ranges = applyRangePatch(ranges, rangeId, patch, state.sourceFps);
        } else {
          ranges = applySpanWithBounds(state.cutRanges, body as { srcStart: number; srcEnd: number; kept: boolean }, [], { fps: state.sourceFps }).ranges;
          if (sameCut(ranges, state.cutRanges)) return { project: state, unchanged: true };
        }
      } catch (e) {
        return fail((e as Error).message, /not found/.test((e as Error).message) ? 404 : 400);
      }
      if (!ranges.some(r => r.kept)) fail("Keep at least one range.", 400);
      if (!state.cutsPending) base = state;
      state = { ...state, cutRanges: ranges, cutsPending: true };
      return { project: state };
    },
  };
  return client;
}

test("random edit, undo and redo sequences always return to the cut they left", async () => {
  let seed = 20261219;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  /** The edits the Review tab can send: a span, a whole-row toggle, or a one-frame nudge on a removed row. */
  const pick = (ranges: CutRange[]): Change | null => {
    const total = ranges.at(-1)!.srcEnd, k = rand();
    if (k < 0.4) {
      const a = rand() * total, b = a + rand() * Math.min(3, total - a);
      return { srcStart: Number(a.toFixed(6)), srcEnd: Number(b.toFixed(6)), kept: rand() < 0.5 };
    }
    const i = Math.floor(rand() * ranges.length), r = ranges[i];
    if (k < 0.7) return { edits: [{ rangeId: r.id, kept: !r.kept }] };
    if (r.kept) return null;
    const earlier = rand() < 0.5 ? -1 : 1;
    if (rand() < 0.5) {
      const left = ranges[i - 1];
      if (!left || left.duration < 2 * FRAME - 1e-6) return null;
      return { edits: [{ rangeId: r.id, srcStart: snap(Math.max(0, Math.min(r.srcEnd - FRAME, r.srcStart + earlier * FRAME))) }] };
    }
    const right = ranges[i + 1];
    if (!right || right.duration < 2 * FRAME - 1e-6) return null;
    return { edits: [{ rangeId: r.id, srcEnd: snap(Math.max(r.srcStart + FRAME, r.srcEnd + earlier * FRAME)) }] };
  };
  let sequences = 0, steps = 0, cleared = 0;
  const started = performance.now();
  for (let n = 0; n < 400; n++) {
    const ranges: CutRange[] = [];
    let t = 0;
    for (let i = 0, count = 4 + Math.floor(rand() * 6); i < count; i++) {
      const d = (3 + Math.floor(rand() * 60)) / 30;
      ranges.push(range("r" + i, Number(t.toFixed(6)), Number((t + d).toFixed(6)), i % 2 === 0));
      t += d;
    }
    let local = { activeVersionId: "v1", cutsPending: false, takeGroups: [], sourceFps: 30, cutRanges: ranges } as unknown as ProjectState;
    const client = routes(local);
    // Half the sequences begin after an edit made elsewhere, so undo cannot use a reset.
    if (n % 2) local = (await client.send("cuts/batch", { edits: [{ rangeId: "r1", kept: true }] })).project;
    let history: History | undefined;
    const seen = [local];
    for (let i = 0; i < 6; i++) {
      const change = pick(local.cutRanges);
      if (!change) continue;
      let out;
      try { out = await applyEdit(client, local, history, change); } catch { continue; } // refused by the server: nothing changed
      if (out.project === local) continue;
      ({ project: local, history } = out);
      seen.push(local);
    }
    if (!history) continue;
    sequences++;
    for (const redo of [false, true]) {
      for (let i = 1; i < seen.length && history; i++) {
        const want: ProjectState = redo ? seen[i] : seen[seen.length - 1 - i];
        const out = await applyEdit(client, local, history, redo ? "redo" : "undo");
        ({ project: local, history } = out);
        steps++;
        if (out.message) {
          // A step may be refused, with the cut left as it was. It may never land on a wrong cut.
          assert.match(out.message, /^That step can no longer be/, `sequence ${n}: ${out.message}`);
          cleared++;
          break;
        }
        assert.ok(sameCut(local.cutRanges, want.cutRanges), `sequence ${n} ${redo ? "redo" : "undo"} ${i}: ${shape(local.cutRanges)} is not ${shape(want.cutRanges)}`);
        assert.equal(cutKey(local.cutRanges), cutKey(want.cutRanges));
        if (history.exact) assert.equal(signature(local), signature(want));
      }
    }
  }
  assert.ok(sequences > 300 && steps > 1500, `${sequences} sequences, ${steps} steps`);
  assert.ok(cleared < sequences / 20, `${cleared} of ${sequences} histories were cleared`);
  assert.ok(performance.now() - started < 2000, "the random run stays under two seconds");
});

test("a history only continues from the cut it was recorded on", () => {
  const base = { activeVersionId: "v1", cutsPending: false, takeGroups: [], cutRanges: pause() };
  const kept = { ...base, cutsPending: true, cutRanges: [base.cutRanges[0], { ...base.cutRanges[1], kept: true }, base.cutRanges[2]] };
  const change = { edits: [{ rangeId: "r2", kept: true }] };
  const first = rememberEdit(undefined, base, kept, change);
  assert.deepEqual([first.exact, first.past.length, first.past[0].undo], [true, 1, undefined]);
  // The same edit recorded against a cut the history does not know starts over, without a reset.
  const other = { ...kept, cutRanges: [{ ...kept.cutRanges[0], kept: false }, ...kept.cutRanges.slice(1)] };
  const fresh = rememberEdit(first, other, kept, { edits: [{ rangeId: "r1", kept: true }] });
  assert.deepEqual([fresh.exact, fresh.past.length], [false, 1]);
  assert.deepEqual(fresh.past[0].undo, { edits: [{ rangeId: "r1", kept: false }] });
});
