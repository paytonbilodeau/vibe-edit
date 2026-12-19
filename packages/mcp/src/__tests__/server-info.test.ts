import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { findRepoRoot } from "@vibe-edit/server/live";
import { closestTools } from "../catalog.js";
import { buildVersion, createMcpServer, INSTRUCTIONS, TOOL_NAMES, TOOLS } from "../index.js";

/** What an AI app learns on connect: the real build version, current instructions and helpful tool-name errors. */

const api = { request: async () => ({}) } as never;
let tmp: string;

before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "vibe-mcp-info-"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

async function connect() {
  const server = createMcpServer(api);
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test("the MCP server reports the build version the app reports", async () => {
  const root = JSON.parse(readFileSync(path.join(findRepoRoot(), "package.json"), "utf8")).version as string;
  assert.equal(buildVersion(), root);
  const stamped = path.join(tmp, "stamped");
  mkdirSync(stamped);
  writeFileSync(path.join(stamped, "package.json"), JSON.stringify({ name: "vibe-edit", version: "3.2.1-edge.4" }));
  assert.equal(buildVersion(stamped), "3.2.1-edge.4");
  const client = await connect();
  assert.equal(client.getServerVersion()?.version, root);
  await client.close();
});

test("a mistyped tool name suggests the closest names", async () => {
  assert.equal(closestTools("vibe_list_versionz", TOOL_NAMES)[0], "vibe_list_versions");
  assert.ok(closestTools("vibe_words_cut", TOOL_NAMES).includes("vibe_cut_words"));
  assert.deepEqual(closestTools("vibe_qqqqqqqqqqqq", TOOL_NAMES), []);
  const call = TOOLS.find((t) => t.name === "vibe_call")!;
  await assert.rejects(call.handler(api, { name: "vibe_list_versionz", arguments: {} }), /Did you mean vibe_list_versions/);
  const client = await connect();
  const res = await client.callTool({ name: "vibe_lock_cut_and_mastr", arguments: {} });
  assert.equal(res.isError, true);
  assert.match((res.content as Array<{ text: string }>)[0].text, /Did you mean vibe_lock_cut_and_master/);
  await client.close();
});

test("the instructions describe the current flow and name only real tools", () => {
  for (const name of INSTRUCTIONS.match(/vibe_[a-z_]+/g) ?? []) assert.ok(TOOL_NAMES.includes(name), name);
  for (const must of ["vibe_cut_words", "vibe_cut_span", "vibe_import_feedback", "vibe_edit_add", "vibe_mix_create", "vibe_get_skill"]) {
    assert.ok(INSTRUCTIONS.includes(must), must);
  }
  assert.match(INSTRUCTIONS, /proposals/);
  assert.match(INSTRUCTIONS, /run vibe_lock_cut_and_master again/);
  assert.doesNotMatch(INSTRUCTIONS, /keeps the best take/);
  assert.doesNotMatch(INSTRUCTIONS, /vibe_burn_captions|vibe_reframe_punch_in/);
});

test("the setup prompt only calls tools that exist", () => {
  const cli = path.join(findRepoRoot(), "packages", "server", "dist", "cli.js");
  const r = spawnSync(process.execPath, [cli, "setup-prompt", "--json"], {
    encoding: "utf8", env: { ...process.env, VIBE_EDIT_HOME: path.join(tmp, "home"), VIBE_EDIT_APP_DATA: path.join(tmp, "appdata") },
  });
  assert.equal(r.status, 0, r.stderr);
  const prompt = (JSON.parse(r.stdout) as { prompt: string }).prompt;
  const tools = [...prompt.matchAll(/ tool (vibe_[a-z_]+)/g)].map((m) => m[1]);
  assert.ok(tools.length >= 3, prompt);
  for (const name of tools) assert.ok(TOOL_NAMES.includes(name), name);
});

test("the default instructions route every unlisted tool through the correct directory", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  for (const name of INSTRUCTIONS.match(/vibe_[a-z_]+/g) ?? []) {
    if (tools.some(t => t.name === name)) continue;
    const route = TOOLS.find(t => t.name === name)!.annotations.readOnlyHint ? "vibe_read" : "vibe_call";
    assert.ok(tools.find(t => t.name === route)?.description?.split(/\s+/).includes(name), name);
  }
  assert.match(INSTRUCTIONS, /Read vibe_audit_joins/);
  assert.match(INSTRUCTIONS, /Call vibe_cut_batch/);
  await client.close();
});
