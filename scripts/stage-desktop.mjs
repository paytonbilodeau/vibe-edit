// Stage a self-contained Studio tree for Tauri. Never copy a checkout or user workspace.
import { cpSync, mkdirSync, rmSync, readdirSync, lstatSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const runtime = join(root, "apps/desktop/src-tauri/runtime");
const copy = (from, to = from) => cpSync(join(root, from), join(runtime, to), {
  recursive: true,
  filter: (f) => {
    const name = basename(f);
    if (name.startsWith(".") || ["node_modules", "__tests__", "__pycache__"].includes(name)) return false;
    if (lstatSync(f).isSymbolicLink()) throw new Error("Unexpected symlink in runtime: " + f);
    return true;
  },
});
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Use npm run stage:desktop");
const dependencies = execFileSync(process.execPath, [npm, "ls", "--parseable", "--all",
  "--omit=dev", "--workspace=@vibe-edit/server", "--workspace=@vibe-edit/mcp"],
  { cwd: root, encoding: "utf8" }).trim().split(/\r?\n/);
rmSync(runtime, { recursive: true, force: true });
mkdirSync(runtime, { recursive: true });
for (const source of dependencies) {
  const dir = relative(root, resolve(source)).replaceAll("\\", "/");
  if (!dir || dir.startsWith("node_modules/@vibe-edit/")) continue;
  if (!dir.startsWith("node_modules/")) throw new Error("Unexpected package: " + dir);
  copy(dir);
}
for (const name of ["shared", "server", "mcp"]) {
  for (const part of ["package.json", "dist"]) {
    copy(`packages/${name}/${part}`, `node_modules/@vibe-edit/${name}/${part}`);
  }
}
copy("packages/server/package.json");
copy("packages/server/dist");
for (const name of readdirSync(join(root, "engine"))) {
  if (/^[a-z_]+\.py$/.test(name)) copy("engine/" + name);
}
for (const item of ["package.json", "apps/web/dist", "library", "skills", "assets/field-notes.mp4", "LICENSE", "NOTICE.md"]) copy(item);
execFileSync(process.execPath, ["packages/server/dist/cli.js", "--version"], { cwd: runtime, stdio: "inherit" });
