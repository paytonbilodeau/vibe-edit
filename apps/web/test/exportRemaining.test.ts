import test from "node:test";
import assert from "node:assert/strict";
import { exportRemaining } from "../src/finish.ts";

test("only estimate remaining time for an export in progress", () => {
  assert.equal(exportRemaining(20, 0), "");
  assert.equal(exportRemaining(20, 100), "");
  assert.equal(exportRemaining(NaN, 70), "");
  assert.equal(exportRemaining(30, 80), "Less than a minute left");
  assert.equal(exportRemaining(60, 25), "About 3 min left");
});
