import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import { serveFile } from "../media.js";

// Count every file the server opens to stream, and keep the streams to see that they close.
const opened: fs.ReadStream[] = [];
const realOpen = fs.createReadStream;
let tmp: string;
let file: string;
const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));

before(() => {
  fs.createReadStream = ((...args: Parameters<typeof realOpen>) => {
    const stream = realOpen(...args);
    opened.push(stream);
    return stream;
  }) as typeof realOpen;
  syncBuiltinESMExports();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-serve-file-"));
  file = path.join(tmp, "export.mp4");
  fs.writeFileSync(file, bytes);
});
after(() => {
  fs.createReadStream = realOpen;
  syncBuiltinESMExports();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const closed = (stream: fs.ReadStream) => stream.closed || new Promise<void>((resolve) => stream.once("close", () => resolve()));

test("a HEAD request reads the size and opens no file", async () => {
  const app = new Hono();
  app.get("/media", (c) => serveFile(file, c.req.header("range")));
  opened.length = 0;
  for (let i = 0; i < 5; i++) {
    const res = await app.request("/media", { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Length"), String(bytes.length));
    assert.equal(res.body, null);
  }
  assert.equal(opened.length, 0, `${opened.length} read streams were opened and never read`);
  // Nothing holds the file, so it and its folder can go right away, also on Windows.
  const gone = path.join(tmp, "gone");
  fs.mkdirSync(gone);
  fs.copyFileSync(file, path.join(gone, "export.mp4"));
  const moved = new Hono().get("/media", () => serveFile(path.join(gone, "export.mp4")));
  await moved.request("/media", { method: "HEAD" });
  fs.rmSync(path.join(gone, "export.mp4"));
  fs.rmdirSync(gone);
});

test("a response nobody reads opens nothing, and a full read gets every byte", async () => {
  opened.length = 0;
  const unread = await serveFile(file);
  assert.equal(unread.status, 200);
  assert.equal(opened.length, 0);
  const res = await serveFile(file);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  assert.equal(opened.length, 1);
  await closed(opened[0]);
});

test("a byte range is served exactly and its file closes after the read", async () => {
  opened.length = 0;
  const res = await serveFile(file, "bytes=1000-70999");
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("Content-Range"), `bytes 1000-70999/${bytes.length}`);
  assert.equal(res.headers.get("Content-Length"), "70000");
  assert.equal(opened.length, 0);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(1000, 71000));
  assert.equal(opened.length, 1);
  await closed(opened[0]);
  const tail = await serveFile(file, "bytes=-10");
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(bytes.length - 10));
});

test("a reader that stops early closes the file", async () => {
  opened.length = 0;
  const res = await serveFile(file);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0);
  assert.equal(opened.length, 1);
  await reader.cancel();
  await closed(opened[0]);
  assert.equal(opened[0].destroyed, true);
  // Cancelling before any read opens nothing at all.
  const untouched = await serveFile(file);
  await untouched.body!.cancel();
  assert.equal(opened.length, 1);
});
