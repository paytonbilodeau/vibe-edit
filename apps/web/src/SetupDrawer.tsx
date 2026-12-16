import { useEffect, useState } from "react";
import { Check, Copy, Plug, Download, Sparkles, FolderPlus, Layers } from "lucide-react";
import type {
  ToolCheckResult,
  ToolCategory,
  AgentConnectionStatus,
  SkillSummary,
} from "@vibe-edit/shared";
import { Progress, Sheet } from "./components";
import { api, useStudio } from "./studio";

export type SetupData = {
  tools: ToolCheckResult[];
  categories?: ToolCategory[];
  aiPrompts?: Record<string, string>;
  computeTips: Record<string, string>;
};

const STARTERS: Array<{ id: "threejs" | "html" | "blender" | "hyperframes" | "remotion"; label: string; sub: string }> = [
  { id: "threejs", label: "Three.js 3D", sub: "WebGL alpha plate" },
  { id: "html", label: "HTML Graphic", sub: "Seekable lower-third" },
  { id: "blender", label: "Blender bpy", sub: "Headless 3D script" },
  { id: "hyperframes", label: "HyperFrames", sub: "HTML video engine" },
  { id: "remotion", label: "Remotion", sub: "React composition" },
];

export function SetupDrawer({
  close,
  onReady,
}: {
  close: () => void;
  onReady: (v: boolean) => void;
}) {
  const { run, launch, busy, job, error: actionError } = useStudio(),
    [tools, setTools] = useState<SetupData>(),
    [agents, setAgents] = useState<AgentConnectionStatus[]>([]),
    [skills, setSkills] = useState<SkillSummary[]>([]),
    [message, setMessage] = useState(""),
    [tab, setTab] = useState("Core & Audio"),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    Promise.all([
      api<SetupData>("setup/tools"),
      api<{ agents: AgentConnectionStatus[] }>("setup/agents"),
      api<{ skills: SkillSummary[] }>("skills").catch(() => ({ skills: [] })),
    ])
      .then(([t, a, s]) => {
        if (live) {
          setTools(t);
          setAgents(a.agents);
          setSkills(s.skills);
          onReady(
            t.tools.length > 0 &&
              t.tools.filter((x) => x.required).every((x) => x.installed),
          );
          setError("");
        }
      })
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [job?.status, revision, onReady]);

  async function copy(text: string) {
    await navigator.clipboard.writeText(text);
    setMessage("Copied to clipboard.");
  }

  const byId = new Map((tools?.tools ?? []).map((t) => [t.id, t]));
  const categories = tools?.categories ?? [];
  const coreCats = categories.filter((c) => c.id === "core" || c.id === "audio_speech");
  const motionCats = categories.filter((c) => c.id === "motion_3d" || c.id === "pro_media");

  function renderToolList(cats: ToolCategory[]) {
    if (!tools && !error) return <p>Checking installed tools…</p>;
    return cats.map((cat) => (
      <div className="stack" key={cat.id}>
        <div>
          <h3>{cat.title}</h3>
          <small>{cat.description}</small>
        </div>
        {cat.tools.map((tid) => {
          const t = byId.get(tid);
          if (!t) return null;
          return (
            <article className="setup-item" key={t.id}>
              <div className="between">
                <strong>
                  <i className={"dot " + (t.installed ? "ready" : "")} />
                  {t.name}
                </strong>
                <code>
                  {t.installed
                    ? t.version || "Installed"
                    : t.required
                      ? "Required"
                      : "Optional"}
                </code>
              </div>
              <small>{t.license}</small>
              {!t.installed && (
                <>
                  <code className="command">{t.installHint}</code>
                  <div className="toolbar">
                    <button
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          launch("setup/tools/" + t.id + "/install"),
                        )
                      }
                    >
                      <Download size={14} />
                      Install
                    </button>
                    <button
                      onClick={() => void run(() => copy(t.installHint))}
                    >
                      <Copy size={14} />
                      Copy command
                    </button>
                  </div>
                </>
              )}
            </article>
          );
        })}
      </div>
    ));
  }

  return (
    <Sheet title="Creative Stack & AI Setup" close={close}>
      <div className="sheet-body stack">
        <div className="segments">
          {["Core & Audio", "Motion & 3D", "AI & Skills", "Compute"].map((t) => (
            <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>
        {(error || actionError) && <p role="alert">{error || actionError}</p>}
        {message && <p role="status">{message}</p>}
        {job?.kind === "setup_tool" && <Progress />}

        {tab === "Core & Audio" && renderToolList(coreCats)}

        {tab === "Motion & 3D" && (
          <>
            <article className="setup-item">
              <div className="between">
                <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <FolderPlus size={14} />
                  <span>Scaffold a starter scene</span>
                </strong>
                <small className="tag">Ready to render</small>
              </div>
              <p>Create a working starter in your workspace for Three.js, HTML motion graphics, Blender 3D, HyperFrames, or Remotion.</p>
              <div className="toolbar">
                {STARTERS.map((st) => (
                  <button
                    key={st.id}
                    disabled={busy}
                    title={st.sub}
                    onClick={() =>
                      void run(async () => {
                        const res = await api<{ outDir: string; nextCommand: string }>(
                          "setup/scaffold",
                          "POST",
                          { template: st.id },
                        );
                        setMessage(`Created ${st.label} starter at ${res.outDir}`);
                      })
                    }
                  >
                    {st.label}
                  </button>
                ))}
              </div>
            </article>
            {renderToolList(motionCats)}
          </>
        )}

        {tab === "AI & Skills" && (
          <>
            <h3>Connect MCP &amp; Install Skills</h3>
            <p>
              Use any AI subscription you already pay for. Vibe Edit exposes 65 MCP tools and{" "}
              {skills.length || 28} portable editing skills with zero extra API keys.
            </p>
            <div className="toolbar" style={{ padding: 0 }}>
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await api<{ message: string }>(
                      "setup/agents/all/connect-mcp",
                      "POST",
                      {},
                    );
                    setMessage(res.message);
                    setRevision((v) => v + 1);
                  })
                }
              >
                <Plug size={14} /> Connect MCP (All clients)
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await api<{ message: string }>(
                      "setup/skills/all/install",
                      "POST",
                      {},
                    );
                    setMessage(res.message);
                  })
                }
              >
                <Layers size={14} /> Install {skills.length || 28} Skills (All)
              </button>
            </div>
            {agents.map((a) => (
              <article className="setup-item" key={a.id + a.name}>
                <div className="between">
                  <strong>{a.name}</strong>
                  <small>{a.detected ? "Detected" : "Not detected"}</small>
                </div>
                <p>{a.notes}</p>
                {a.id !== "manual" && (
                  <div className="toolbar">
                    <button
                      disabled={busy || a.mcpConfigured}
                      onClick={() =>
                        void run(async () => {
                          const res = await api<{ message: string }>(
                            "setup/agents/" + a.id + "/connect-mcp",
                            "POST",
                            {},
                          );
                          setMessage(res.message);
                          setRevision((v) => v + 1);
                        })
                      }
                    >
                      {a.mcpConfigured ? <Check size={14} /> : <Plug size={14} />}{" "}
                      {a.mcpConfigured ? "MCP Connected" : "Connect MCP"}
                    </button>
                    {["claude", "codex", "antigravity", "cursor"].includes(a.id) && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            const res = await api<{ message: string }>(
                              "setup/skills/" + a.id + "/install",
                              "POST",
                              {},
                            );
                            setMessage(res.message);
                          })
                        }
                      >
                        <Sparkles size={14} /> Install skills
                      </button>
                    )}
                  </div>
                )}
              </article>
            ))}
            <article className="setup-item">
              <strong>Let your AI set up the full Creative Stack</strong>
              <p>Paste this prompt into Claude, Codex, Antigravity, Cursor, or Grok to install missing tools and verify MCP + skills.</p>
              <div className="toolbar">
                <button
                  onClick={() =>
                    void run(() =>
                      copy(
                        tools?.aiPrompts?.full_stack ||
                          "Run `vibe-edit doctor --json`, install missing Creative Stack tools (FFmpeg, Python, Whisper, Remotion, HyperFrames, Three.js, Playwright, Blender), connect MCP, and install Vibe Edit skills.",
                      ),
                    )
                  }
                >
                  <Copy size={14} /> Copy full-stack AI prompt
                </button>
                <button
                  onClick={() =>
                    void run(() =>
                      copy(
                        tools?.aiPrompts?.motion_3d ||
                          "Set up HyperFrames, Remotion, Three.js, Playwright Chromium, and Blender for Vibe Edit and verify with `vibe-edit doctor`.",
                      ),
                    )
                  }
                >
                  <Copy size={14} /> Copy 3D &amp; Motion prompt
                </button>
              </div>
            </article>
          </>
        )}

        {tab === "Compute" && (
          <>
            <h3>100% free local editing</h3>
            <p>
              {tools?.computeTips.local} Pause background renders while
              recording in OBS to reduce heat and dropped frames.
            </p>
            <h3>Optional cloud offload</h3>
            <p>
              Use your own account. Check current credits and pricing before
              starting a machine.
            </p>
            {[
              ["Modal", "https://modal.com/pricing", "modal"],
              ["Boat.dev", "https://boat.dev", "boat"],
              ["Hetzner VPS", "https://www.hetzner.com/cloud/", "vps"],
            ].map(([name, url, k]) => (
              <article className="setup-item" key={k}>
                <a target="_blank" rel="noreferrer" href={url}>
                  {name} ↗
                </a>
                <p>
                  {tools?.computeTips[k] ||
                    (k === "modal"
                      ? "See eligibility for the $30 free starter credit."
                      : "Bring your own compute account.")}
                </p>
              </article>
            ))}
          </>
        )}
      </div>
    </Sheet>
  );
}
