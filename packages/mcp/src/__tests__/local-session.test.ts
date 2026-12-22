import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createCliApi, resolvePaths, startServer, VERSION } from "@vibe-edit/server";
import { findLiveServer, pidAlive, probeHealth, readServerInfo, serverCliPath, SESSION_HEADER, sessionKey, writeServerInfo } from "@vibe-edit/server/live";
import { HttpVibeClient } from "../client.js";

function library(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-session-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  return resolvePaths({ home, userHome: home });
}

async function fixture(t: TestContext) {
  const paths = library(t);
  const state = { version: VERSION, home: paths.home, key: sessionKey(paths.home), jobs: [] as unknown[] | null, redirect: "" };
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === state.redirect) {
      res.writeHead(307, { Location: "/unexpected" }).end();
      return;
    }
    res.setHeader(SESSION_HEADER, state.key);
    res.end(JSON.stringify(req.url === "/api/health" ? { ok: true, version: state.version, port, workspaceRoot: state.home }
      : req.url === "/api/jobs?active=1" ? { jobs: state.jobs } : {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  const url = `http://127.0.0.1:${port}`;
  return { paths, state, calls, port, url };
}

test("nonlocal URLs, userinfo and paths never receive a probe", async t => {
  const network = t.mock.method(globalThis, "fetch", () => { throw Error("unexpected network access"); });
  for (const url of ["http://example.invalid", "http://127.0.0.1@other", "http://user@localhost",
    "http://localhost/elsewhere", "http://localhost?x", "http://127.0.0.1#foo", "file:///tmp/x"]) {
    assert.equal(await probeHealth(url), null);
  }
  assert.equal(network.mock.callCount(), 0);
});

test("CLI and MCP reject another library, a replaced session and redirects before forwarding edits", async t => {
  const { paths, state, calls, url } = await fixture(t);
  const env = { VIBE_EDIT_URL: url, VIBE_EDIT_PORT: "1" };
  const client = new HttpVibeClient(url, false, paths.home);
  const observer = new HttpVibeClient(url, false, paths.home);
  const cli = await createCliApi(paths, env);
  assert.equal((await client.connection()).url, url);
  assert.equal((await observer.connection()).url, url);
  assert.equal((await cli.connection()).url, url);
  state.home += "-other";
  state.key = sessionKey(state.home);
  assert.equal((await (await createCliApi(paths, env)).connection()).source, "in-process");
  await assert.rejects(observer.connection(), /No Vibe Edit server/);
  await assert.rejects(cli.request("POST", "/api/projects/sample"), /session changed/);
  await assert.rejects(client.request("POST", "/api/projects/sample"), /No Vibe Edit server/);
  assert.ok(calls.every(c => c === "GET /api/health"));
  state.home = paths.home;
  assert.equal(await findLiveServer(paths.home, env), null, "same version and home, different installation");
  state.key = sessionKey(paths.home);
  state.redirect = "/api/health";
  assert.equal(await probeHealth(url), null);
  state.redirect = "/api/projects/sample";
  await assert.rejects(cli.request("POST", state.redirect));
  assert.ok(!calls.some(c => c.includes("unexpected")));
});

test("idle stale versions fall back locally on every discovery route, preserving the old announcement", async t => {
  const { paths, state, calls, url, port } = await fixture(t);
  state.version = "3.4.0";
  const info = { pid: process.pid, version: state.version, port, startedAt: new Date().toISOString() };
  for (const env of [{ VIBE_EDIT_URL: url }, { VIBE_EDIT_PORT: String(port) }, {}]) {
    if (!Object.keys(env).length) await writeServerInfo(paths.home, info);
    const cli = await createCliApi(paths, env);
    assert.equal((await cli.connection({ live: true })).source, "in-process");
    assert.equal((await cli.request<{ version: string }>("GET", "/api/health")).version, VERSION);
  }
  const mcp = new HttpVibeClient(url, true, paths.home);
  assert.equal((await mcp.connection()).source, "in-process");
  assert.deepEqual(await mcp.request("GET", "/api/projects"), { projects: [], projectWarnings: {} });
  assert.deepEqual(await readServerInfo(paths.home), info);
  for (const jobs of [[{ status: "running" }], [{ status: "queued" }], null]) {
    state.jobs = jobs;
    await assert.rejects(createCliApi(paths, {}), /jobs to finish/);
    await assert.rejects(new HttpVibeClient(url, true, paths.home).request("POST", "/api/projects/sample"), /jobs to finish/);
    await assert.rejects(mcp.request("POST", "/api/projects/sample"), /jobs to finish/);
  }
  assert.ok(calls.every(c => c === "GET /api/health" || c === "GET /api/jobs?active=1"));
});

test("a different session key prevents a write even if the port changes hands after the probe", async t => {
  const paths = library(t);
  const server = await startServer({ paths, port: 0 });
  try {
    const res = await fetch(server.url + "/api/projects/sample", { method: "POST", headers: { [SESSION_HEADER]: "other" } });
    assert.equal(res.status, 409);
    assert.deepEqual(await server.ctx.store.list(), []);
  } finally {
    await server.close();
  }
});

test("concurrent stdio hosts share one owned listener, while isolated stdio never opens one", async t => {
  for (const isolated of [false, true]) {
    const { home } = library(t);
    const clients = [0, 1].map(() => new Client({ name: "local-session-test", version: "1" }));
    let pid: number | undefined;
    try {
      await Promise.all(clients.map(c => c.connect(new StdioClientTransport({
        command: process.execPath, args: [serverCliPath(), "mcp"],
        env: { VIBE_EDIT_HOME: home, VIBE_EDIT_USER_HOME: home, VIBE_EDIT_SESSION: isolated ? "isolated" : "" },
      }))));
      const results = await Promise.all(clients.map(async client => {
        const reply = await client.callTool({ name: "vibe_status", arguments: {} });
        const text = (reply.content as { text: string }[])[0].text;
        assert.ok(!reply.isError, text);
        return JSON.parse(text);
      }));
      pid = (await readServerInfo(home))?.pid;
      assert.deepEqual(results.map(r => r.attachedVia).sort(), isolated ? ["in-process", "in-process"] : ["server.json", "started"]);
      assert.equal(results[0].attachedUrl, results[1].attachedUrl);
      if (isolated) assert.equal(pid, undefined);
      else {
        assert.ok(pid && pidAlive(pid));
        assert.equal((await new HttpVibeClient(undefined, false, home).connection()).url, results[0].attachedUrl);
      }
    } finally {
      await Promise.all(clients.map(c => c.close()));
      if (pid) {
        for (let i = 0; i < 100 && pidAlive(pid); i++) await delay(50);
        const alive = pidAlive(pid);
        if (alive && (await readServerInfo(home))?.pid === pid) process.kill(pid, "SIGTERM");
        assert.ok(!alive, "the MCP child should have exited on disconnect");
      }
      assert.equal(await readServerInfo(home), null);
    }
  }
});

test("MCP owner disconnect drains active and queued jobs before retiring", { timeout: 15_000 }, async t => {
  const { home } = library(t);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startServer } from "@vibe-edit/server";
    import { setTimeout as delay } from "node:timers/promises";
    const { ctx } = await startServer({ port: 0 });
    ctx.jobs.start("p", "video_op", async () => {
      process.send("running");
      while (process.connected) await delay(10);
      await delay(100);
    });
    ctx.jobs.start("q", "video_op", () => delay(50));
  `], { env: { ...process.env, VIBE_EDIT_HOME: home, VIBE_EDIT_MCP_OWNED: "1", VIBE_EDIT_MAX_HEAVY_JOBS: "1" },
    stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, "exit");
  await once(child, "message");
  child.disconnect();
  assert.equal((await exited)[0], 0);
  assert.equal(existsSync(path.join(home, "server.json")), false);
  const { jobs } = JSON.parse(readFileSync(path.join(home, "jobs.json"), "utf8"));
  assert.deepEqual(jobs.map((j: { status: string }) => j.status), ["succeeded", "succeeded"]);
});
