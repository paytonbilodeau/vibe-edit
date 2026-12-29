import { z } from "zod";
import type { ToolDef } from "./tools.js";

export const LEAN_TOOLS = new Set([
  "vibe_status", "vibe_list_projects", "vibe_create_project", "vibe_get_project", "vibe_run_first_cut",
  "vibe_get_transcript", "vibe_cut_words", "vibe_cut_span", "vibe_select_take", "vibe_review_cut",
  "vibe_make", "vibe_import_feedback", "vibe_apply_cut_feedback", "vibe_lock_cut_and_master",
  "vibe_plan_get", "vibe_edit_add", "vibe_edit_review", "vibe_render_plan", "vibe_run_qa", "vibe_export_deliverable",
  "vibe_job", "vibe_read", "vibe_call", "vibe_list_tools",
]);

function group(name: string): string {
  if (/package|thumbnail/.test(name)) return "Package";
  if (/preference|rule|approve_review|feedback/.test(name)) return "Feedback";
  if (/skill|setup|agent|starter|diagnostic|toolbox/.test(name)) return "Setup";
  if (/mix|plan|edit_|preview/.test(name)) return "Plan";
  if (/project|config|version|note|rule/.test(name)) return "Project";
  if (/transcript|cut|range|hook|sponsor|take|repeat|join|length/.test(name)) return "Dialogue";
  if (/audio|loudness|beat|level|music|waveform|narrat|sound|sfx|sync/.test(name)) return "Audio";
  if (/asset|import|image|web_|fetch|watch|icon/.test(name)) return "Media";
  if (/export|caption|clips|make/.test(name)) return "Delivery";
  return "Picture";
}

/** Up to three tool names close to a mistyped one: a small edit distance or the same words in another order. */
export function closestTools(name: string, names: readonly string[], max = 3): string[] {
  const distance = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return row[b.length];
  };
  const bare = (n: string) => n.toLowerCase().replace(/^vibe_/, "");
  const words = (n: string) => new Set(bare(n).split(/[_\s-]+/).filter(Boolean));
  const want = bare(name);
  const mine = words(name);
  const limit = Math.max(2, Math.floor(want.length / 4));
  return names
    .map((n) => {
      const theirs = words(n);
      const shared = [...mine].filter((w) => theirs.has(w)).length;
      const sameWords = shared === mine.size && shared === theirs.size;
      return { n, d: sameWords ? 0 : distance(want, bare(n)), shared };
    })
    .filter((x) => x.n !== name && (x.d <= limit || (x.shared > 0 && x.shared >= Math.min(2, mine.size))))
    .sort((a, b) => a.d - b.d || b.shared - a.shared || a.n.localeCompare(b.n))
    .slice(0, max)
    .map((x) => x.n);
}

/** The error for a tool name that does not exist, with the closest names. */
export function unknownTool(name: unknown, names: readonly string[]): string {
  const near = typeof name === "string" ? closestTools(name, names) : [];
  return `Unknown tool ${String(name)}.${near.length ? ` Did you mean ${near.join(", ")}?` : ""} Use vibe_list_tools to see every name.`;
}

function describe(tool: ToolDef) {
  const inputSchema = z.toJSONSchema(z.strictObject(tool.inputSchema), { target: "draft-7", io: "input" });
  return { name: tool.name, title: tool.annotations.title, description: tool.description, annotations: tool.annotations,
    inputSchema: { ...inputSchema, type: "object" as const } };
}

type Json = Record<string, unknown>;
const PROJECT_ID_HELP = "Project id from vibe_list_projects";

/**
 * Schema lines the default listing leaves out: the dialect, length limits and patterns, the safe-integer ceiling,
 * string keys, the closed-object marker and the shared project id help. The handler still checks all of them.
 */
