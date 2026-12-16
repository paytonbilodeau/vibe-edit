import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createApp, createContext } from "../app.js";
import { resolvePaths } from "../paths.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-library-cors-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("library files can be read by sandboxed template previews", async () => {
  const paths = resolvePaths({ home: path.join(tmp, ".vibe-edit"), userHome: path.join(tmp, "home") });
  mkdirSync(paths.userHome, { recursive: true });
  const app = createApp(createContext(paths, 4998));
  const res = await app.request("/library/catalog.json", { headers: { Origin: "null" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const catalog = (await res.json()) as unknown;
  assert.ok(catalog && typeof catalog === "object");
  // The open header is for reads only: API writes from another origin stay blocked.
  const write = await app.request("/api/library/styles", {
    method: "POST",
    headers: { Origin: "null", "Content-Type": "application/json" },
    body: "{}",
  });
  assert.notEqual(write.status, 201);
  assert.equal(write.headers.get("access-control-allow-origin"), null);
});
