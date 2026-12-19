import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createContext } from "../app.js";
import { resolvePaths } from "../paths.js";
import { firstCut } from "../workflows.js";

test("first cut reports why it used sound alone in the job result", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-cut-cache-"));
  const env = { ...process.env };
  try {
    process.env.VIBE_EDIT_TRANSCRIBER = "whisper-cli";
    delete process.env.VIBE_WHISPER_CPP_MODEL;
    const file = path.join(home, "tone.wav");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=1,adelay=500,apad=pad_dur=0.5", file]);
    const ctx = createContext(resolvePaths({ home, userHome: home }), 4322);
    const { id } = await ctx.store.create({ name: "Test", sourceVideoPath: file });
    const job = ctx.jobs.start(id, "first_cut", j => firstCut(ctx, id, j));
    const done = await ctx.jobs.wait(job.id);
    assert.equal(done.status, "succeeded", done.error);
    assert.ok(readdirSync(path.join(home, "cache", "cuts")).some(name => name.startsWith("levels-")));
    const result = done.result as Record<string, unknown>;
    assert.equal(result.transcriber, "acoustic");
    assert.equal(result.transcriptCached, false);
    assert.match(String(result.transcriberReason), /VIBE_WHISPER_CPP_MODEL/);
  } finally {
    process.env = env;
    rmSync(home, { recursive: true, force: true });
  }
});
