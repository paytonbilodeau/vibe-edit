import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HttpVibeClient, type Connection, type VibeApi } from "../client.js";
import { createMcpServer, INSTRUCTIONS, skillPrompts } from "../index.js";

process.env.VIBE_EDIT_NO_BROWSER = "1";

class Stub implements VibeApi {
  calls: string[] = [];
  constructor(private readonly conn?: Connection) {}
  async request<T>(method: string, p: string): Promise<T> {
    this.calls.push(`${method} ${p}`);
    if (p === "/api/health") return { ok: true, version: "2.0.0", port: 4173, workspaceRoot: "/lib" } as T;
    if (p === "/api/projects") return { projects: [] } as T;
    if (p === "/api/projects/missing") throw new Error("project missing not found");
    if (p.startsWith("/api/projects/")) return { project: { id: "p1" } } as T;
    if (p === "/api/diagnostics") return { path: "/lib/diagnostics/x.zip" } as T;
    return {} as T;
  }
  async connection(): Promise<Connection> {
    if (!this.conn) throw new Error("no connection");
    return this.conn;
  }
}

async function connect(api: VibeApi): Promise<Client> {
  const server = createMcpServer(api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(b);
  return client;
}

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

describe("instructions and prompts", () => {
  test("instructions cover the full flow, job polling and output folders", async () => {
    for (const s of ["vibe_create_project", "vibe_run_first_cut", "vibe_lock_cut_and_master", "vibe_export_deliverable", "jobId", "exports/", "versions/objects/", "vibe_open_studio", "vibe_diagnostics"]) {
      assert.ok(INSTRUCTIONS.includes(s), s);
    }
    assert.doesNotMatch(INSTRUCTIONS, /\u2014/);
    const client = await connect(new Stub());
    assert.equal(client.getInstructions(), INSTRUCTIONS);
  });

  test("every bundled skill is an MCP prompt", async () => {
    const skills = skillPrompts();
    assert.ok(skills.length >= 25);
    const client = await connect(new Stub());
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), skills.map((s) => s.name).sort());
    const dialogue = prompts.find((p) => p.name === "vibe-edit-dialogue-pass")!;
    assert.ok(dialogue.description && dialogue.description.length > 10);
    assert.deepEqual(dialogue.arguments?.map((a) => a.name).sort(), ["projectId", "request"]);
    const got = await client.getPrompt({ name: "vibe-edit-dialogue-pass", arguments: { projectId: "p1", request: "tighten the intro" } });
    const body = (got.messages[0].content as { text: string }).text;
    assert.match(body, /Project: p1/);
    assert.match(body, /tighten the intro/);
    assert.match(body, /^---$/m, "includes the SKILL.md text");
  });
});

describe("ops tools", () => {
  test("vibe_status reports the library and the attached URL", async () => {
    const client = await connect(new Stub({ url: "http://127.0.0.1:5000", source: "server.json", home: "/lib" }));
    const out = JSON.parse(text(await client.callTool({ name: "vibe_status", arguments: {} })));
    assert.equal(out.home, "/lib");
    assert.equal(out.attachedUrl, "http://127.0.0.1:5000");
    assert.equal(out.attachedVia, "server.json");
    assert.equal(out.projectCount, 0);
  });

  test("vibe_open_studio returns a deep link, checks the project and respects launch=false", async () => {
    const api = new Stub({ url: "http://127.0.0.1:5000", source: "started", home: "/lib" });
    const client = await connect(api);
    const out = JSON.parse(text(await client.callTool({ name: "vibe_open_studio", arguments: { projectId: "p1", launch: false } })));
    assert.equal(out.url, "http://127.0.0.1:5000/?project=p1");
    assert.equal(out.opened, false);
    assert.ok(api.calls.includes("GET /api/projects/p1"));
    const missing = await client.callTool({ name: "vibe_open_studio", arguments: { projectId: "missing", launch: false } });
    assert.equal(missing.isError, true);
    const noServer = await connect(new Stub());
    assert.equal((await noServer.callTool({ name: "vibe_open_studio", arguments: {} })).isError, true);
  });

  test("vibe_diagnostics posts to the diagnostics route", async () => {
    const api = new Stub();
    const client = await connect(api);
    const out = JSON.parse(text(await client.callTool({ name: "vibe_diagnostics", arguments: {} })));
    assert.equal(out.path, "/lib/diagnostics/x.zip");
    assert.ok(api.calls.includes("POST /api/diagnostics"));
  });
});

describe("HttpVibeClient discovery", () => {
  let tmp: string;
  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-mcp-ops-"));
  });
  after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("attaches through server.json, reports the connection, and fails clearly with no server", async () => {
    const serverPkg = "@vibe-edit/server";
    const { startServer, resolvePaths } = (await import(serverPkg)) as typeof import("@vibe-edit/server");
    const home = path.join(tmp, "lib");
    const saved = process.env.VIBE_EDIT_URL;
    delete process.env.VIBE_EDIT_URL;
    const server = await startServer({ port: 0, paths: resolvePaths({ home, userHome: tmp }) });
    try {
      const client = new HttpVibeClient(undefined, false, home);
      const conn = await client.connection();
      assert.equal(conn.source, "server.json");
      assert.equal(conn.url, `http://127.0.0.1:${server.port}`);
      const health = await client.request<{ workspaceRoot: string }>("GET", "/api/health");
      assert.equal(path.resolve(health.workspaceRoot), path.resolve(home));
    } finally {
      await server.close();
      if (saved !== undefined) process.env.VIBE_EDIT_URL = saved;
    }
    const none = new HttpVibeClient(undefined, false, path.join(tmp, "empty"));
    await assert.rejects(none.request("GET", "/api/projects"), /No Vibe Edit server is running/);
  });
});
