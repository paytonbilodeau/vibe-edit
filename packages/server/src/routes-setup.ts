import { existsSync } from "node:fs";
import path from "node:path";
import type { JobStatus } from "@vibe-edit/shared";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { requestObject } from "./schemas.js";
import type { RouteModule } from "./extensions.js";
import { detectAgents, getSkill, listSkills } from "./runners.js";
import {
  CLIENT_IDS, connectClients, genericEntry, installClientSkills, listClients, repairClients, resolveClientId, setupPrompt, setupTarget,
} from "./setup-clients.js";
import { CORE_SKILLS } from "./skills-install.js";
import * as SW from "./wf-setup.js";
import { toolbox, toolboxQuery } from "./toolbox.js";

const TOOL_ID = /^[\w-]+$/;

const installBody = requestObject({
  confirm: z.boolean().optional(),
  method: z.enum(SW.INSTALL_METHODS).optional(),
  rebuild: z.boolean().optional(),
});

const fullSetupBody = requestObject({
  confirm: z.boolean().optional(),
  installs: z.boolean().optional(),
  basic: z.boolean().optional(),
  client: z.string().min(1).optional(),
  clients: z.boolean().optional(),
  skills: z.boolean().optional(),
  skillSet: z.enum(["core", "all"]).optional(),
  sample: z.boolean().optional(),
  rebuild: z.boolean().optional(),
  method: z.enum(SW.INSTALL_METHODS).optional(),
});

const scaffoldBody = requestObject({
  template: z.enum(SW.STARTER_TEMPLATES),
  outDir: z.string().min(1).optional(),
  render: z.boolean().optional(),
  projectId: z.string().min(1).optional(),
});

const renderBody = requestObject({
  dir: z.string().min(1),
  projectId: z.string().min(1).optional(),
});

const connectBody = requestObject({
  dryRun: z.boolean().optional(),
  skills: z.boolean().optional(),
  skillSet: z.enum(["core", "all"]).optional(),
});

const repairBody = requestObject({ dryRun: z.boolean().optional(), target: z.string().min(1).optional() });

const skillsBody = requestObject({
  skills: z.enum(["core", "all"]).optional(),
  dryRun: z.boolean().optional(),
});

/** Setup lane: doctor report, the one-command setup, installs, starters, AI client connections and skills. */
export const register: RouteModule = (app, { ctx, wf, project, body, startJob }) => {
  const { paths } = ctx;
  // One install per tool at a time: a second request gets the running job back instead of a parallel install.
  const running = new Map<string, { id: string; scope: string }>();
  const startSetupJob = (key: string, fn: Parameters<typeof startJob>[2], scope = key): { job: JobStatus; alreadyRunning: boolean } => {
    const prev = running.get(key);
    const live = prev ? ctx.jobs.get(prev.id) : undefined;
    if (live && (live.status === "queued" || live.status === "running")) {
      if (prev?.scope !== scope) throw new HTTPException(409, { message: `A different setup is running. Check job ${live.id} before retrying.` });
      return { job: live, alreadyRunning: true };
    }
    const job = startJob("setup", "setup_tool", fn);
    running.set(key, { id: job.id, scope });
    return { job, alreadyRunning: false };
  };

  app.get("/api/setup/tools", async (c) => c.json(await SW.setupReport(paths)));
  app.get("/api/setup/toolbox", async (c) => c.json(await toolbox(paths, toolboxQuery.parse(c.req.query()))));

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
    if (!b.confirm) return c.json(await SW.installPlan(paths, toolId, method, b.rebuild));
    // The core set and the whole setup share installs, so they share one slot.
    const key = toolId === "recommended" ? "setup" : `tool:${toolId}`;
    const { job, alreadyRunning } = startSetupJob(key, (j) => SW.installTool(paths, toolId, method, j, b.rebuild));
    return c.json({ job, ...(alreadyRunning ? { alreadyRunning } : {}) }, alreadyRunning ? 200 : 202);
  });

  // The one-command setup. Without confirm it returns the plan; with confirm it runs as one background job.
  app.post("/api/setup/run", async (c) => {
    const b = fullSetupBody.parse((await body(c)) ?? {});
    let client: string;
    try {
      client = setupTarget(b.client, b.clients);
    } catch (err) {
      throw new HTTPException(400, { message: (err as Error).message });
    }
    const opts: SW.FullSetupOptions = {
      client, basic: b.basic, installs: b.installs, skills: b.skills, skillSet: b.skillSet, sample: b.sample, rebuild: b.rebuild, method: b.method,
    };
    if (!b.confirm) return c.json({ dryRun: true, plan: await SW.fullSetupPlan(paths, opts) });
    const { job, alreadyRunning } = startSetupJob("setup", (j) => SW.fullSetupJob(paths, opts, j), JSON.stringify(opts));
    return c.json({ job, ...(alreadyRunning ? { alreadyRunning } : {}) }, alreadyRunning ? 200 : 202);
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

  app.get("/api/setup/clients", async (c) => c.json({ clients: await listClients(paths), genericEntry: genericEntry(paths) }));

  // Agents that can run prompts, plus every AI client that can load the MCP server.
  app.get("/api/setup/agents", async (c) => c.json({ agents: await detectAgents(paths), clients: await listClients(paths) }));

  const connect = async (target: string, raw: unknown) => {
    const b = connectBody.parse(raw ?? {});
    return connectClients(target, paths, { dryRun: b.dryRun, skills: b.skills, skillSet: b.skillSet });
  };
  // An unscoped repair can only preview. Changing multiple clients takes an explicit target.
  app.post("/api/setup/clients/repair", async (c) => {
    const b = repairBody.parse((await body(c)) ?? {});
    if (b.target && !["all", "detected"].includes(b.target) && !resolveClientId(b.target)) {
      throw new HTTPException(400, { message: `Unknown client ${b.target}. Use one of: ${CLIENT_IDS.join(", ")}, all.` });
    }
    return c.json(await repairClients(paths, { dryRun: !b.target || b.dryRun, target: b.target }));
  });
  app.post("/api/setup/clients/:clientId/connect", async (c) => c.json(await connect(c.req.param("clientId"), await body(c))));
  app.post("/api/setup/agents/:agentId/connect-mcp", async (c) => c.json(await connect(c.req.param("agentId"), await body(c))));

  app.get("/api/setup/prompt", (c) => c.json({ prompt: setupPrompt(paths) }));

  app.get("/api/skills", async (c) => c.json({ skills: await listSkills(paths), core: CORE_SKILLS }));

  app.get("/api/skills/:name", async (c) => {
    const skill = await getSkill(paths, c.req.param("name"));
    if (!skill) throw new HTTPException(404, { message: `skill ${c.req.param("name")} not found` });
    return c.json({ skill });
  });

  // target: detected (every AI found here), agents, or a client id. `all` as a target keeps its older meaning:
  // every skill into every AI found here. skills: core (default) or all.
  app.post("/api/setup/skills/:target/install", async (c) => {
    const target = c.req.param("target");
    const b = skillsBody.parse((await body(c)) ?? {});
    const set = b.skills ?? (target === "all" ? "all" : "core");
    return c.json(await installClientSkills(paths, { target, set, dryRun: b.dryRun }));
  });
};
