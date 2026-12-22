import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FeedbackNote, ProjectState } from "@vibe-edit/shared";
import { z } from "zod";
import { NotFoundError } from "./errors.js";

const scopes = ["project", "style", "channel", "format", "client", "creator"] as const;
export const scopeSchema = z.enum(scopes);
export type Scope = z.infer<typeof scopeSchema>;
const label = z.string().trim().min(1).max(120);
export const contextPatch = z.strictObject({
  assignNoteId: z.string().min(1).max(200).optional(),
  clientId: label.nullish(), channelId: label.nullish(), format: label.nullish(), styleId: label.nullish(),
});
export const ruleText = z.string().trim().min(1).max(2000);
export const ruleChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("edit"), rule: ruleText }),
  z.strictObject({ action: z.literal("deactivate") }),
  z.strictObject({ action: z.literal("undo") }),
]);

export type Context = { clientId?: string; channelId?: string; format?: string; styleId?: string };
export type LocalNote = FeedbackNote & {
  // Only the local add-note path sets this. Legacy ids and author labels prove nothing.
  localSource?: Context;
  oneOff?: boolean;
  checkedInVersion?: string;
};
export type PreferenceProject = ProjectState & {
  preferenceContext?: Context;
  inactiveRules?: { id: string; scope: Scope; date: string }[];
  preferenceWarning?: string;
};

export function context(p: PreferenceProject): Context {
  const c = p.preferenceContext;
  return { clientId: c?.clientId, channelId: c?.channelId, format: c?.format ?? p.config.aspectRatio,
    styleId: p.config.activeStyleId || c?.styleId };
}

export function localNote(n: LocalNote, c: Context) {
  return !!n.localSource && n.localSource.clientId === c.clientId && !n.importKey && !n.reviewedMedia &&
    !n.reviewedMixId && !n.reviewedVersionId && !n.author;
}

function targetFor(scope: Scope, c: Context, projectId: string) {
  return { project: projectId, style: c.styleId, channel: c.channelId, format: c.format,
    client: c.clientId, creator: c.clientId ? undefined : "creator" }[scope];
}

const previous = z.strictObject({ rule: z.string(), active: z.boolean(), changedAt: z.string() });
const stored = previous.extend({
  id: z.string(), date: z.string(), scope: scopeSchema, target: z.string(), clientId: z.string().optional(),
  sourceProjectId: z.string().optional(), sourceNoteId: z.string().optional(), sourceVersionId: z.string().optional(),
  resolvedInVersion: z.string().optional(), category: z.string().optional(), history: z.array(previous),
});
type Rule = z.infer<typeof stored>;
const library = z.strictObject({ version: z.literal(1), rules: z.array(stored) });
export const normalized = (s: string) => s.replace(/\s+/g, " ").trim().normalize("NFKC").toLowerCase();
const legacyId = (rule: string) => "legacy-" + createHash("sha256").update(normalized(rule)).digest("hex").slice(0, 24);
// Channel labels come from conversation. Keep case-sensitive platform IDs, URLs,
// client identities and any already distinct spellings as separate boundaries.
function channelTarget(rules: Rule[], requested?: string) {
  if (!requested || /^(?:UC[\w-]{22}|[a-z]+:\/\/)/i.test(requested)) return requested;
  const key = (value: string) => value.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  const matches = new Set(rules.filter(r => r.scope === "channel" && key(r.target) === key(requested)).map(r => r.target));
  return matches.size === 1 ? [...matches][0] : requested;
}

const clean = (s: string) => ruleText.parse(s).replace(/\s+/g, " ");
const visible = ({ history, active, ...rule }: Rule) => rule;

