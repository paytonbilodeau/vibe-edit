export interface SetupPlan {
  installs: { commandLines?: string[]; message: string };
  launcher: string;
  clients: { name: string; configPath: string; current: boolean }[];
  skills: { names: string[]; dirs: string[] };
  sample: boolean;
}

/** The copy button copies only shell commands. Show file changes separately. */
export function setupPreview(plan: SetupPlan) {
  const files = [`Launcher: ${plan.launcher}`];
  for (const client of plan.clients) {
    files.push(`${client.name}${client.current ? " (connected)" : ""}: ${client.configPath}`);
  }
  const notes = [plan.installs.message];
  if (plan.clients.length) notes.push("Setup adds Vibe Edit to the AI apps listed above. Restart them after setup.");
  else notes.push("No AI apps found. You can connect one later in AI clients.");
  if (plan.skills.dirs.length && plan.skills.names.length) {
    notes.push(`Install these skills: ${plan.skills.names.join(", ")}.`);
    for (const dir of plan.skills.dirs) files.push(`Skills: ${dir}`);
  }
  if (plan.sample) notes.push("Run a first cut on the sample video.");
  return { lines: plan.installs.commandLines ?? [], files, notes };
}

export function atLogEnd(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">) {
  return el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
}
