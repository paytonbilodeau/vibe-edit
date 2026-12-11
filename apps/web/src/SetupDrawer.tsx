import { useEffect, useState } from "react";
import { Check, Copy, Plug, Download } from "lucide-react";
import type { ToolCheckResult, AgentConnectionStatus } from "@vibe-edit/shared";
import { Progress, Sheet } from "./components";
import { api, useStudio } from "./studio";
export type SetupData = {
  tools: ToolCheckResult[];
  computeTips: Record<string, string>;
};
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
    [message, setMessage] = useState("");
  const [tab, setTab] = useState("Tools"),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0);
  useEffect(() => {
    let live = true;
    Promise.all([
      api<SetupData>("setup/tools"),
      api<{ agents: AgentConnectionStatus[] }>("setup/agents"),
    ])
      .then(([t, a]) => {
        if (live) {
          setTools(t);
          setAgents(a.agents);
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
  return (
    <Sheet title="Set Up My Free Editing Tools" close={close}>
      <div className="sheet-body stack">
        <div className="segments">
          {["Tools", "AI connections", "Compute"].map((t) => (
            <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>
        {(error || actionError) && <p role="alert">{error || actionError}</p>}
        {message && <p role="status">{message}</p>}
        {job?.kind === "setup_tool" && <Progress />}
        {tab === "Tools" && (
          <>
            <h3>Free local tools</h3>
            {!tools && !error && <p>Checking installed tools…</p>}
            {tools?.tools.map((t) => (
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
            ))}
            <p>
              Want 3D compositing? You can optionally evaluate and install
              Mirage Tesseract separately under Mirage’s own terms.
            </p>
          </>
        )}
        {tab === "AI connections" && (
          <>
            <h3>Connect an AI subscription</h3>
            <p>Connect through MCP using your existing subscription.</p>
            {agents.map((a) => (
              <article className="setup-item" key={a.id + a.name}>
                <div className="between">
                  <strong>{a.name}</strong>
                  <small>{a.detected ? "Detected" : "Not detected"}</small>
                </div>
                <p>{a.notes}</p>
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
                  {a.mcpConfigured ? "Connected" : "Connect MCP"}
                </button>
              </article>
            ))}
            <button
              onClick={() =>
                void run(() =>
                  copy(
                    "Connect your MCP client to the Vibe Edit local MCP server and check its available editing tools.",
                  ),
                )
              }
            >
              <Copy size={14} />
              Copy setup prompt
            </button>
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
