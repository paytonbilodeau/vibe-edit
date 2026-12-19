import { test } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

test("transcribe prints the same words it writes", t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "speech-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const wav = path.join(home, "voice.wav"), out = path.join(home, "words.json");
  const script = path.join(home, "speech.py");
  writeFileSync(script, 'import sys,json\nprint(json.dumps(dict(language=sys.argv[1],words=[dict(text="hola",start=.2,end=.5)])))');
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=1", wav]);
  const result = execFileSync(process.execPath, [fileURLToPath(new URL("../cli.js", import.meta.url)),
    "transcribe", wav, "--language", "es", "--out", out], {
    env: { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_TRANSCRIBER: "command",
      VIBE_EDIT_TRANSCRIBER_COMMAND: `python3 "${script.replaceAll("\\", "/")}" {language}` },
  });
  const data = JSON.parse(result.toString());
  assert.deepEqual(data, JSON.parse(readFileSync(out, "utf8")));
  assert.equal(data.language, "es");
  assert.equal(data.words[0].word, "hola");
});
