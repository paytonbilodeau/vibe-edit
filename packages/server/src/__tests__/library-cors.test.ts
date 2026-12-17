import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  const app = createApp(createContext(paths, 4324));
  const res = await app.request("/library/catalog.json", { headers: { Origin: "null" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const catalog = (await res.json()) as unknown;
  assert.ok(catalog && typeof catalog === "object");
  const { styles } = await (await app.request("/api/library/styles")).json() as { styles: object[] };
  assert.ok(styles.length > 0);
  const id = "sandbox-control";
  const body = JSON.stringify({ ...styles[0], id });
  const folder = path.join(paths.stylesDir, id);
  const write = (origin: string) => app.request("/api/library/styles", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body,
  });
  const blocked = await write("null");
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("access-control-allow-origin"), null);
  assert.equal(existsSync(folder), false);
  const allowed = await write("http://127.0.0.1:4324");
  assert.equal(allowed.status, 201);
  assert.ok(existsSync(path.join(folder, "style-tokens.json")));
});
