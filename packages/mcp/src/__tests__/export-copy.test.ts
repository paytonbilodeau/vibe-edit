import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createContext, resolvePaths } from "@vibe-edit/server";

test("the export command and direct tool make mono copies with the original frame rate", async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-copy-"));
  try {
    const paths = resolvePaths({ home, userHome: home });
    const { store } = createContext(paths);
    const filePath = path.join(home, "source.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=24000/1001:d=1",
      "-f", "lavfi", "-i", "sine=f=440:d=1", "-ac", "2", "-c:v", "libx264", "-c:a", "aac", filePath]);
    const { id } = await store.create({ name: "Copy", sourceVideoPath: filePath });
    await store.addVersion(id, { filePath, stage: "first_cut", title: "First cut" });
    for (const preset of ["review", "phone"]) {
      const args = preset === "review" ? ["export", id, "--preset", preset]
        : ["tool", "vibe_export_deliverable", JSON.stringify({ projectId: id, format: "mp4", preset })];
      const { job } = JSON.parse(execFileSync(process.execPath, [paths.cliPath, ...args], { encoding: "utf8",
        env: { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_URL: "http://127.0.0.1:4398" } }));
      const r = job.result;
      assert.equal(job.status, "succeeded");
      assert.equal(r.preset, preset);
      assert.equal(r.qaScope, "original");
      assert.ok(r.qa);
      assert.ok(r.outputPath.endsWith(`-${preset}.mp4`));
      const { streams } = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-of", "json", "-show_streams", r.outputPath], { encoding: "utf8" }));
      const [video, audio] = streams;
      assert.equal(video.codec_name, "h264");
      assert.equal(video.avg_frame_rate, "24000/1001");
      assert.equal(video.width, preset === "review" ? 720 : 540);
      assert.equal(audio.channels, 1);
      if (preset === "phone") assert.ok(r.sizeBytes > 0 && r.sizeBytes < 30_000_000);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
