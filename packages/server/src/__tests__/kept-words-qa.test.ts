import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ProjectState } from "@vibe-edit/shared";
import { qaTarget, rangeForWord } from "../workflows.js";

describe("kept words and QA target", () => {
  test("a word whose Whisper start bleeds before a trimmed range start stays in that range", () => {
    const kept = [{ srcStart: 152.7, srcEnd: 157.1 }];
    assert.equal(rangeForWord(kept, { start: 152.32, end: 152.84 }), kept[0]);
  });

  test("a word that is mostly cut away is dropped", () => {
    const kept = [{ srcStart: 10, srcEnd: 12 }];
    assert.equal(rangeForWord(kept, { start: 9.5, end: 10.03 }), undefined);
  });

  test("the midpoint rule still wins when it applies", () => {
    const kept = [{ srcStart: 0, srcEnd: 5 }, { srcStart: 5, srcEnd: 9 }];
    assert.equal(rangeForWord(kept, { start: 4.7, end: 5.5 }), kept[1]);
  });

  test("QA is told the project's loudness target", () => {
    assert.deepEqual(qaTarget({ config: { targetLufs: -14 } } as unknown as ProjectState), ["--target", "-14"]);
    assert.deepEqual(qaTarget({ config: {} } as unknown as ProjectState), []);
  });
});
