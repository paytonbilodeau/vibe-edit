/**
 * Surgical edits to AI client config files. Only the one server entry Vibe Edit owns changes:
 * comments, key order, formatting and every other server stay exactly as they were.
 *
 * JSON files may be JSONC (comments, trailing commas). TOML edits cover the `[mcp_servers.<name>]`
 * table form used by Codex and Grok Build.
 */

import { parseToml, TomlDate, tomlClone, tomlEqual, TomlError, type TomlDoc, type TomlTable } from "./setup-toml.js";

export { TomlError };

// ------------------------------------------------------------------------------------- JSONC

export type JsonNode =
  | { type: "object"; start: number; end: number; members: JsonMember[] }
  | { type: "array"; start: number; end: number; items: JsonNode[] }
  | { type: "value"; start: number; end: number; value: unknown };

export interface JsonMember {
  key: string;
  keyStart: number;
  value: JsonNode;
}

export class JsoncError extends Error {}

/** Parse JSONC into a span tree. Throws JsoncError with an offset on bad input. */
export function parseJsonc(text: string): JsonNode {
  let i = 0;
  const fail = (msg: string): never => {
    throw new JsoncError(`${msg} at offset ${i}`);
  };
  const skip = () => {
    for (;;) {
      const c = text[i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "﻿") i++;
      else if (c === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (c === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2);
        if (close < 0) fail("unclosed comment");
        i = close + 2;
      } else return;
    }
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === "\\") i++;
      if (text[i] === "\n") fail("newline in string");
      i++;
    }
    if (text[i] !== '"') fail("unclosed string");
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): JsonNode => {
    skip();
    const start = i;
    const c = text[i];
    if (c === "{") {
      i++;
      const members: JsonMember[] = [];
      skip();
      while (text[i] !== "}") {
        if (text[i] !== '"') fail("expected a key");
        const keyStart = i;
        const key = str();
        skip();
        if (text[i] !== ":") fail("expected ':'");
        i++;
        members.push({ key, keyStart, value: value() });
        skip();
        if (text[i] === ",") {
          i++;
          skip();
        } else if (text[i] !== "}") fail("expected ',' or '}'");
      }
      i++;
      return { type: "object", start, end: i, members };
    }
    if (c === "[") {
      i++;
      const items: JsonNode[] = [];
      skip();
      while (text[i] !== "]") {
        items.push(value());
        skip();
        if (text[i] === ",") {
          i++;
          skip();
        } else if (text[i] !== "]") fail("expected ',' or ']'");
      }
      i++;
      return { type: "array", start, end: i, items };
    }
    if (c === '"') {
      const v = str();
      return { type: "value", start, end: i, value: v };
    }
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 64));
    if (!m) fail("unexpected token");
    i += m![0].length;
    return { type: "value", start, end: i, value: JSON.parse(m![0]) };
  };
  const root = value();
  skip();
  if (i < text.length) fail("unexpected trailing content");
  return root;
}

/** Plain JS value of a node. */
export function nodeValue(node: JsonNode): unknown {
  if (node.type === "value") return node.value;
  if (node.type === "array") return node.items.map(nodeValue);
  const out: Record<string, unknown> = {};
  for (const m of node.members) out[m.key] = nodeValue(m.value);
  return out;
}

export function readJsonc(text: string): unknown {
  return text.trim() ? nodeValue(parseJsonc(text)) : {};
}

