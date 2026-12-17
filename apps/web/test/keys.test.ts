import { test } from "node:test";
import assert from "node:assert/strict";
import { isTextEntry, shouldIgnoreShortcut } from "../src/keys.ts";

const none = {};

test("shortcuts run after a mouse click on a button", () => {
  for (const key of [" ", "j", "k", "l", "ArrowLeft", "ArrowRight", "\\", "q", "w", "s"])
    assert.equal(shouldIgnoreShortcut(key, none, { tag: "BUTTON", focusVisible: false }), false, key);
  assert.equal(shouldIgnoreShortcut(" ", none, { tag: "A", focusVisible: false }), false);
});

test("a button reached with Tab keeps Space and Enter, the player keeps the letters", () => {
  const tabbed = { tag: "BUTTON", focusVisible: true };
  assert.equal(shouldIgnoreShortcut(" ", none, tabbed), true);
  assert.equal(shouldIgnoreShortcut("Enter", none, tabbed), true);
  assert.equal(shouldIgnoreShortcut("j", none, tabbed), false);
  assert.equal(shouldIgnoreShortcut("ArrowRight", none, tabbed), false);
});

test("typing in a field never fires a shortcut", () => {
  for (const t of [
    { tag: "INPUT", type: "text" },
    { tag: "INPUT", type: "search" },
    { tag: "INPUT", type: "number" },
    { tag: "INPUT", type: "" },
    { tag: "TEXTAREA" },
    { tag: "SELECT" },
    { tag: "DIV", contentEditable: true },
  ]) {
    assert.equal(isTextEntry(t), true, JSON.stringify(t));
    for (const key of [" ", "s", "j", "v", "ArrowLeft"]) assert.equal(shouldIgnoreShortcut(key, none, t), true);
  }
});

test("checkboxes and sliders are not text fields", () => {
  assert.equal(isTextEntry({ tag: "INPUT", type: "checkbox" }), false);
  assert.equal(isTextEntry({ tag: "INPUT", type: "range" }), false);
  assert.equal(shouldIgnoreShortcut(" ", none, { tag: "INPUT", type: "checkbox" }), false);
  assert.equal(shouldIgnoreShortcut(" ", none, { tag: "INPUT", type: "checkbox", focusVisible: true }), true);
  assert.equal(shouldIgnoreShortcut("ArrowLeft", none, { tag: "INPUT", type: "range", focusVisible: true }), true);
  assert.equal(shouldIgnoreShortcut(" ", none, { tag: "INPUT", type: "range", focusVisible: true }), false);
});

test("modifier keys and open dialogs block shortcuts", () => {
  assert.equal(shouldIgnoreShortcut("s", { meta: true }, null), true);
  assert.equal(shouldIgnoreShortcut("s", { ctrl: true }, null), true);
  assert.equal(shouldIgnoreShortcut(" ", none, { tag: "BUTTON", inDialog: true }), true);
  assert.equal(shouldIgnoreShortcut(" ", none, null), false);
});
