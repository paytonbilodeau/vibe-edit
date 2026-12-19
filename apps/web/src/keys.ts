/**
 * Keyboard rules for the Studio player shortcuts.
 *
 * Shortcuts never fire while the user types in a text field. A button or link that was
 * clicked with the mouse gives focus back to the page, so Space, J, K, L and the arrows
 * keep driving the player. A control reached with Tab keeps Space and Enter for itself.
 */

/** Input types that take typed text. Checkboxes, radios, ranges and buttons do not. */
const TEXT_INPUTS = new Set([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "password",
  "number",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

/** The parts of a focused element that decide whether a shortcut may run. */
export interface KeyTarget {
  tag: string;
  type?: string;
  contentEditable?: boolean;
  /** True when the element was reached with the keyboard (it shows a focus ring). */
  focusVisible?: boolean;
  inDialog?: boolean;
}

export function isTextEntry(t: KeyTarget | null): boolean {
  if (!t) return false;
  if (t.contentEditable) return true;
  const tag = t.tag.toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") return TEXT_INPUTS.has((t.type || "").toLowerCase());
  return false;
}

const ACTIVATES = new Set(["button", "a", "summary"]);

/** Should a global shortcut ignore this key press? */
export function shouldIgnoreShortcut(
  key: string,
  mods: { meta?: boolean; ctrl?: boolean; alt?: boolean },
  t: KeyTarget | null,
): boolean {
  if (mods.meta || mods.ctrl || mods.alt) return true;
  if (!t) return false;
  if (t.inDialog) return true;
  if (isTextEntry(t)) return true;
  const tag = t.tag.toLowerCase();
  // A range input owns the arrow keys only while it has a keyboard focus ring.
  if (tag === "input" && (t.type || "").toLowerCase() === "range")
    return !!t.focusVisible && key.startsWith("Arrow");
  // Space and Enter activate a control the user tabbed to.
  const activator = ACTIVATES.has(tag) || (tag === "input" && ["checkbox", "radio"].includes((t.type || "").toLowerCase()));
  if (activator && t.focusVisible && (key === " " || key === "Enter")) return true;
  return false;
}

/** Describe a DOM event target for the rules above. */
export function keyTarget(node: EventTarget | null): KeyTarget | null {
  if (typeof HTMLElement === "undefined" || !(node instanceof HTMLElement)) return null;
  const control = (node.closest("input,textarea,select,button,a,summary,[contenteditable=true],[contenteditable='']") as HTMLElement | null) ?? node;
  let focusVisible = false;
  try {
    focusVisible = control.matches(":focus-visible");
  } catch {
    focusVisible = false;
  }
  return {
    tag: control.tagName,
    type: control instanceof HTMLInputElement ? control.type : undefined,
    contentEditable: control.isContentEditable,
    focusVisible,
    inDialog: !!node.closest("dialog[open]"),
  };
}

/** True while typing in a text field: no shortcut letter may fire. */
export function typingIn(node: EventTarget | null): boolean {
  return isTextEntry(keyTarget(node));
}

/** One check for every global shortcut handler in the Studio. */
export function ignoreShortcut(e: KeyboardEvent): boolean {
  if (typeof document !== "undefined" && document.querySelector("dialog[open]")) return true;
  return shouldIgnoreShortcut(e.key, { meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey }, keyTarget(e.target));
}

export type PlayerAction = "toggle" | "prevFrame" | "nextFrame" | "backSec" | "pause" | "play" | "flipRaw";

const PLAYER_CODES: Record<string, PlayerAction> = {
  Space: "toggle",
  ArrowLeft: "prevFrame",
  ArrowRight: "nextFrame",
  KeyJ: "backSec",
  KeyK: "pause",
  KeyL: "play",
  Backslash: "flipRaw",
};

const PLAYER_KEYS: Record<string, PlayerAction> = {
  " ": "toggle",
  ArrowLeft: "prevFrame",
  ArrowRight: "nextFrame",
  j: "backSec",
  J: "backSec",
  k: "pause",
  K: "pause",
  l: "play",
  L: "play",
  "\\": "flipRaw",
};

/** Resolve a player shortcut, falling back to physical key codes only for non-ASCII keyboard layouts. */
export function playerAction(e: Pick<KeyboardEvent, "key" | "code">): PlayerAction | null {
  if (e.key in PLAYER_KEYS) return PLAYER_KEYS[e.key];
  if (e.code && !/^[\x20-\x7e]$/.test(e.key)) return PLAYER_CODES[e.code] ?? null;
  return null;
}

/**
 * After a mouse click on a button, link, checkbox or slider, hand focus back to the page so
 * the next Space or J goes to the player instead of clicking the same control again.
 * Keyboard clicks (detail 0) keep focus where it is.
 */
export function installPointerFocusRelease(win: Window = window): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.detail === 0) return;
    const target = e.target instanceof Element ? e.target : null;
    const control = target?.closest(
      "button, a, summary, input[type=checkbox], input[type=radio], input[type=range]",
    ) as HTMLElement | null;
    if (!control || control.closest("dialog[open]")) return;
    // Let the click handler run first; it may move focus on purpose (a chip focuses the note box).
    setTimeout(() => {
      if (win.document.activeElement === control) control.blur();
    }, 0);
  };
  // A menu picked with the mouse also lets go once a value is chosen. Arrow keys on a
  // select reached with Tab keep focus, so keyboard users can keep browsing options.
  let pointerSelect: Element | null = null;
  const onPointerDown = (e: PointerEvent) => {
    pointerSelect = e.target instanceof Element ? e.target.closest("select") : null;
  };
  const onChange = (e: Event) => {
    const el = e.target;
    if (!(el instanceof HTMLSelectElement) || el !== pointerSelect || el.closest("dialog[open]")) return;
    pointerSelect = null;
    setTimeout(() => {
      if (win.document.activeElement === el) el.blur();
    }, 0);
  };
  win.addEventListener("click", onClick, true);
  win.addEventListener("pointerdown", onPointerDown, true);
  win.addEventListener("change", onChange, true);
  return () => {
    win.removeEventListener("click", onClick, true);
    win.removeEventListener("pointerdown", onPointerDown, true);
    win.removeEventListener("change", onChange, true);
  };
}
