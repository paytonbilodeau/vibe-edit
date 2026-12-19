import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { RouteDeps } from "./extensions.js";
import { safeJoinReal } from "./media.js";
import { requestObject } from "./schemas.js";
import { inspectDeliverable } from "./workflows.js";

/**
 * Show an exported file in the computer's file manager. The Studio runs in a browser or in the
 * desktop app and neither can open a folder by itself, so the local server does it. Only a file
 * inside the project's exports folder can be shown, and the name never reaches a shell.
 */

const revealBody = requestObject({ name: z.string().min(1).max(1024) });

export type RevealCommand = { command: string; args: string[] };

/** The commands to try, in order, for this platform. Pure, so each platform can be tested. */
export function revealCommands(file: string, platform: NodeJS.Platform = process.platform): RevealCommand[] {
  if (platform === "darwin") return [{ command: "open", args: ["-R", file] }];
  if (platform === "win32") return [{ command: "explorer.exe", args: [`/select,${file}`] }];
  return [
    {
      command: "dbus-send",
      args: ["--session", "--print-reply", "--dest=org.freedesktop.FileManager1", "--type=method_call",
        "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1.ShowItems",
        `array:string:${pathToFileURL(file).href}`, "string:"],
    },
    { command: "xdg-open", args: [path.dirname(file)] },
  ];
}

function run(step: RevealCommand, platform: NodeJS.Platform): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(step.command, step.args, { stdio: "ignore", windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 5000);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      // Explorer reports 1 even when it opened the folder.
      resolve(code === 0 || (platform === "win32" && step.command === "explorer.exe"));
    });
  });
}

export type RevealRunner = (step: RevealCommand, platform: NodeJS.Platform) => Promise<boolean>;

let runner: RevealRunner = run;

/** Tests replace the step that starts the file manager. Call with no argument to restore it. */
export function useRevealRunner(next?: RevealRunner): void {
  runner = next ?? run;
}

export async function reveal(file: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  for (const step of revealCommands(file, platform)) {
    if (await runner(step, platform)) return true;
  }
  return false;
}

export function register(app: Hono, deps: RouteDeps): void {
  const { ctx, body, project } = deps;

  app.post("/api/projects/:id/exports/reveal", async (c) => {
    const p = await project(c.req.param("id"));
    const { name } = revealBody.parse(await body(c));
    const root = path.join(ctx.store.dir(p.id), "exports");
    if (!existsSync(root) || !(await fs.lstat(root)).isDirectory()) throw new HTTPException(404, { message: "This project has no exports yet." });
    const file = await safeJoinReal(root, name);
    if (!file || path.relative(await fs.realpath(root), file).split(path.sep).some((part) => part.startsWith(".")) ||
        !await inspectDeliverable(file)) {
      throw new HTTPException(403, { message: "Not an exported file" });
    }
    if (!await reveal(file)) {
      throw new HTTPException(501, { message: "Could not open the file manager on this computer. Copy the path to find the file." });
    }
    return c.json({ ok: true, filePath: file });
  });
}