function lineIndent(text: string, pos: number): string {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

function indentUnit(text: string): string {
  const m = /\n([ \t]+)"/.exec(text);
  if (!m) return "  ";
  return m[1].startsWith("\t") ? "\t" : m[1].length >= 4 && m[1].length % 4 === 0 ? "    " : "  ";
}

function serialize(value: unknown, indent: string, unit: string): string {
  const raw = JSON.stringify(value, null, unit);
  return raw.split("\n").map((ln, n) => (n === 0 ? ln : indent + ln)).join("\n");
}

/** Indentation used for members of `obj`: its first member's indent, else the brace line plus one unit. */
function memberIndent(text: string, obj: JsonNode & { type: "object" }, unit: string): string {
  const first = obj.members[0];
  if (first) {
    const ind = lineIndent(text, first.keyStart);
    const lineStart = text.lastIndexOf("\n", first.keyStart - 1) + 1;
    if (lineStart + ind.length === first.keyStart) return ind;
  }
  return lineIndent(text, obj.start) + unit;
}

function insertMember(text: string, obj: JsonNode & { type: "object" }, key: string, value: unknown, unit: string): string {
  const ind = memberIndent(text, obj, unit);
  const entry = `${JSON.stringify(key)}: ${serialize(value, ind, unit)}`;
  const last = obj.members[obj.members.length - 1];
  if (!last) {
    const closeIndent = lineIndent(text, obj.start);
    return `${text.slice(0, obj.start + 1)}\n${ind}${entry}\n${closeIndent}${text.slice(obj.start + 1).replace(/^[ \t]*/, "")}`;
  }
  // Is there already a trailing comma after the last member?
  let j = last.value.end;
  let comma = -1;
  while (j < obj.end - 1) {
    const c = text[j];
    if (c === ",") {
      comma = j;
      break;
    }
    if (c === "/" && text[j + 1] === "/") {
      j = text.indexOf("\n", j);
      if (j < 0) break;
    } else if (c === "/" && text[j + 1] === "*") j = text.indexOf("*/", j) + 2;
    else j++;
  }
  if (comma >= 0) return `${text.slice(0, comma + 1)}\n${ind}${entry}${text.slice(comma + 1)}`;
  return `${text.slice(0, last.value.end)},\n${ind}${entry}${text.slice(last.value.end)}`;
}

export interface UpsertResult {
  text: string;
  changed: boolean;
  previous: unknown;
}

/**
 * Set `path` (keys from the root) to `value` in a JSON or JSONC document, creating missing parent
 * objects. Only the target span changes. Returns the old value at that path (undefined if none).
 */
export function upsertJsonc(text: string, keyPath: string[], value: unknown): UpsertResult {
  if (!text.trim()) {
    let v: unknown = value;
    for (let k = keyPath.length - 1; k >= 0; k--) v = { [keyPath[k]]: v };
    return { text: `${JSON.stringify(v, null, 2)}\n`, changed: true, previous: undefined };
  }
  const root = parseJsonc(text);
  if (root.type !== "object") throw new JsoncError("the file is not a JSON object");
  const unit = indentUnit(text);
  let node: JsonNode & { type: "object" } = root;
  for (let depth = 0; depth < keyPath.length; depth++) {
    const key = keyPath[depth];
    const member = node.members.filter((m) => m.key === key).pop();
    const isLeaf = depth === keyPath.length - 1;
    if (!member) {
      let v: unknown = value;
      for (let k = keyPath.length - 1; k > depth; k--) v = { [keyPath[k]]: v };
      return { text: insertMember(text, node, key, v, unit), changed: true, previous: undefined };
    }
    if (isLeaf) {
      const previous = nodeValue(member.value);
      if (JSON.stringify(previous) === JSON.stringify(value)) return { text, changed: false, previous };
      const ind = lineIndent(text, member.keyStart);
      const next = text.slice(0, member.value.start) + serialize(value, ind, unit) + text.slice(member.value.end);
      return { text: next, changed: true, previous };
    }
    if (member.value.type !== "object") {
      throw new JsoncError(`"${keyPath.slice(0, depth + 1).join(".")}" is not an object`);
    }
    node = member.value;
  }
  return { text, changed: false, previous: undefined };
}

/** Value at a key path, or undefined. */
export function getPath(value: unknown, keyPath: string[]): unknown {
  let cur = value;
  for (const k of keyPath) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

// --------------------------------------------------------------------------------------- TOML

const tomlString = (s: string) => JSON.stringify(s);

export interface TomlEntry {
  command: string;
  args: string[];
  /** Extra simple keys to set when the table is created (for example enabled = true). */
  extra?: Record<string, string | boolean>;
}

function tomlValue(v: string | boolean | string[]): string {
  if (Array.isArray(v)) return `[${v.map(tomlString).join(", ")}]`;
  return typeof v === "boolean" ? String(v) : tomlString(v);
}

const isTable = (v: unknown): v is TomlTable =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof TomlDate);

function entryOf(doc: TomlDoc, table: string, name: string): unknown {
  const t = doc.value[table];
  return isTable(t) ? t[name] : undefined;
}

function ownHeader(doc: TomlDoc, table: string, name: string) {
  return doc.headers.find((h) => !h.array && h.path.length === 2 && h.path[0] === table && h.path[1] === name);
}

function pick(entry: unknown): { command?: string; args?: string[]; enabled?: boolean } {
  if (!isTable(entry)) return {};
  const out: { command?: string; args?: string[]; enabled?: boolean } = {};
  if (typeof entry.command === "string") out.command = entry.command;
  if (Array.isArray(entry.args) && entry.args.every((a) => typeof a === "string")) out.args = entry.args as string[];
  if (typeof entry.enabled === "boolean") out.enabled = entry.enabled;
  return out;
}

/** `command`, `args` and `enabled` of `[table.name]`, or null when there is no entry. Throws TomlError on invalid TOML. */
export function readTomlEntry(text: string, table: string, name: string): { command?: string; args?: string[]; enabled?: boolean } | null {
  const entry = entryOf(parseToml(text), table, name);
  return entry === undefined ? null : pick(entry);
}

/**
 * Create or update `[table.name]` with command and args. Only those values change, in place: other keys in the
 * table (env subtables, timeouts), comments and every other table stay byte for byte. A disabled entry is switched
 * back on. The result is parsed again and compared with the original; any other difference, an invalid file or a
 * form this editor does not change (an inline or dotted entry) throws TomlError and nothing should be written.
 */
export function upsertTomlTable(text: string, table: string, name: string, entry: TomlEntry): UpsertResult {
  const doc = parseToml(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const current = entryOf(doc, table, name);
  const previous = current === undefined ? null : pick(current);
  let next: string;
  if (current === undefined) {
    const parent = doc.value[table];
    if (parent !== undefined && !isTable(parent)) throw new TomlError(`${table} is not a table, so ${name} cannot be added`);
    const n = /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name);
    const block = [`[${table}.${n}]`, `command = ${tomlValue(entry.command)}`, `args = ${tomlValue(entry.args)}`,
      ...Object.entries(entry.extra ?? {}).map(([k, v]) => `${k} = ${tomlValue(v)}`)];
    const body = text.replace(/\s+$/, "");
    next = `${body}${body ? `${eol}${eol}` : ""}${block.join(eol)}${eol}`;
  } else {
    const header = ownHeader(doc, table, name);
    if (!header || !isTable(current)) {
      throw new TomlError(`${name} is defined inline or with dotted keys, which this editor cannot change`);
    }
    if (("command" in current && typeof current.command !== "string") || ("args" in current && !Array.isArray(current.args))) {
      throw new TomlError(`${name} has a command or args this editor cannot change`);
    }
    const own = doc.pairs.filter((p) => p.header === header && p.key.length === 1);
    const find = (k: string) => own.find((p) => p.key[0] === k);
    const edits: Array<{ start: number; end: number; text: string }> = [];
    const insert: string[] = [];
    const set = (k: "command" | "args", want: string | string[]) => {
      const pair = find(k);
      if (!pair) insert.push(`${k} = ${tomlValue(want)}`);
      else if (!tomlEqual(current[k], want)) edits.push({ start: pair.valueStart, end: pair.valueEnd, text: tomlValue(want) });
    };
    set("command", entry.command);
    set("args", entry.args);
    const enabled = find("enabled");
    if (enabled && current.enabled !== true) edits.push({ start: enabled.valueStart, end: enabled.valueEnd, text: "true" });
    if (insert.length) {
      const lead = text.slice(0, header.end).endsWith("\n") ? "" : eol;
      edits.push({ start: header.end, end: header.end, text: `${lead}${insert.join(eol)}${eol}` });
    }
    if (!edits.length) return { text, changed: false, previous };
    next = text;
    for (const e of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, e.start) + e.text + next.slice(e.end);
  }
  // Prove that only our values changed.
  let check: TomlDoc;
  try {
    check = parseToml(next);
  } catch (err) {
    throw new TomlError(`the edited file would not be valid TOML (${(err as Error).message})`);
  }
  const expected = tomlClone(doc.value);
  const parent = (expected[table] ??= {}) as TomlTable;
  const ours = (parent[name] ??= {}) as TomlTable;
  ours.command = entry.command;
  ours.args = [...entry.args];
  if (current === undefined) for (const [k, v] of Object.entries(entry.extra ?? {})) ours[k] = v;
  else if ("enabled" in ours) ours.enabled = true;
  if (!tomlEqual(check.value, expected)) throw new TomlError("the edit would change other settings");
  return { text: next, changed: true, previous };
}

/** True when `[table]` holds `name` in a form other than its own `[table.name]` table (inline or dotted keys). */
export function hasInlineTomlEntry(text: string, table: string, name: string): boolean {
  let doc: TomlDoc;
  try {
    doc = parseToml(text);
  } catch {
    return false;
  }
  return entryOf(doc, table, name) !== undefined && !ownHeader(doc, table, name);
}
