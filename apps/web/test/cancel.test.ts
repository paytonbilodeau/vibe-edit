import assert from "node:assert/strict";
import test from "node:test";
import { requestStop } from "../src/jobIndex.ts";

test("a failed stop request allows a retry and preserves the error", async () => {
  const states: boolean[] = [];
  const mark = (value: boolean) => states.push(value);
  await assert.rejects(requestStop(async () => { throw new Error("offline"); }, mark), /offline/);
  assert.deepEqual(states, [true, false]);
  assert.equal(await requestStop(async () => "accepted", mark), "accepted");
  assert.deepEqual(states, [true, false, true]);
});