const LIMITS = new Set(["$schema", "propertyNames", "minLength", "maxLength", "minItems", "maxItems", "pattern"]);
function slim(node: unknown, input?: string): unknown {
  if (Array.isArray(node)) return node.map(n => slim(n));
  if (!node || typeof node !== "object") return node;
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (LIMITS.has(key) || (key === "additionalProperties" && value === false)) continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "description" && input === "projectId" && value === PROJECT_ID_HELP) continue;
    if (key === "default" || key === "enum" || key === "const") out[key] = value;
    else if (key === "properties") out[key] = Object.fromEntries(Object.entries(value as Json).map(([name, prop]) => [name, slim(prop, name)]));
    else out[key] = slim(value);
  }
  return out;
}

/** An input's shape with the help, choices and limits left out. An input that takes any value stays {}. */
function shape(node: unknown): Json {
  if (!node || typeof node !== "object" || Array.isArray(node)) return {};
  const src = node as Json;
  const out: Json = {};
  if (src.type !== undefined) out.type = src.type;
  for (const key of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(src[key])) out[key] = (src[key] as unknown[]).map(shape);
  if (src.items !== undefined) out.items = shape(src.items);
  if (src.properties) out.properties = Object.fromEntries(Object.entries(src.properties as Json).map(([name, prop]) => [name, shape(prop)]));
  if (src.additionalProperties && typeof src.additionalProperties === "object") out.additionalProperties = shape(src.additionalProperties);
  return out;
}

/**
 * The default listing's entry for a tool. Every input is still named and required inputs keep their schema.
 * The inputs a tool lists in `detail` keep only their shape (types, array items and property names), so clients
 * that require a type on every input still accept the listing; vibe_list_tools { name } returns the full schema,
 * as its description and the server instructions say, and the handler checks every call against it. A hint is sent only when it differs from the protocol default
 * (read-only false, destructive true, idempotent false, open world true); a read-only tool needs no destructive hint.
 */
function brief(tool: ToolDef) {
  const { name, description, annotations: a, inputSchema } = describe(tool);
  const schema = slim(inputSchema) as Json & { type: "object" };
  for (const at of tool.detail ?? []) {
    const keys = at.split(".");
    const last = keys.pop()!;
    const inside = (node: Json | undefined) => (node?.properties ?? (node?.items as Json | undefined)?.properties) as Record<string, Json> | undefined;
    const owner = inside(keys.reduce<Json | undefined>((node, key) => inside(node)?.[key], schema));
    if (!owner?.[last]) throw new Error(`${name} has no input ${at}`);
    owner[last] = shape(owner[last]);
  }
  const annotations = { title: a.title, ...(a.readOnlyHint ? { readOnlyHint: true } : a.destructiveHint ? {} : { destructiveHint: false }),
    ...(a.idempotentHint ? { idempotentHint: true } : {}), ...(a.openWorldHint ? {} : { openWorldHint: false }) };
  return { name, description, annotations, inputSchema: schema };
}

export function advertised(tools: ToolDef[], profile: string | undefined) {
  return profile === "full" ? tools.map(describe) : tools.filter(t => LEAN_TOOLS.has(t.name)).map(brief);
}

