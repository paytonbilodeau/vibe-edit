/**
 * Surgical edits to AI client config files. Only the one server entry Vibe Edit owns changes:
 * comments, key order, formatting and every other server stay exactly as they were.
 *
 * JSON files may be JSONC (comments, trailing commas). TOML edits cover the `[mcp_servers.<name>]`
 * table form used by Codex and Grok Build.
 */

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

function headerRe(table: string, name: string): RegExp {
  const n = name.replace(/[-.]/g, (c) => `\\${c}`);
  return new RegExp(`^\\s*\\[\\s*${table}\\s*\\.\\s*(?:"${n}"|'${n}'|${n})\\s*\\]\\s*(?:#.*)?$`);
}

/** Read `command` and `args` from an existing `[table.name]` block (single or multi-line values). */
export function readTomlEntry(text: string, table: string, name: string): { command?: string; args?: string[]; enabled?: boolean } | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => headerRe(table, name).test(l));
  if (start < 0) return null;
  const out: { command?: string; args?: string[]; enabled?: boolean } = {};
  for (let k = start + 1; k < lines.length && !/^\s*\[/.test(lines[k]); k++) {
    const m = /^\s*(command|args|enabled)\s*=\s*(.*)$/.exec(lines[k]);
    if (!m) continue;
    let raw = m[2];
    if (m[1] === "args") {
      while (!balanced(raw) && k + 1 < lines.length) raw += `\n${lines[++k]}`;
    }
    raw = stripTomlComment(raw);
    try {
      if (m[1] === "command") out.command = JSON.parse(raw.replace(/^'(.*)'$/, (_s, x: string) => JSON.stringify(x)));
      else if (m[1] === "enabled") out.enabled = raw.trim() === "true";
      else out.args = JSON.parse(raw.replace(/,\s*\]/, "]").replace(/'([^']*)'/g, (_s, x: string) => JSON.stringify(x)));
    } catch {
      /* leave unknown */
    }
  }
  return out;
}

function balanced(s: string): boolean {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\" && inStr === '"') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else if (c === "#") break;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
  }
  return depth <= 0;
}

function stripTomlComment(s: string): string {
  let inStr: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\" && inStr === '"') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else if (c === "#") return s.slice(0, i).trim();
  }
  return s.trim();
}

/**
 * Create or update `[table.name]` with command and args. Other keys in the table (env subtables,
 * timeouts) and every other table are kept. A disabled entry is switched back on.
 */
export function upsertTomlTable(text: string, table: string, name: string, entry: TomlEntry): UpsertResult {
  const previous = readTomlEntry(text, table, name);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.length ? text.split(/\r?\n/) : [];
  const start = lines.findIndex((l) => headerRe(table, name).test(l));
  if (start < 0) {
    const n = /^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name);
    const block = [`[${table}.${n}]`, `command = ${tomlValue(entry.command)}`, `args = ${tomlValue(entry.args)}`,
      ...Object.entries(entry.extra ?? {}).map(([k, v]) => `${k} = ${tomlValue(v)}`)];
    const body = text.replace(/\s+$/, "");
    const next = `${body}${body ? `${eol}${eol}` : ""}${block.join(eol)}${eol}`;
    return { text: next, changed: true, previous: null };
  }
  const same = previous?.command === entry.command && JSON.stringify(previous?.args) === JSON.stringify(entry.args) &&
    previous?.enabled !== false;
  if (same) return { text, changed: false, previous };
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const section = lines.slice(start + 1, end);
  const kept: string[] = [];
  for (let k = 0; k < section.length; k++) {
    const m = /^\s*(command|args|enabled)\s*=\s*(.*)$/.exec(section[k]);
    if (!m) {
      kept.push(section[k]);
      continue;
    }
    if (m[1] === "args") {
      let raw = m[2];
      while (!balanced(raw) && k + 1 < section.length) raw += section[++k];
    }
    if (m[1] === "enabled") kept.push(section[k].replace(/=\s*false/, "= true"));
  }
  const fresh = [`command = ${tomlValue(entry.command)}`, `args = ${tomlValue(entry.args)}`];
  const next = [...lines.slice(0, start + 1), ...fresh, ...kept, ...lines.slice(end)];
  return { text: next.join(eol), changed: true, previous };
}

/** True when `[table]` holds an inline `name = { ... }` definition we cannot edit safely. */
export function hasInlineTomlEntry(text: string, table: string, name: string): boolean {
  const lines = text.split(/\r?\n/);
  const n = name.replace(/[-.]/g, (c) => `\\${c}`);
  const dotted = new RegExp(`^\\s*${table}\\s*\\.\\s*(?:"${n}"|${n})\\s*=`);
  if (lines.some((l) => dotted.test(l))) return true;
  const tableStart = lines.findIndex((l) => new RegExp(`^\\s*\\[\\s*${table}\\s*\\]`).test(l));
  if (tableStart < 0) return false;
  const key = new RegExp(`^\\s*(?:"${n}"|${n})\\s*=`);
  for (let k = tableStart + 1; k < lines.length && !/^\s*\[/.test(lines[k]); k++) if (key.test(lines[k])) return true;
  return false;
}

