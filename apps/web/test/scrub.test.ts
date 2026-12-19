import test from "node:test";
import assert from "node:assert/strict";
import { createScrubber, frameStep, scrollTopToShow } from "../src/scrub.ts";

test("step on the frame grid and clamp at both ends", () => {
  assert.equal(frameStep(.08, 1, 30, 5), .1);
  assert.equal(frameStep(.0999999, -1, 30, 5), 2 / 30);
  assert.equal(frameStep(0, -1, 24, 5), 0);
  assert.equal(frameStep(4.999, 1, 24, 5), 5);
  assert.equal(frameStep(1, 1, 29.97, 5), 30 / 29.97);
});

function setup() {
  const frames: FrameRequestCallback[] = [];
  let present: VideoFrameRequestCallback;
  const video = {
    currentTime: 0,
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) { present = callback; return 1; },
    cancelVideoFrameCallback() {},
  };
  const scrub = createScrubber(video, 30, cb => frames.push(cb));
  return { video, scrub, frames, show: (mediaTime: number) => present(0, { mediaTime } as VideoFrameCallbackMetadata) };
}
test("coalesce seeks and ignore a stale picture until the requested one arrives", () => {
  const { video, scrub, frames, show } = setup();
  scrub.seek(1); scrub.seek(2);
  assert.equal(frames.length, 1);
  frames.shift()!(0);
  assert.equal(video.currentTime, 2);
  scrub.seek(3); scrub.seek(4);
  show(1);
  assert.equal(frames.length, 0);
  show(2);
  frames.shift()!(0);
  assert.equal(video.currentTime, 4);
  scrub.cancel();
});
test("a missing video frame cannot block the final seek", async () => {
  const { video, scrub, frames } = setup();
  scrub.seek(1); frames.shift()!(0);
  scrub.seek(2);
  await new Promise(resolve => setTimeout(resolve, 100));
  frames.shift()!(0);
  assert.equal(video.currentTime, 2);
  scrub.seek(3); scrub.flush();
  assert.equal(video.currentTime, 3);
});

test("following a word moves only its panel, and only as far as needed", () => {
  const panel = { top: 200, bottom: 600 };
  // In view: nothing moves.
  assert.equal(scrollTopToShow(300, panel, { top: 350, bottom: 370 }), 300);
  // Below the view (or under the fade at its foot): scroll down just enough.
  assert.equal(scrollTopToShow(300, panel, { top: 640, bottom: 660 }, 30), 390);
  assert.equal(scrollTopToShow(300, panel, { top: 570, bottom: 590 }, 30), 320);
  // Above the view: scroll up just enough, never past the top.
  assert.equal(scrollTopToShow(300, panel, { top: 150, bottom: 170 }, 30), 220);
  assert.equal(scrollTopToShow(40, panel, { top: 100, bottom: 120 }, 30), 0);
});
