import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";

test("project creation selects a track or aligns a microphone and preserves both inputs", async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "speech-source-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = createApp(createContext(resolvePaths({ home, userHome: home }), 4322));
  const camera = path.join(home, "camera.mov");
  const mic = path.join(home, "mic.wav");
  const other = path.join(home, "other.wav");
  const ff = (...args: string[]) => execFileSync("ffmpeg", ["-loglevel", "error", ...args]);
  ff("-f", "lavfi", "-i", "color=size=128x96:rate=30:d=9", "-f", "lavfi", "-i",
    "anoisesrc=r=48000:d=9:seed=42,volume='0.3+0.25*sin(2*t*t)':eval=frame",
    "-f", "lavfi", "-i", "sine=frequency=500:duration=9", "-map", "0:v", "-map", "1:a", "-map", "2:a",
    "-c:v", "mpeg4", "-c:a", "pcm_s16le", camera);
  ff("-i", camera, "-map", "0:a:0", "-af", "adelay=370", mic);
  ff("-f", "lavfi", "-i", "anoisesrc=d=9:seed=7", other);
  const hashes = () => [camera, mic, other].map(f => createHash("sha256").update(readFileSync(f)).digest("hex"));
  const before = hashes();
  const create = (options: object) => app.request("/api/projects", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Camera", sourceVideoPath: camera, ...options }),
  });
  const response = await create({ audioPath: mic });
  assert.equal(response.status, 201, await response.clone().text());
  const { project } = await response.json();
  assert.ok(existsSync(project.audioSync.cameraPath));
  assert.ok(Math.abs(project.audioSync.offsetSec + .37) < .005);
  assert.ok(project.audioSync.confidence > .7);
  const samples = (file: string, track = 0) => {
    const raw = ff("-i", file, "-map", "0:a:" + track, "-ar", "4000", "-t", "2", "-f", "s16le", "-");
    return new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  };
  const ref = samples(camera), aligned = samples(project.sourceVideoPath);
  let best = -Infinity, lag = 0;
  for (let d = -100; d <= 100; d++) {
    let dot = 0;
    for (let i = 100; i < 7900; i++) dot += ref[i]*aligned[i+d];
    if (dot > best) { best = dot; lag = d; }
  }
  assert.ok(Math.abs(lag) <= 20, String(lag));
  const second = await create({ audioTrack: 1 });
  assert.equal(second.status, 201, await second.clone().text());
  const selected = samples((await second.json()).project.sourceVideoPath);
  const tone = samples(camera, 1);
  assert.ok(selected.reduce((sum, v, i) => sum + Math.abs(v-tone[i]), 0)/selected.length < 300);
  assert.equal((await create({ audioTrack: 2 })).status, 400);
  assert.equal((await create({ audioPath: other })).status, 400);
  assert.deepEqual(hashes(), before);
});
