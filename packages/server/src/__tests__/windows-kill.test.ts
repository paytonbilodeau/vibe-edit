import assert from "node:assert/strict";
import { test } from "node:test";
import { taskkillTree } from "../runners.js";

test("on Windows a failed taskkill is repeated with /F and a forced failure is reported", async () => {
  const calls: string[][] = [];
  const warnings: string[] = [];
  const answers = (codes: (number | null)[]) => async (args: string[]) => {
    calls.push(args);
    const code = codes.shift();
    return code === undefined ? 0 : code;
  };
  const warn = (m: string) => warnings.push(m);

  assert.equal(await taskkillTree(42, false, answers([0]), warn), true);
  assert.deepEqual(calls.splice(0), [["/PID", "42", "/T"]]);

  // A polite request that taskkill refuses is sent again with /F.
  assert.equal(await taskkillTree(42, false, answers([1, 0]), warn), true);
  assert.deepEqual(calls.splice(0), [["/PID", "42", "/T"], ["/PID", "42", "/T", "/F"]]);

  // Nothing left to stop is not a failure.
  assert.equal(await taskkillTree(42, true, answers([128]), warn), true);
  assert.deepEqual(calls.splice(0), [["/PID", "42", "/T", "/F"]]);
  assert.deepEqual(warnings, []);

  // If the forced request fails or taskkill cannot start, the caller hears about it.
  assert.equal(await taskkillTree(42, false, answers([1, 1]), warn), false);
  assert.equal(calls.splice(0).length, 2);
  assert.equal(await taskkillTree(7, true, answers([null]), warn), false);
  assert.deepEqual(calls.splice(0), [["/PID", "7", "/T", "/F"]]);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /Could not stop process 42.*exited 1/);
  assert.match(warnings[1], /Could not stop process 7.*did not start/);
});
