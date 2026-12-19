import test from "node:test";
import assert from "node:assert/strict";
import { mergeFresh, mergeProject } from "../src/projects.ts";

const p = (id: string, updatedAt: string, note = "") => ({ id, updatedAt, note });

test("an older copy of a project never replaces a newer one", () => {
  const old = [p("a", "2026-01-02"), p("b", "2026-01-01")];
  assert.equal(mergeProject(old, p("a", "2026-01-01", "late")), old);
  assert.deepEqual(mergeProject(old, p("b", "2026-01-03", "new")).map((x) => x.id + x.note), ["bnew", "a"]);
});

test("after a reconnect the list takes edits it never heard about and keeps its order", () => {
  const old = [p("a", "2026-01-02"), p("b", "2026-01-01"), p("gone", "2026-01-01")];
  const list = [p("b", "2026-01-05", "edited elsewhere"), p("a", "2026-01-01", "stale"), p("c", "2026-01-04", "made elsewhere")];
  assert.deepEqual(mergeFresh(old, list).map((x) => x.id + ":" + x.note), ["c:made elsewhere", "a:", "b:edited elsewhere", "gone:"]);
  // Nothing new: the same list, so the screen does not redraw.
  assert.equal(mergeFresh(old, [p("a", "2026-01-02"), p("b", "2026-01-01")]), old);
});
