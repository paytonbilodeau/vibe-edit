import test from "node:test";
import assert from "node:assert/strict";
import { reportsTime } from "../src/playhead.ts";

test("the spoken time stays still during playback and follows pauses and seeks", () => {
  // Every frame of normal playback, at any speed the player offers: nothing new to read out.
  let reported = 0;
  for (let t = 10, last = 10; t < 20; last = t, t += 0.016 * 2) if (reportsTime(last, t, true)) reported++;
  assert.equal(reported, 0);
  // A slow update (a hidden tab reports about four times a second) is still playback.
  assert.equal(reportsTime(10, 10.5, true), false);
  // First reading, a pause, and a step while paused are all reported.
  assert.equal(reportsTime(undefined, 0, true), true);
  assert.equal(reportsTime(12, 12, false), true);
  assert.equal(reportsTime(12, 12.033, false), true);
  // A seek during playback, backwards or forwards.
  assert.equal(reportsTime(12, 4, true), true);
  assert.equal(reportsTime(12, 30, true), true);
});