async function optionalText(file: string): Promise<string> {
  try { return await fs.readFile(file, "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

// Existing Markdown remains user-owned. Recognize the old writer's dated lines only.
// Stable ids let subsequent edits and deactivations override both legacy copies.
function legacyRules(markdown: string, p: ProjectState) {
  const old = new Map<string, Rule>();
  for (const line of markdown.split(/\r?\n/)) {
    if (line.endsWith(" <!-- vibe-edit -->")) continue;
    const match = /^- (\d{4}-\d\d-\d\d): (.+?)(?: \(from ([\w-]+)\))?$/.exec(line);
    if (!match || !match[2].trim()) continue;
    const [, date, rule, sourceNoteId] = match;
    const id = legacyId(rule);
    old.set(id, { id, date, rule, sourceNoteId, active: true, scope: "creator", target: "creator", changedAt: date, history: [] });
  }
  for (const r of p.rules ?? []) {
    if (!r.rule?.trim() || old.has(legacyId(r.rule))) continue;
    const id = `local-${p.id}-${r.id}`;
    old.set(id, { ...r, id, scope: "project", target: p.id, sourceProjectId: p.id,
      active: true, changedAt: r.date, history: [] });
  }
  return old;
}

type AtomicWrite = (file: string, data: string) => Promise<void>;

export class Preferences {
  private readonly file: string;
  private readonly markdown: string;

  constructor(home: string, private readonly write: AtomicWrite) {
    this.file = path.join(home, "preferences.json");
    this.markdown = path.join(home, "rules.md");
  }

  private async load(p: ProjectState) {
    const markdown = await optionalText(this.markdown);
    const rules = legacyRules(markdown, p);
    let saved: Rule[] = [];
    try {
      const data = await fs.readFile(this.file, "utf8");
      saved = library.parse(JSON.parse(data)).rules;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Cannot read preferences.json. Restore it from backup before changing rules.");
      }
    }
    for (const r of saved) rules.set(r.id, r);
    const c = context(p);
    const own = [...rules.values()].filter(r => r.clientId === c.clientId);
    c.channelId = channelTarget(own, c.channelId);
    const relevant = own.filter(r => r.target === targetFor(r.scope, c, p.id));
    return { markdown, saved, relevant };
  }

  /** Never copy inherited settings into cached project state or a project backup. */
  async effective(p: ProjectState): Promise<PreferenceProject> {
    try {
      const { relevant } = await this.load(p);
      relevant.sort((a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope) || b.changedAt.localeCompare(a.changedAt));
      const seen = new Set<string>();
      const rules = [];
      const inactiveRules = [];
      for (const r of relevant) {
        if (!r.active) inactiveRules.push({ id: r.id, scope: r.scope, date: r.date });
        else if (!seen.has(normalized(r.rule))) {
          seen.add(normalized(r.rule));
          rules.push(visible(r));
        }
      }
      return { ...p, rules, ...(inactiveRules.length ? { inactiveRules } : {}) };
    } catch {
      return { ...p, rules: [], preferenceWarning: "Rules unavailable. Check preferences.json and rules.md before using or changing defaults." };
    }
  }

  // Project locks alone do not serialize writes from two different projects or clients.
  private async change(p: ProjectState, fn: (rules: Rule[]) => Rule) {
    const lock = this.file + ".lock";
    for (let i = 0; ; i++) {
      try { await fs.mkdir(lock); break; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (i >= 40) throw new Error("Preferences are locked. Check for another writer before retrying.");
        await delay(25);
      }
    }
    try {
      const { markdown, saved, relevant } = await this.load(p);
      const rule = fn(relevant);
      const records = saved.filter(r => r.id !== rule.id).concat(rule);
      await this.write(this.file, JSON.stringify({ version: 1, rules: records }, null, 2));
      // Compatibility view for older readers. Scoped rules must never become global on migration.
      if (rule.scope === "creator") {
        const prefix = markdown.replace(/^- [^\n]* <!-- vibe-edit -->\r?\n?/gm, "");
        const header = prefix || "# Vibe Edit rules\n\n";
        const lines = records.filter(r => r.scope === "creator" && r.active && r.id !== legacyId(r.rule)).map(r =>
          `- ${r.date}: ${r.rule}${r.sourceNoteId ? ` (from ${r.sourceNoteId})` : ""} <!-- vibe-edit -->\n`);
        const next = header + (header.endsWith("\n") ? "" : "\n") + lines.join("");
        if (markdown !== next) {
          try { await this.write(this.markdown, next); }
          catch { throw new Error("Preference saved, but rules.md could not be refreshed. Read the project rules before retrying."); }
        }
      }
      return visible(rule);
    } finally {
      await fs.rmdir(lock);
    }
  }

  async promote(p: ProjectState, text: string, note?: LocalNote, scope?: Scope) {
    const c = context(p);
    if (note?.localSource && note.localSource.clientId !== c.clientId && localNote(note, note.localSource)) {
      throw new Error(note.localSource.clientId
        ? "This note belongs to a different client. Return to its original project context."
        : "This note predates the client label. If the creator assigned it to this client, use vibe_set_preference_context with clientId and assignNoteId, then retry.");
    }
    if (note && !localNote(note, c)) throw new Error("Only a local creator note can set a rule. Record the creator's own decision as a new note.");
    const rule = clean(text);
    const level = scope ?? (note?.oneOff ? "project" : c.clientId ? "client" : "creator");
    const target = targetFor(level, c, p.id);
    if (!target) throw new Error(level === "creator"
      ? "A client project cannot change creator defaults. Use client or a narrower scope."
      : `Set the project's ${level} before using this scope.`);
    return this.change(p, rules => {
      const savedTarget = level === "channel" ? channelTarget(rules, target) ?? target : target;
      const same = rules.filter(r => r.scope === level && r.target === savedTarget);
      const duplicate = same.find(r => normalized(r.rule) === normalized(rule));
      if (duplicate?.active) return duplicate;
      if (duplicate || (note && same.some(r => r.sourceProjectId === p.id && r.sourceNoteId === note.id))) {
        throw new Error("This preference already exists. Use vibe_manage_rule to edit it or undo its deactivation.");
      }
      const now = new Date().toISOString();
      return { id: `rule-${randomUUID()}`, date: now.slice(0, 10), changedAt: now, rule, scope: level, target: savedTarget,
        clientId: c.clientId, sourceProjectId: p.id, sourceNoteId: note?.id, sourceVersionId: note?.versionId,
        resolvedInVersion: note?.resolvedInVersion, category: note?.category, active: true, history: [] };
    });
  }

  async manage(p: ProjectState, id: string, change: z.infer<typeof ruleChange>) {
    return this.change(p, rules => {
      const r = rules.find(r => r.id === id);
      if (!r) throw new NotFoundError("Rule not found in this context.");
      if (change.action === "undo") {
        const prior = r.history.pop();
        if (!prior) throw new Error("No change to undo. To stop using this rule, deactivate it.");
        Object.assign(r, prior);
      } else {
        if (!r.active) throw new Error("Rule is inactive. Undo deactivation before editing.");
        r.history.push({ rule: r.rule, active: r.active, changedAt: r.changedAt });
        if (change.action === "edit") r.rule = clean(change.rule);
        else r.active = false;
      }
      if (r.active && rules.some(other => other.id !== id && other.active && other.scope === r.scope &&
          normalized(other.rule) === normalized(r.rule))) throw new Error("That rule already exists in this scope.");
      r.changedAt = new Date().toISOString();
      return r;
    });
  }
}