export function catalog(tools: ToolDef[]): ToolDef[] {
  // A read tool that reaches outside only on request counts as local until those arguments ask for it.
  const localRead = (tool: ToolDef, args: Record<string, unknown> = {}) => tool.annotations.readOnlyHint
    && (!tool.annotations.openWorldHint || (tool.openWorldWhen ? !tool.openWorldWhen(args) : false));
  function router(readOnly: boolean): ToolDef {
    const groups = new Map<string, string[]>();
    for (const tool of tools) {
      if (LEAN_TOOLS.has(tool.name) || localRead(tool) !== readOnly) continue;
      const key = group(tool.name);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(tool.name);
    }
    const directory = [...groups].map(([key, names]) => `${key}: ${names.join(" ")}`).join("\n");
    return {
      name: readOnly ? "vibe_read" : "vibe_call",
      description: (readOnly ? "Local reads." : "Writes or network.") + " Inputs: vibe_list_tools.\n" + directory,
      inputSchema: { name: z.string().min(1), arguments: z.record(z.string(), z.unknown()).default({}) },
      annotations: { title: readOnly ? "Read locally" : "Run a tool", readOnlyHint: readOnly,
        destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: !readOnly },
      handler: async (api, args) => {
        const target = lookup(args.name);
        if (target.name === "vibe_call" || target.name === "vibe_read") throw new Error("Choose a tool directly, without another router.");
        const input = args.arguments as Record<string, unknown>;
        if (readOnly && !localRead(target, input)) {
          throw new Error(localRead(target)
            ? `${target.name} with these arguments reaches an external service. Use vibe_call.`
            : `${target.name} can write or access external services. Use vibe_call.`);
        }
        return target.handler(api, input);
      },
    };
  }
  const all: ToolDef[] = [...tools, router(false), router(true), {
    name: "vibe_list_tools",
    description: "List tools. Give name or names for full input schemas, with the help and choices of any input listed with only a type, or brief for one line per tool.",
    inputSchema: { name: z.string().min(1).optional(), names: z.array(z.string().min(1)).min(1).max(20).optional(), brief: z.boolean().optional() },
    annotations: { title: "List tools", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_, args) => {
      if (args.name && args.names) throw new Error("Choose either name or names.");
      const selected = args.name ? [lookup(args.name)] : args.names ? (args.names as string[]).map(lookup) : all;
      if (args.brief) return { count: selected.length, lines: selected.map(t => `${t.name} [${localRead(t) ? "read" : "call"}] ${t.annotations.title}`) };
      if (args.name) return describe(selected[0]);
      if (args.names) return { tools: selected.map(describe) };
      return { count: all.length, tools: all.map(t => ({ name: t.name, title: t.annotations.title, readOnly: t.annotations.readOnlyHint })) };
    },
  }];
  function lookup(name: unknown) {
    const tool = checked.find(t => t.name === name);
    if (!tool) throw new Error(unknownTool(name, checked.map(t => t.name)));
    return tool;
  }
  // Validate at the handler boundary so direct, CLI and nested calls use identical defaults.
  const checked: ToolDef[] = all.map(t => {
    const schema = z.strictObject(t.inputSchema);
    return { ...t, handler: async (api, raw) => {
      const result = schema.safeParse(raw, { error: issue => {
        if (issue.code !== "unrecognized_keys") return;
        const shape = issue.inst instanceof z.ZodObject ? issue.inst.shape : t.inputSchema;
        return `Unknown: ${issue.keys.join(", ")}. Accepted: ${Object.keys(shape).join(", ") || "none"}.`;
      } });
      if (!result.success) {
        const issues = result.error.issues;
        const messages = issues.slice(0, 20).map(issue =>
          [t.name, ...issue.path, issue.message].join(": "));
        if (issues.length > 20) messages.push(`${issues.length - 20} more issues.`);
        throw new Error(messages.join("\n") + `\nFix these arguments and retry. See vibe_list_tools with name "${t.name}".`);
      }
      // Reject conflicting selectors before a handler silently ignores a supplied value.
      const conflicts: string[] = [];
      const only = (key: string, accepted: string[]) => {
        if (raw[key] === undefined) return;
        const ignored = Object.keys(raw).filter(k => !accepted.includes(k) && raw[k] !== undefined);
        if (ignored.length) conflicts.push(`With ${key}, remove ${ignored.join(", ")}. Accepted: ${accepted.join(", ")}.`);
      };
      if (t.name === "vibe_cut_words") {
        only("startWord", ["projectId", "startWord", "endWord", "keep"]);
        only("phrase", ["projectId", "phrase", "nearSec", "occurrence", "occurrenceIn", "keep"]);
        only("occurrence", ["projectId", "phrase", "occurrence", "occurrenceIn", "keep"]);
      }
      if (t.name === "vibe_import_url" || t.name === "vibe_setup_check") only("jobId", ["jobId"]);
      if (conflicts.length) throw new Error(`${t.name}: ${conflicts.join(" ")} Fix these arguments and retry.`);
      return t.handler(api, result.data);
    } };
  });
  return checked;
}
