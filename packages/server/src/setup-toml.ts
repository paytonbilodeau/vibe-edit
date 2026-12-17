/**
 * A strict TOML 1.0 reader for AI client config files. It returns the parsed value plus the position of every
 * table header and key/value line, so an edit can replace one value in place and then prove, by parsing the
 * result again, that nothing else changed. Errors name the line, never a value from the file.
 */

export class TomlError extends Error {}

/** A date or time value, kept as written. */
export class TomlDate {
  constructor(readonly raw: string) {}
}

export type TomlTable = { [key: string]: unknown };

export interface TomlHeader {
  path: string[];
  array: boolean;
  /** Offset of `[` and the offset just past the end of the header line (newline included). */
  start: number;
  end: number;
}

export interface TomlPair {
  /** The header in effect, or null at the top of the file. */
  header: TomlHeader | null;
  key: string[];
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  /** Offset just past the end of the line (newline included). */
  lineEnd: number;
}

export interface TomlDoc {
  value: TomlTable;
  headers: TomlHeader[];
  pairs: TomlPair[];
}

type Kind = "implicit" | "header" | "dotted" | "inline" | "arrayItem";

const BARE = /^[A-Za-z0-9_-]+/;
const DATE = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)/;
const FLOAT_OR_INT = /^[+-]?(?:\d(?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/;

/**
 * Why a date or time that has the right shape cannot exist (month 13, February 30, 25:66:66, offset +24:00), or
 * null when it is a real date and time. Seconds go up to 59, as in Python's reader.
 */
export function impossibleDate(raw: string): string | null {
  let rest = raw;
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (d) {
    const [y, mo, day] = [Number(d[1]), Number(d[2]), Number(d[3])];
    if (mo < 1 || mo > 12) return "month out of range";
    const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
    if (day < 1 || day > days) return "day out of range";
    rest = raw.slice(10).replace(/^[Tt ]/, "");
  }
  if (!rest) return null;
  const t = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))?$/.exec(rest);
  if (!t) return "bad time";
  if (Number(t[1]) > 23 || Number(t[2]) > 59 || Number(t[3]) > 59) return "time out of range";
  if (t[4] !== undefined && (Number(t[4]) > 23 || Number(t[5]) > 59)) return "time offset out of range";
  return null;
}

