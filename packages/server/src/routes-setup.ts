import { existsSync } from "node:fs";
import path from "node:path";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { RouteModule } from "./extensions.js";
import { detectAgents, getSkill, installSkills, listSkills } from "./runners.js";
import { connectClients, listClients, setupPrompt } from "./setup-clients.js";
import * as SW from "./wf-setup.js";

const TOOL_ID = /^[\w-]+$/;

const installBody = z.object({
  confirm: z.boolean().optional(),
  method: z.enum(SW.INSTALL_METHODS).optional(),
});

const scaffoldBody = z.object({
  template: z.enum(SW.STARTER_TEMPLATES),
  outDir: z.string().min(1).optional(),
  render: z.boolean().optional(),
  projectId: z.string().min(1).optional(),
});

const renderBody = z.object({
  dir: z.string().min(1),
  projectId: z.string().min(1).optional(),
});

const connectBody = z.object({
  dryRun: z.boolean().optional(),
  skills: z.boolean().optional(),
});

/** Setup lane: doctor report, installs, starters, AI client connections and skills. */
export const register: RouteModule = (app, { ctx, wf, project, body, startJob }) => {
  const { paths } = ctx;

  app.get("/api/setup/tools", async (c) => c.json(await SW.setupReport(paths)));

  app.get("/api/setup/tools/:toolId", async (c) => {
    const toolId = c.req.param("toolId");
    if (!TOOL_ID.test(toolId)) throw new HTTPException(400, { message: "bad tool id" });
    try {
      return c.json({ tool: await SW.checkTool(paths, toolId) });
    } catch (err) {
      throw new HTTPException(404, { message: (err as Error).message.split("\n").pop() ?? "unknown tool" });
    }
  });

  // Without confirm this is a dry run that returns the exact commands. With confirm it runs as a job.
  app.post("/api/setup/tools/:toolId/install", async (c) => {
    const toolId = c.req.param("toolId");
    if (!TOOL_ID.test(toolId)) throw new HTTPException(400, { message: "bad tool id" });
    const b = installBody.parse(await body(c));
    const method = b.method ?? "auto";
    if (!b.confirm) return c.json(await SW.installPlan(paths, toolId, method));
    const job = startJob("setup", "setup_tool", (j) => SW.installTool(paths, toolId, method, j));
    return c.json({ job }, 202);
  });

  app.post("/api/setup/scaffold", async (c) => {
    const b = scaffoldBody.parse(await body(c));
    if (b.projectId) await project(b.projectId);
    const res = await SW.scaffoldStarter(paths, b.template, b.outDir);
    if (!b.render) return c.json(res, 201);
    const dir = String(res.outDir);
    const job = startJob(b.projectId ?? "setup", "setup_tool", (j) => SW.renderStarter(wf, dir, b.projectId, j));
    return c.json({ ...res, job }, 202);
  });

  app.post("/api/setup/starters/render", async (c) => {
    const b = renderBody.parse(await body(c));
    const dir = path.resolve(b.dir);
    if (!existsSync(path.join(dir, "vibe-starter.json"))) {
      throw new HTTPException(400, { message: `${dir} has no vibe-starter.json. Create it with the scaffold action first.` });
    }
    if (b.projectId) await project(b.projectId);
    const job = startJob(b.projectId ?? "setup", "setup_tool", (j) => SW.renderStarter(wf, dir, b.projectId, j));
    return c.json({ job }, 202);
  });

  app.get("/api/setup/clients", async (c) => c.json({ clients: await listClients(paths) }));

  // Agents that can run prompts, plus every AI client that can load the MCP server.
  app.get("/api/setup/agents", async (c) => c.json({ agents: await detectAgents(paths), clients: await listClients(paths) }));

  const connect = async (target: string, raw: unknown) => {
    const b = connectBody.parse(raw ?? {});
    return connectClients(target, paths, { dryRun: b.dryRun, skills: b.skills });
  };
  app.post("/api/setup/clients/:clientId/connect", async (c) => c.json(await connect(c.req.param("clientId"), await body(c))));
  app.post("/api/setup/agents/:agentId/connect-mcp", async (c) => c.json(await connect(c.req.param("agentId"), await body(c))));

  app.get("/api/setup/prompt", (c) => c.json({ prompt: setupPrompt(paths) }));

  app.get("/api/skills", async (c) => c.json({ skills: await listSkills(paths) }));

  app.get("/api/skills/:name", async (c) => {
    const skill = await getSkill(paths, c.req.param("name"));
    if (!skill) throw new HTTPException(404, { message: `skill ${c.req.param("name")} not found` });
    return c.json({ skill });
  });

  app.post("/api/setup/skills/:target/install", async (c) => c.json(await installSkills(c.req.param("target"), paths)));
};
