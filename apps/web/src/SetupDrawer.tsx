import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, Download, ExternalLink, FolderPlus, Play, Plug, RefreshCw, Wrench } from "lucide-react";
import type { AiClientStatus, SetupReport, ToolCheckResult, ToolInstallPlan, ToolStatus } from "@vibe-edit/shared";
import { JobBar, Sheet } from "./components";
import { api, useStudio } from "./studio";
import { installActivity } from "./format";
import { atLogEnd, setupPreview, type SetupPlan } from "./setup";

const WAIT = "Waiting for the current install to finish";

export type SetupData = SetupReport & { summary: { state?: "ready" | "sound_only" | "not_ready" } };

const TABS = [
  { id: "core", label: "Core" },
  { id: "audio_speech", label: "Speech and audio" },
  { id: "motion_3d", label: "Motion and 3D" },
  { id: "pro_media", label: "Framing and sources" },
  { id: "clients", label: "AI clients" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const STATUS: Record<ToolStatus, string> = {
  ok: "Ready",
  missing: "Not installed",
  outdated: "Update needed",
  broken: "Broken",
  inactive: "Not active",
  not_applicable: "Not for this computer",
};

const STARTERS = [
  { id: "html", label: "HTML" },
  { id: "threejs", label: "Three.js" },
  { id: "blender", label: "Blender" },
  { id: "hyperframes", label: "HyperFrames" },
  { id: "remotion", label: "Remotion" },
] as const;

/** A pending action waiting for the user to approve the exact commands or file changes. */
interface Pending {
  key: string;
  title: string;
  lines: string[];
  files?: string[];
  notes: string[];
  confirmLabel: string;
  run: () => Promise<unknown>;
}

function Plan({ plan }: { plan: ToolInstallPlan }) {
  if (!plan.commandLines.length && !plan.downloadUrl && !plan.notes.length) return null;
  return (
    <div className="setup-plan">
      <span className="setup-plan-label">{plan.commandLines.length ? "Dry run: these commands would run" : "Manual step"}</span>
      {plan.commandLines.map((l) => (
        <code key={l}>{l}</code>
      ))}
      {plan.downloadUrl && (
        <a href={plan.downloadUrl} target="_blank" rel="noreferrer">
          {plan.downloadUrl} <ExternalLink size={12} />
        </a>
      )}
      {plan.notes.map((n) => (
        <small key={n}>{n}</small>
      ))}
    </div>
  );
}

function DocsLink({ href }: { href: string }) {
  return (
    <a className="setup-docs" href={href} target="_blank" rel="noreferrer" title="Docs">
      Docs <ExternalLink size={11} />
    </a>
  );
}

function StatusPill({ status, label }: { status: string; label: string }) {
  return <span className={"setup-pill " + status}>{label}</span>;
}

function InstallLog({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLPreElement>(null);
  // Keep the lines under the reader even when the server rotates its log.
  const [paused, setPaused] = useState<string[] | null>(null);
  useLayoutEffect(() => {
    if (!paused && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines, paused]);
  return (
    <pre className="setup-log" ref={ref} aria-label="Install log" tabIndex={0}
      onScroll={(e) => setPaused(atLogEnd(e.currentTarget) ? null : paused ?? lines)}>
      {(paused ?? lines).join("\n")}
    </pre>
  );
}

export function SetupDrawer({ close, onReady }: { close: () => void; onReady: (v: boolean) => void }) {
  // Installs run as their own background job: they never block projects, and projects never block them.
  const { run, launch, setupJob, setupBusy: busy, id: projectId, error: actionError } = useStudio(),
    [report, setReport] = useState<SetupData>(),
    [tab, setTab] = useState<TabId>("core"),
    [pending, setPending] = useState<Pending | null>(null),
    [planning, setPlanning] = useState(false),
    [message, setMessage] = useState(""),
    [error, setError] = useState(""),
    [starter, setStarter] = useState<{ dir: string; template: string; warnings: string[] } | null>(null),
    [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    api<SetupData>("setup/tools")
      .then((r) => {
        if (!live) return;
        setReport(r);
        onReady(Boolean(r.summary?.ready));
        setError(r.error ?? "");
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [setupJob?.finishedAt, revision, onReady]);

  async function copy(text: string, what = "Copied") {
    await navigator.clipboard.writeText(text);
    setMessage(`${what} to the clipboard.`);
  }

  const byId = new Map((report?.tools ?? []).map((t) => [t.id, t]));

  function askInstall(t: ToolCheckResult, method?: string, plan?: ToolInstallPlan | null) {
    const p = plan ?? t.install;
    if (!p) return;
    setMessage("");
    setPending({
      key: t.id,
      title: `${t.action === "repair" ? "Repair" : "Install"} ${t.name}`,
      lines: p.commandLines,
      notes: p.needsSudo ? [...p.notes, "This needs admin rights. If it stops at a password prompt, run the command yourself."] : p.notes,
      confirmLabel: "Run these commands",
      run: () => launch(`setup/tools/${t.id}/install`, { confirm: true, ...(method ? { method } : {}) }),
    });
  }

  async function askSetup() {
    setPlanning(true);
    setPending(null);
    setMessage("");
    setError("");
    try {
      const { plan } = await api<{ plan: SetupPlan & { installs: { notes?: string[] } } }>("setup/run", "POST", {});
      const preview = setupPreview(plan);
      setPending({
        key: "full",
        title: "Setup preview",
        ...preview,
        notes: [...preview.notes, ...(plan.installs.notes ?? [])],
        confirmLabel: "Run setup",
        run: () => launch("setup/run", { confirm: true }),
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPlanning(false);
    }
  }

  async function askRecommended() {
    const plan = await api<{ commandLines: string[]; message: string; notes?: string[] }>("setup/tools/recommended/install", "POST", {});
    if (!plan.commandLines.length) {
      setMessage(plan.message);
      return;
    }
    setPending({
      key: "recommended",
      title: "Install the recommended core set",
      lines: plan.commandLines,
      notes: [plan.message, ...(plan.notes ?? [])],
      confirmLabel: "Run these commands",
      run: () => launch("setup/tools/recommended/install", { confirm: true }),
    });
  }

  async function askConnect(target: string, label: string) {
    type One = { ok: boolean; action?: string; message: string; configPath?: string };
    const res = await api<One & { results?: Record<string, One> }>(`setup/clients/${target}/connect`, "POST", { dryRun: true });
    const rows = res.results ? Object.values(res.results) : [res];
    const changes = rows.filter((r) => r.ok && r.action !== "unchanged");
    if (!changes.length) {
      setMessage(rows.map((r) => r.message).join(" ") || res.message);
      return;
    }
    setPending({
      key: "connect-" + target,
      title: `Connect ${label}`,
      lines: changes.map((r) => r.configPath ?? ""),
      notes: ["Each file is backed up first. Other servers in it are kept.", ...rows.filter((r) => !r.ok).map((r) => r.message)],
      confirmLabel: "Write these files",
      run: async () => {
        const done = await api<{ message: string }>(`setup/clients/${target}/connect`, "POST", {});
        setMessage(done.message);
        setRevision((v) => v + 1);
      },
    });
  }

  function confirmBox(key: string) {
    if (!pending || pending.key !== key) return null;
    return (
      <div className="setup-confirm" role="group" aria-label={pending.title}>
        <strong>{pending.title}</strong>
        {pending.lines.map((l, i) => <code key={i}>{l}</code>)}
        {pending.files?.map((file) => <code key={file}>{file}</code>)}
        {pending.notes.filter(Boolean).map((n) => (
          <small key={n}>{n}</small>
        ))}
        <div className="toolbar">
          <button
            className="primary"
            disabled={busy || planning}
            title={busy ? WAIT : undefined}
            onClick={() =>
              void run(async () => {
                const p = pending;
                setPending(null);
                await p.run();
              })
            }
          >
            <Play size={14} /> {pending.confirmLabel}
          </button>
          <button onClick={() => setPending(null)}>Cancel</button>
          {pending.lines.length > 0 && (
            <button onClick={() => void run(() => copy(pending.lines.join("\n"), "Commands copied"))}>
              <Copy size={14} /> Copy
            </button>
          )}
        </div>
      </div>
    );
  }

  function toolRow(t: ToolCheckResult) {
    const status = (t.status ?? (t.installed ? "ok" : "missing")) as ToolStatus;
    const plan = t.install;
    const needsWork = status !== "ok" && status !== "not_applicable";
    const isDownload = plan && !plan.commandLines.length && plan.downloadUrl;
    return (
      <article className={"setup-row " + status} key={t.id}>
        <div className="setup-row-head">
          <strong>{t.name}</strong>
          {t.version && status !== "missing" && <code>{t.version}</code>}
          {t.docsUrl && <DocsLink href={t.docsUrl} />}
          <StatusPill status={status} label={STATUS[status]} />
        </div>
        {t.unlocks && <p className="setup-unlocks">{t.unlocks}</p>}
        {needsWork && t.detail && <small className={"setup-detail " + (status === "missing" ? "" : "warn")}>{t.detail}</small>}
        {needsWork && plan && <Plan plan={plan} />}
        {needsWork && plan && (plan.commandLines.length > 0 || isDownload) && (
        <div className="toolbar">
          {plan.commandLines.length > 0 && (
            <button disabled={busy} title={busy ? WAIT : undefined} onClick={() => askInstall(t)}>
              {t.action === "repair" ? <Wrench size={14} /> : <Download size={14} />}
              {t.action === "repair" ? "Repair" : "Install"}
            </button>
          )}
          {isDownload && (
            <a className="button-link" href={plan.downloadUrl} target="_blank" rel="noreferrer">
              <Download size={14} /> Download
            </a>
          )}
          {t.packageManagerInstall?.commandLines.length ? (
            <button disabled={busy} title={busy ? WAIT : undefined} onClick={() => askInstall(t, "package_manager", t.packageManagerInstall)}>
              <Download size={14} /> Use {t.packageManagerInstall.manager ?? "package manager"}
            </button>
          ) : null}
        </div>
        )}
        {t.id === "hw-encoders" && encoderList()}
        {confirmBox(t.id)}
      </article>
    );
  }

  /** The encoder details sit in the one hardware encoder row, not in a second card. */
  function encoderList() {
    if (!report?.encoders.length) return null;
    return (
      <div className="setup-encoders">
        {report.encoders.map((e) => (
          <div className="between setup-encoder" key={e.id}>
            <span>{e.name}</span>
            <StatusPill
              status={e.usable ? "ok" : e.compiled.length ? "broken" : "not_applicable"}
              label={e.usable ? "Works" : e.compiled.length ? "Built in, not working" : "Not in this FFmpeg"}
            />
          </div>
        ))}
        <small>{report.computeTips.local}</small>
      </div>
    );
  }

  function clientRow(c: AiClientStatus) {
    const [state, label] = c.current
      ? ["ok", "Connected"]
      : c.configured
        ? ["outdated", "Other install"]
        : c.detected
          ? ["missing", "Not connected"]
          : ["not_applicable", "Not found"];
    return (
      <article className={"setup-row " + state} key={c.id}>
        <div className="setup-row-head">
          <strong>{c.name}</strong>
          <code>{c.format.toUpperCase()}</code>
          <DocsLink href={c.docsUrl} />
          <StatusPill status={state} label={label} />
        </div>
        <small className="setup-path">{c.configPath}</small>
        {c.configError && <small className="setup-detail">{c.configError}</small>}
        {c.skillsDir && <small>Skills: {c.skillsInstalled ? "installed" : "not installed"} in {c.skillsDir}</small>}
        {!c.current && (
          <div className="toolbar">
            <button disabled={busy} title={busy ? WAIT : undefined} onClick={() => void run(() => askConnect(c.id, c.name))}>
              <Plug size={14} /> {c.configured ? "Update" : "Connect"}
            </button>
          </div>
        )}
        {confirmBox("connect-" + c.id)}
      </article>
    );
  }

  const group = report?.groups.find((g) => g.id === tab);
  const rows = (group?.tools ?? []).map((tid) => byId.get(tid)).filter((t): t is ToolCheckResult => Boolean(t));
  const missingCore = report?.recommended.missing ?? [];
  const clients = [...(report?.clients ?? [])].sort((a, b) => Number(b.detected) - Number(a.detected));
  const detectedOpen = clients.filter((c) => c.detected && !c.current).length;
  const result = setupJob?.status === "succeeded" ? setupJob.result as {
    outputPath?: string; importedPath?: string;
    summary?: unknown; message?: string; sample?: { ok: boolean; message: string };
  } | undefined : undefined;
  const activity = busy && setupJob && installActivity(setupJob.logs);

  return (
    <Sheet title="Setup" close={close}>
      <div className="sheet-body stack setup">
        <div className="between setup-summary">
          <span>
            <i className={"dot " + (report?.summary.ready ? "ready" : "")} />
            {!report ? "Checking this computer" : report.summary.ready ? "Ready to edit"
              : report.summary.state === "sound_only" ? "Sound only" : "Core tools missing"}
            {report && <small> {report.summary.ok} ready, {report.summary.missing} not installed</small>}
          </span>
          <button className="icon-button" aria-label="Check again" title="Check again" onClick={() => setRevision((v) => v + 1)}>
            <RefreshCw size={15} />
          </button>
        </div>
        <div className="segments" role="tablist">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-pressed={t.id === tab} aria-selected={t.id === tab} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
        {(error || actionError) && <p role="alert">{error || actionError}</p>}
        {message && <p role="status">{message}</p>}
        {setupJob && setupJob.status !== "succeeded" && <JobBar job={setupJob} compact />}
        {activity && <small className="setup-activity" role="status">{activity}</small>}
        {setupJob && (busy || setupJob.status === "failed") && setupJob.logs.length > 0 && (
          <InstallLog key={setupJob.id} lines={setupJob.logs} />
        )}
        {busy && <small className="setup-wait">Setup continues in the background. Close this panel to switch projects or keep editing.</small>}
        {result?.summary != null && (
          <p role="status">{result.sample?.ok === false ? result.sample.message : result.message}</p>
        )}
        {result?.outputPath && (
          <p role="status">
            Plate ready: <code>{result.importedPath ?? result.outputPath}</code>
          </p>
        )}
        {!report && !error && <p>Checking installed tools...</p>}

        {tab === "core" && report && (
          <article className="setup-card">
            <div className="between">
              <strong>Recommended core set</strong>
              <StatusPill status={missingCore.length ? "missing" : "ok"} label={missingCore.length ? `${missingCore.length} to install` : "Installed"} />
            </div>
            <p>{report.recommended.ids.map((i) => byId.get(i)?.name ?? i).join(", ")}</p>
            <p>Install missing tools, connect detected AI apps, add the core skills and try a sample cut.</p>
            <div className="toolbar">
              <button className="primary" disabled={busy || planning} title={busy ? WAIT : undefined} onClick={() => void askSetup()}>
                <Wrench size={14} /> {planning ? "Checking setup..." : "Preview setup"}
              </button>
              {missingCore.length > 0 && (
                <button disabled={busy || planning} title={busy ? WAIT : undefined} onClick={() => void run(askRecommended)}>
                  <Download size={14} /> Install tools only
                </button>
              )}
            </div>
            {confirmBox("full")}
            {confirmBox("recommended")}
          </article>
        )}

        {tab === "motion_3d" && (
          <article className="setup-card">
            <div className="between">
              <strong className="setup-title">
                <FolderPlus size={14} /> Starters
              </strong>
              <small className="tag">3 second test plate</small>
            </div>
            <p>A runnable starter in your workspace. Render its plate to check the stack end to end{projectId ? "; the plate is added to this project's exports" : ""}.</p>
            <div className="toolbar">
              {STARTERS.map((s) => (
                <button
                  key={s.id}
                  disabled={busy}
                  title={busy ? WAIT : undefined}
                  onClick={() =>
                    void run(async () => {
                      const res = await api<{ outDir: string; warnings?: string[] }>("setup/scaffold", "POST", { template: s.id });
                      setStarter({ dir: res.outDir, template: s.label, warnings: res.warnings ?? [] });
                      setMessage("");
                    })
                  }
                >
                  {s.label}
                </button>
              ))}
            </div>
            {starter && (
              <div className="setup-confirm">
                <strong>{starter.template} starter created</strong>
                <code>{starter.dir}</code>
                {starter.warnings.map((w) => (
                  <small key={w}>{w}</small>
                ))}
                <div className="toolbar">
                  <button
                    className="primary"
                    disabled={busy}
                    title={busy ? WAIT : undefined}
                    onClick={() => void run(() => launch("setup/starters/render", { dir: starter.dir, ...(projectId ? { projectId } : {}) }))}
                  >
                    <Play size={14} /> Render test plate
                  </button>
                  <button onClick={() => void run(() => copy(starter.dir, "Folder path copied"))}>
                    <Copy size={14} /> Copy path
                  </button>
                </div>
              </div>
            )}
          </article>
        )}

        {tab !== "clients" && rows.map(toolRow)}

        {tab === "core" && report && report.encoders.length > 0 && !rows.some((t) => t.id === "hw-encoders") && (
          <article className="setup-card">
            <strong>Hardware video encoders</strong>
            {encoderList()}
          </article>
        )}

        {tab === "clients" && report && (
          <>
            <article className="setup-card">
              <strong>Connect your AI</strong>
              <p>Adds the Vibe Edit MCP server to each app in its own config format and installs the editing skills. Files are backed up first.</p>
              <div className="toolbar">
                <button
                  className="primary"
                  disabled={busy || !detectedOpen}
                  title={busy ? WAIT : detectedOpen ? undefined : "Every app found on this computer is already connected"}
                  onClick={() => void run(() => askConnect("detected", "every detected app"))}>
                  <Plug size={14} /> Connect detected ({detectedOpen})
                </button>
                <button onClick={() => void run(() => copy(report.setupPrompt, "Setup prompt copied"))}>
                  <Copy size={14} /> Copy setup prompt
                </button>
              </div>
              {confirmBox("connect-detected")}
              <details>
                <summary>Setup prompt for any AI with a terminal</summary>
                <pre>{report.setupPrompt}</pre>
              </details>
            </article>
            {clients.map(clientRow)}
          </>
        )}
      </div>
    </Sheet>
  );
}