export function parseToml(text: string): TomlDoc {
  let i = 0;
  const root: TomlTable = {};
  const kinds = new WeakMap<object, Kind>();
  const tableArrays = new WeakSet<unknown[]>();
  kinds.set(root, "header");
  const headers: TomlHeader[] = [];
  const pairs: TomlPair[] = [];
  let current = root;
  let header: TomlHeader | null = null;

  const line = () => text.slice(0, i).split("\n").length;
  const fail = (msg: string): never => {
    throw new TomlError(`line ${line()}: ${msg}`);
  };
  const ws = () => {
    while (text[i] === " " || text[i] === "\t") i++;
  };
  const isNewline = () => text[i] === "\n" || (text[i] === "\r" && text[i + 1] === "\n");
  const comment = () => {
    if (text[i] !== "#") return;
    while (i < text.length && !isNewline()) {
      const c = text.charCodeAt(i);
      if ((c < 0x20 && c !== 0x09) || c === 0x7f) fail("control character in a comment");
      i++;
    }
  };
  /** Rest of the line after a statement: spaces, an optional comment, then a newline or the end. */
  const endOfLine = () => {
    ws();
    comment();
    if (i >= text.length) return;
    if (!isNewline()) fail("expected the end of the line");
    i += text[i] === "\r" ? 2 : 1;
  };
  /** Spaces, newlines and comments inside arrays and inline tables. */
  const gap = () => {
    for (;;) {
      ws();
      if (text[i] === "#") comment();
      else if (isNewline()) i += text[i] === "\r" ? 2 : 1;
      else return;
    }
  };

  const escape = (): string => {
    const c = text[i++];
    const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    if (c in simple) return simple[c];
    if (c === "u" || c === "U") {
      const n = c === "u" ? 4 : 8;
      const hex = text.slice(i, i + n);
      if (!new RegExp(`^[0-9A-Fa-f]{${n}}$`).test(hex)) fail("bad unicode escape");
      i += n;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail("bad unicode escape");
      return String.fromCodePoint(cp);
    }
    return fail("unknown escape");
  };
  const control = (allowNewline: boolean) => {
    const c = text.charCodeAt(i);
    if (c === 0x09) return;
    if (allowNewline && (c === 0x0a || (c === 0x0d && text[i + 1] === "\n"))) return;
    if (c < 0x20 || c === 0x7f) fail("control character in a string");
  };

  const basicString = (): string => {
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length || isNewline() || text[i] === "\r") fail("unclosed string");
      const c = text[i];
      if (c === '"') {
        i++;
        return out;
      }
      if (c === "\\") {
        i++;
        out += escape();
        continue;
      }
      control(false);
      out += c;
      i++;
    }
  };
  const literalString = (): string => {
    i++;
    const start = i;
    for (;;) {
      if (i >= text.length || isNewline() || text[i] === "\r") fail("unclosed string");
      if (text[i] === "'") break;
      control(false);
      i++;
    }
    return text.slice(start, i++);
  };
  const multiline = (quote: '"' | "'"): string => {
    const delim = quote.repeat(3);
    i += 3;
    if (isNewline()) i += text[i] === "\r" ? 2 : 1;
    let out = "";
    for (;;) {
      if (i >= text.length) fail("unclosed multi-line string");
      if (text.startsWith(delim, i)) {
        // Up to two quotes may sit right before the closing delimiter.
        let extra = 0;
        while (extra < 2 && text[i + 3 + extra] === quote) extra++;
        out += quote.repeat(extra);
        i += 3 + extra;
        return out;
      }
      const c = text[i];
      if (quote === '"' && c === "\\") {
        let j = i + 1;
        while (text[j] === " " || text[j] === "\t") j++;
        if (text[j] === "\n" || (text[j] === "\r" && text[j + 1] === "\n")) {
          // A line-ending backslash trims the newline and the spaces that follow.
          i = j;
          while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++;
          continue;
        }
        i++;
        out += escape();
        continue;
      }
      control(true);
      out += c;
      i++;
    }
  };

  const keyPart = (): string => {
    if (text[i] === '"') {
      if (text.startsWith('"""', i)) fail("a key cannot be a multi-line string");
      return basicString();
    }
    if (text[i] === "'") {
      if (text.startsWith("'''", i)) fail("a key cannot be a multi-line string");
      return literalString();
    }
    const m = BARE.exec(text.slice(i, i + 256));
    if (!m) return fail("expected a key");
    i += m[0].length;
    return m[0];
  };
  const key = (): string[] => {
    const parts = [keyPart()];
    for (;;) {
      ws();
      if (text[i] !== ".") return parts;
      i++;
      ws();
      parts.push(keyPart());
    }
  };

  const isTable = (v: unknown): v is TomlTable =>
    typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof TomlDate);

  const freeze = (v: unknown) => {
    if (isTable(v)) {
      kinds.set(v, "inline");
      for (const x of Object.values(v)) freeze(x);
    } else if (Array.isArray(v)) for (const x of v) freeze(x);
  };

  const inlineTable = (): TomlTable => {
    i++;
    const t: TomlTable = {};
    kinds.set(t, "dotted");
    gap();
    if (text[i] === "}") {
      i++;
      freeze(t);
      return t;
    }
    for (;;) {
      gap();
      const k = key();
      ws();
      if (text[i] !== "=") fail("expected '='");
      i++;
      ws();
      assign(t, k, value());
      gap();
      if (text[i] === ",") {
        i++;
        gap();
        if (text[i] === "}") break;
        continue;
      }
      if (text[i] === "}") break;
      fail("expected ',' or '}'");
    }
    i++;
    freeze(t);
    return t;
  };

  const array = (): unknown[] => {
    i++;
    const out: unknown[] = [];
    for (;;) {
      gap();
      if (text[i] === "]") break;
      out.push(value());
      gap();
      if (text[i] === ",") {
        i++;
        continue;
      }
      gap();
      if (text[i] !== "]") fail("expected ',' or ']'");
    }
    i++;
    return out;
  };

  const number = (raw: string): number => {
    const s = raw.replace(/_/g, "");
    if (/^[+-]?(inf|nan)$/.test(s)) return s.endsWith("nan") ? NaN : s.startsWith("-") ? -Infinity : Infinity;
    if (/^0x/.test(s)) return parseInt(s.slice(2), 16);
    if (/^0o/.test(s)) return parseInt(s.slice(2), 8);
    if (/^0b/.test(s)) return parseInt(s.slice(2), 2);
    if (/^[+-]?0\d/.test(s)) fail("leading zero in a number");
    return Number(s);
  };

  function value(): unknown {
    const c = text[i];
    if (c === '"') return text.startsWith('"""', i) ? multiline('"') : basicString();
    if (c === "'") return text.startsWith("'''", i) ? multiline("'") : literalString();
    if (c === "[") return array();
    if (c === "{") return inlineTable();
    const rest = text.slice(i, i + 64);
    if (/^true(?![A-Za-z0-9_-])/.test(rest)) {
      i += 4;
      return true;
    }
    if (/^false(?![A-Za-z0-9_-])/.test(rest)) {
      i += 5;
      return false;
    }
    const date = DATE.exec(rest);
    if (date) {
      const bad = impossibleDate(date[0]);
      if (bad) fail(bad);
      i += date[0].length;
      return new TomlDate(date[0]);
    }
    const special = /^(?:[+-]?(?:inf|nan)|0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)/.exec(rest);
    const m = special ?? FLOAT_OR_INT.exec(rest);
    if (!m) return fail("expected a value");
    i += m[0].length;
    if (/^[A-Za-z0-9_.:-]/.test(text[i] ?? "")) fail("expected a value");
    return number(m[0]);
  }

  function assign(table: TomlTable, k: string[], v: unknown, dottedRoot = false): void {
    let t = table;
    for (const part of k.slice(0, -1)) {
      if (!Object.hasOwn(t, part)) {
        const next: TomlTable = {};
        kinds.set(next, "dotted");
        t[part] = next;
        t = next;
        continue;
      }
      const next = t[part];
      if (!isTable(next)) return fail("a key is defined twice");
      const kind = kinds.get(next);
      if (kind === "inline") fail("an inline table cannot be extended");
      if (dottedRoot && (kind === "header" || kind === "arrayItem")) fail("a table is defined twice");
      t = next;
    }
    const last = k[k.length - 1];
    if (Object.hasOwn(t, last)) fail("a key is defined twice");
    t[last] = v;
  }

  const openHeader = (path: string[], isArray: boolean): TomlTable => {
    let t = root;
    for (let n = 0; n < path.length; n++) {
      const part = path[n];
      const lastPart = n === path.length - 1;
      if (!Object.hasOwn(t, part)) {
        if (lastPart && isArray) {
          const arr: unknown[] = [];
          tableArrays.add(arr);
          const item: TomlTable = {};
          kinds.set(item, "arrayItem");
          arr.push(item);
          t[part] = arr;
          return item;
        }
        const next: TomlTable = {};
        kinds.set(next, lastPart ? "header" : "implicit");
        t[part] = next;
        t = next;
        continue;
      }
      const existing = t[part];
      if (Array.isArray(existing)) {
        if (!tableArrays.has(existing)) fail("a table header names an array value");
        if (lastPart) {
          if (!isArray) fail("a table is defined twice");
          const item: TomlTable = {};
          kinds.set(item, "arrayItem");
          existing.push(item);
          return item;
        }
        t = existing[existing.length - 1] as TomlTable;
        continue;
      }
      if (!isTable(existing)) return fail("a table header names a value");
      const kind = kinds.get(existing);
      if (kind === "inline") fail("an inline table cannot be extended");
      if (lastPart) {
        if (isArray || kind !== "implicit") fail("a table is defined twice");
        kinds.set(existing, "header");
      }
      t = existing;
    }
    return t;
  };

  if (text.charCodeAt(0) === 0xfeff) i = 1;
  while (i < text.length) {
    ws();
    if (i >= text.length) break;
    if (text[i] === "#") {
      comment();
      endOfLine();
      continue;
    }
    if (isNewline()) {
      i += text[i] === "\r" ? 2 : 1;
      continue;
    }
    if (text[i] === "[") {
      const start = i;
      const isArray = text[i + 1] === "[";
      i += isArray ? 2 : 1;
      ws();
      const path = key();
      ws();
      if (isArray ? !text.startsWith("]]", i) : text[i] !== "]") fail("expected ']'");
      i += isArray ? 2 : 1;
      current = openHeader(path, isArray);
      endOfLine();
      header = { path, array: isArray, start, end: i };
      headers.push(header);
      continue;
    }
    const keyStart = i;
    const k = key();
    ws();
    if (text[i] !== "=") fail("expected '='");
    i++;
    ws();
    const valueStart = i;
    const v = value();
    const valueEnd = i;
    assign(current, k, v, true);
    if (isTable(v)) freeze(v);
    endOfLine();
    pairs.push({ header, key: k, keyStart, valueStart, valueEnd, lineEnd: i });
  }
  return { value: root, headers, pairs };
}

/** Deep equality for parsed TOML values. */
export function tomlEqual(a: unknown, b: unknown): boolean {
  if (a instanceof TomlDate || b instanceof TomlDate) return a instanceof TomlDate && b instanceof TomlDate && a.raw === b.raw;
  if (typeof a === "number" && typeof b === "number") return Object.is(a, b) || a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, n) => tomlEqual(x, b[n]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.hasOwn(b as object, k) && tomlEqual((a as TomlTable)[k], (b as TomlTable)[k]));
  }
  return a === b;
}

/** A copy that can be changed without touching the original. */
export function tomlClone<T>(v: T): T {
  if (v instanceof TomlDate) return v;
  if (Array.isArray(v)) return v.map(tomlClone) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tomlClone(x)])) as T;
  return v;
}
