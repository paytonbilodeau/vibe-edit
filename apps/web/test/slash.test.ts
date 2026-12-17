import { test } from "node:test";
import assert from "node:assert/strict";
import { SLASH_SKILLS, applySkill, filterSkills, noteToQueue, slashToken } from "../src/slash.ts";

test("a bare slash shows the six core skills", () => {
  const list = filterSkills("");
  assert.equal(list.length, 6);
  assert.deepEqual(list.map((s) => s.label), ["Tighten this part", "Fix the words", "Add captions", "Make a short", "Match color", "Punch in"]);
});

test("typing filters the list and reaches the other skills only by search", () => {
  assert.deepEqual(filterSkills("pu").map((s) => s.cmd), ["/punch-in"]);
  assert.deepEqual(filterSkills("cap").map((s) => s.cmd), ["/captions"]);
  assert.ok(filterSkills("music").some((s) => s.cmd === "/music-under-speech"));
  assert.ok(!filterSkills("").some((s) => s.cmd === "/music-under-speech"));
  assert.deepEqual(filterSkills("zzz"), []);
});

test("the slash token is found at the start or after a space, not inside a word", () => {
  assert.deepEqual(slashToken("/pu"), { start: 0, end: 3, query: "pu" });
  assert.deepEqual(slashToken("cut this /ti"), { start: 9, end: 12, query: "ti" });
  assert.equal(slashToken("and/or"), null);
  assert.equal(slashToken("no slash"), null);
  assert.deepEqual(slashToken("/"), { start: 0, end: 1, query: "" });
});

test("picking a skill replaces the half-typed word and puts the caret after it", () => {
  const skill = SLASH_SKILLS.find((s) => s.cmd === "/punch-in")!;
  const tok = slashToken("here /pu")!;
  assert.deepEqual(applySkill("here /pu", tok, skill), { text: "here /punch-in ", caret: 15 });
  const mid = slashToken("/pu please", 3)!;
  assert.deepEqual(applySkill("/pu please", mid, skill), { text: "/punch-in please", caret: 10 });
});

test("Enter never queues a half-typed command", () => {
  assert.equal(noteToQueue("/pu"), null);
  assert.equal(noteToQueue("  "), null);
  assert.equal(noteToQueue("/punch-in"), "/punch-in Punch in on the speaker for this line.");
  assert.equal(noteToQueue("/punch-in slower"), "/punch-in slower");
  assert.equal(noteToQueue("Cut the pause"), "Cut the pause");
});
