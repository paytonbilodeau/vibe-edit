import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Paths } from "../paths.js";
import { installSkillSet } from "../skills-install.js";

/** Install a genuine first edition, then change only the test bundle to exercise the upgrade path. */
export async function prepareSkillUpgrade(p: Paths, dir: string, name: string, first: string): Promise<string> {
  p.skillsDir = path.join(p.home, "bundle");
  const src = path.join(p.skillsDir, name, "SKILL.md");
  mkdirSync(path.dirname(src), { recursive: true });
  writeFileSync(src, first);
  await installSkillSet(p, dir);
  writeFileSync(src, "New edition");
  return path.join(dir, name, "SKILL.md");
}
