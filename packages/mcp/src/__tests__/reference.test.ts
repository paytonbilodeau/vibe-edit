import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, createContext, resolvePaths } from "@vibe-edit/server";
import type { VibeApi } from "../client.js";
import { toolContent } from "../media.js";
import { TOOLS } from "../tools.js";

const name = "vibe_study_reference";

function localApi(app: ReturnType<typeof createApp>): VibeApi {
  return {
    async request<T>(method: string, url: string, body: unknown): Promise<T> {
      const res = await app.request(url, { method, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(await res.text());
      return await res.json() as T;
    },
  };
}

test("a reference works through the read router without importing a project or returning a file", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-reference-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ home: path.join(root, "home"), userHome: root });
  const app = createApp(createContext(paths, 0));
  const referencePath = path.join(root, "private name.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=blue:s=36x64:r=8:d=1",
    "-c:v", "mpeg4", referencePath]);
  const api = localApi(app);
  const read = TOOLS.find(tool => tool.name === "vibe_read")!;
  const args = { name, arguments: { referencePath, includeImage: true } };
  const result = await read.handler(api, args);
  const content = await toolContent(api, read.name, args, result);
  assert.deepEqual(content.map(block => block.type), ["text", "image"]);
  const facts = JSON.parse((content[0] as { text: string }).text);
  assert.doesNotMatch(JSON.stringify(facts), /private name|sheetJpegBase64/);
  assert.equal(facts.displayAspect, 0.5625);
  assert.equal(facts.windows[0].sound.status, "no_track");
  assert.equal(facts.pacing.candidateCount, 0);
  assert.equal(existsSync(paths.projectsDir), false);
});

test("all MCP entry points suppress unsolicited or malformed encoded bytes", async () => {
  const api = { async request() { throw new Error("No API call needed"); } };
  const result = { durationSec: 1, sheetJpegBase64: "/9j/AA==" };
  for (const tool of [name, "vibe_read", "vibe_call"]) {
    for (const includeImage of [undefined, false, true]) {
      const args = tool === name ? { includeImage } : { name, arguments: { includeImage } };
      const content = await toolContent(api, tool, args, result);
      assert.equal(content.length, 1);
      assert.doesNotMatch(JSON.stringify(content), /sheetJpegBase64|9j/);
    }
  }
});

test("the editable example round-trips through the existing style tools in a fresh library", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-ref-style-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths({ home: path.join(root, "home"), userHome: root });
  const recipe = readFileSync(path.join(paths.skillsDir, "vibe-edit-style-lock", "SKILL.md"), "utf8");
  const style = JSON.parse(recipe.split("```json")[1].split("```")[0]);
  const api = localApi(createApp(createContext(paths, 0)));
  const save = TOOLS.find(tool => tool.name === "vibe_save_style_pack")!;
  const list = TOOLS.find(tool => tool.name === "vibe_list_motion_library")!;
  const saved = await save.handler(api, { style }) as { folderPath: string };
  const fresh = localApi(createApp(createContext(paths, 0)));
  const { styles } = await list.handler(fresh, { kind: "styles" }) as { styles: { id: string }[] };
  assert.deepEqual(styles.find(s => s.id === style.id), style);
  assert.equal(saved.folderPath, path.join(paths.stylesDir, style.id));
  assert.deepEqual(JSON.parse(readFileSync(path.join(saved.folderPath, "style-tokens.json"), "utf8")), style);
  assert.ok(readFileSync(path.join(saved.folderPath, "SKILL.md"), "utf8").includes(style.neverList[0]));
});
