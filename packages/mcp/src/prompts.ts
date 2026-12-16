import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { findRepoRoot } from "@vibe-edit/server/live";

export interface SkillPrompt {
  name: string;
  title: string;
  description: string;
  file: string;
}

function frontmatter(md: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  const out: Record<string, string> = {};
  for (const line of m?.[1].split(/\r?\n/) ?? []) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

/** Bundled skills in <repo>/skills, one MCP prompt each. VIBE_EDIT_SKILLS_DIR overrides the folder. */
export function skillPrompts(dir = process.env.VIBE_EDIT_SKILLS_DIR ?? path.join(findRepoRoot(), "skills")): SkillPrompt[] {
  if (!existsSync(dir)) return [];
  const out: SkillPrompt[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name, "SKILL.md");
    if (!e.isDirectory() || e.name.startsWith(".") || !existsSync(file)) continue;
    const fm = frontmatter(readFileSync(file, "utf8"));
    const name = /^[\w-]+$/.test(fm.name ?? "") ? fm.name : e.name;
    const title = name.replace(/^vibe-edit-?/, "").replace(/-/g, " ") || "vibe edit";
    out.push({ name, title: `Vibe Edit: ${title}`, description: fm.description || `Run the ${name} playbook.`, file });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The text a client sends when the user runs the prompt (for example as a slash command). */
export function skillPromptText(skill: SkillPrompt, args: { projectId?: string; request?: string }): string {
  const lines = [
    `Run the Vibe Edit "${skill.name}" playbook below using the vibe_* MCP tools.`,
    args.projectId ? `Project: ${args.projectId}` : "Project: ask the user, or pick one with vibe_list_projects.",
  ];
  if (args.request) lines.push(`What the user wants: ${args.request}`);
  lines.push(
    "Background steps return a job id: check it with vibe_get_project { projectId, jobId } and report the output path when it finishes.",
    "",
    readFileSync(skill.file, "utf8"),
  );
  return lines.join("\n");
}
