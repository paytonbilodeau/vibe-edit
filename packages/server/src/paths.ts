import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPython } from "./python-env.js";

export interface Paths {
  repoRoot: string;
  engineDir: string;
  webDist: string;
  libraryDir: string;
  skillsDir: string;
  home: string;
  projectsDir: string;
  sfxDir: string;
  stylesDir: string;
  python: string;
  userHome: string;
  cliPath: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));

/** Repo root = the folder holding engine/ (packages/server/dist -> ../../..). */
export function findRepoRoot(start = here): string {
  if (process.env.VIBE_EDIT_REPO) return path.resolve(process.env.VIBE_EDIT_REPO);
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(path.join(dir, "engine", "cut_engine.py"))) return dir;
    dir = path.dirname(dir);
  }
  return path.resolve(here, "..", "..", "..");
}

export function resolvePaths(opts: { home?: string; repoRoot?: string; userHome?: string } = {}): Paths {
  const repoRoot = opts.repoRoot ?? findRepoRoot();
  const home = path.resolve(opts.home ?? process.env.VIBE_EDIT_HOME ?? path.join(process.cwd(), ".vibe-edit"));
  return {
    repoRoot,
    engineDir: path.join(repoRoot, "engine"),
    webDist: path.join(repoRoot, "apps", "web", "dist"),
    libraryDir: path.join(repoRoot, "library"),
    skillsDir: path.join(repoRoot, "skills"),
    home,
    projectsDir: path.join(home, "projects"),
    sfxDir: path.join(home, "sfx"),
    stylesDir: path.join(home, "styles"),
    // VIBE_EDIT_PYTHON, else the managed python-env the desktop app also uses, else python3.
    python: defaultPython(),
    userHome: opts.userHome ?? process.env.VIBE_EDIT_USER_HOME ?? os.homedir(),
    cliPath: path.join(repoRoot, "packages", "server", "dist", "cli.js"),
  };
}
