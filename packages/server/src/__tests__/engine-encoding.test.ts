import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runEngine } from "../engine.js";
import { resolvePaths } from "../paths.js";

const TEXT = "Café déjà vu, “curly” quotes, 你好 and 🎬 done";

/** A locale whose codec is not UTF-8, as on a Windows machine with a legacy code page. */
const LEGACY_LOCALE = { LC_ALL: "en_US.ISO8859-1", LC_CTYPE: "en_US.ISO8859-1", LANG: "en_US.ISO8859-1", PYTHONCOERCECLOCALE: "0" };

/**
 * An engine that reads and writes text files the way the real ones do (no encoding given), and
 * prints its result and a log line in two pipe writes that split a multi-byte character.
 */
const ECHO_ENGINE = `
import json, sys, time
src, out = sys.argv[1], sys.argv[2]
with open(src) as f:
    data = json.load(f)
with open(out, "w") as f:
    f.write(data["text"])

def split_write(stream, text):
    raw = text.encode("utf-8")
    cut = next(i for i, b in enumerate(raw) if 0x80 <= b <= 0xBF)
    stream.buffer.write(raw[:cut]); stream.flush(); time.sleep(0.15)
    stream.buffer.write(raw[cut:] + b"\\n"); stream.flush()

split_write(sys.stderr, "LOG " + data["text"])
split_write(sys.stdout, json.dumps({"text": data["text"], "utf8Mode": sys.flags.utf8_mode}, ensure_ascii=False))
`;

test("accented text and emoji round-trip through an engine call on a legacy locale", async (t) => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "vibe-encoding-"));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const paths = resolvePaths({ repoRoot, home: repoRoot, userHome: repoRoot });
  mkdirSync(paths.engineDir);
  writeFileSync(path.join(paths.engineDir, "__init__.py"), "");
  writeFileSync(path.join(paths.engineDir, "echo.py"), ECHO_ENGINE);
  const src = path.join(repoRoot, "in.json");
  const out = path.join(repoRoot, "out.srt");
  writeFileSync(src, JSON.stringify({ text: TEXT }));
  const lines: string[] = [];
  const res = await runEngine<{ text: string; utf8Mode: number }>(paths, "echo", [src, out], (line) => lines.push(line), LEGACY_LOCALE);
  assert.equal(res.utf8Mode, 1, "the engine must run in UTF-8 mode");
  assert.equal(res.text, TEXT, "the JSON result keeps every character, also one split across two chunks");
  assert.equal(readFileSync(out, "utf8"), TEXT, "a text file the engine writes is UTF-8");
  assert.deepEqual(lines, [`LOG ${TEXT}`], "a log line split inside a character arrives whole");
});

test("the real transcript check returns accented words and emoji unchanged", async () => {
  const paths = resolvePaths();
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-encoding-real-"));
  try {
    const wordsFile = path.join(dir, "words.json");
    // A hidden character makes the check report each word back, so its text can be compared.
    const words = [
      { word: "Café\u200b", start: 0, end: 0.4 },
      { word: "“déjà”\u200b", start: 0.5, end: 0.9 },
      { word: "🎬你好\u200b", start: 1, end: 1.4 },
    ];
    writeFileSync(wordsFile, JSON.stringify({ words }));
    const res = await runEngine<{ issues: { index: number; word: string }[] }>(paths, "captions", ["check", "--words", wordsFile], undefined, LEGACY_LOCALE);
    const reported = new Map(res.issues.map((i) => [i.index, i.word]));
    for (const [i, w] of words.entries()) assert.equal(reported.get(i), w.word, `word ${i} came back changed`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
