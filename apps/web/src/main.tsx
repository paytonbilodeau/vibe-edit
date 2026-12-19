import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Moon,
  Sun,
  History,
  ArrowUpRight,
  ChevronDown,
  X,
  Check,
  Folder,
  SlidersHorizontal,
  Keyboard,
} from "lucide-react";
import type { ProjectState } from "@vibe-edit/shared";
import {
  StudioProvider,
  useStudio,
  api,
  timecode,
  type Tab,
} from "./studio";
import { ignoreShortcut, installPointerFocusRelease, typingIn } from "./keys";
import { projectLabels, versionTitle } from "./format";
import { captionTimingText, qaFix } from "./finish";
import { friendlyError } from "./friendly";
import { DesktopUpdates, MacFirstRun } from "./DesktopUpdates";
import { NotesDrop } from "./NotesDrop";
import { SetupDrawer, type SetupData } from "./SetupDrawer";
import { Sheet, Progress, JobBar } from "./components";
import { ImportSource } from "./ImportSource";
import { SubmitTab } from "./SubmitTab";
import { ReviewTab } from "./ReviewTab";
import { MotionTab } from "./MotionTab";
import "@fontsource-variable/instrument-sans/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./style.css";
const tabs: [Tab, string][] = [
  ["submit", "First cut"],
  ["review", "Review"],
  ["motion", "Finish"],
];
function App() {
  const {
    project: p,
    projects,
    select,
    tab,
    setTab,
    error,
    setError,
    job,
    run,
    merge,
    endpoint,
    busy,
    setupJob,
    setupBusy,
    captionTiming,
  } = useStudio();
  const labels = projectLabels(projects);
  const friendly = error ? friendlyError(error) : null;
  const [theme, setTheme] = useState(() =>
      localStorage.getItem("vibe.theme") === "light" ? "light" : "dark",
    ),
    [zoom, setZoom] = useState(() => {
      const saved = Number(localStorage.getItem("vibe.zoom"));
      return Number.isFinite(saved) && saved >= 85 && saved <= 125 ? saved : 100;
    }),
    [sheet, setSheet] = useState(""),
    [ready, setReady] = useState(false);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("vibe.theme", theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.style.fontSize = `${(14 * zoom) / 100}px`;
    localStorage.setItem("vibe.zoom", String(zoom));
  }, [zoom]);
  useEffect(() => {
    const onNativeZoom = (e: Event) => {
      const action = (e as CustomEvent<{ action?: string }>).detail?.action;
      if (action === "in") setZoom((z) => Math.min(125, z + 5));
      else if (action === "out") setZoom((z) => Math.max(85, z - 5));
      else if (action === "reset") setZoom(100);
    };
    window.addEventListener("vibe:zoom", onNativeZoom);
    return () => window.removeEventListener("vibe:zoom", onNativeZoom);
  }, []);
  useEffect(() => {
    const w = window as unknown as {
      __VIBE_DESKTOP__?: boolean;
      __TAURI_INTERNALS__?: unknown;
    };
    if (w.__VIBE_DESKTOP__ || w.__TAURI_INTERNALS__) {
      document.documentElement.dataset.desktop = "true";
    }
  }, []);
  useEffect(() => {
    if (setupBusy) return;
    let live = true;
    api<SetupData>("setup/tools")
      .then((d) => live && setReady(d.summary.ready))
      .catch(() => live && setReady(false));
    return () => { live = false; };
  }, [setupBusy]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        if (e.key === "=" || e.key === "+") {
          e.preventDefault();
          setZoom((z) => Math.min(125, z + 5));
          return;
        }
        if (e.key === "-") {
          e.preventDefault();
          setZoom((z) => Math.max(85, z - 5));
          return;
        }
        if (e.key === "0") {
          e.preventDefault();
          setZoom(100);
          return;
        }
      }
      if (sheet || e.repeat || ignoreShortcut(e)) return;
      if (e.key === "?" && !sheet) {
        e.preventDefault();
        setSheet("shortcuts");
        return;
      }
      const idx = ["1", "2", "3"].indexOf(e.key);
      if (idx >= 0) {
        e.preventDefault();
        setTab(tabs[idx][0]);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [sheet, setTab]);
  return (
    <>
      <header className="studio-header" data-tauri-drag-region>
        <div className="brand-group">
          <img
            className="brand"
            src={"/brand/vibe-edit-logo-on-" + theme + ".svg"}
            alt="Vibe Edit"
          />
          <div className="project-select">
            <Folder size={14} />
            <select
              aria-label="Project selector"
              value={p?.id || ""}
              onChange={(e) => {
                if (e.target.value === "__new") setSheet("new");
                else {
                  const picked = projects.find((v) => v.id === e.target.value);
                  if (picked) select(picked);
                }
              }}
            >
              {!p && <option value="">Projects</option>}
              {projects.map((v) => (
                <option key={v.id} value={v.id}>
                  {labels.get(v.id) || v.name}
                </option>
              ))}
              <option value="__new">+ New Project</option>
            </select>
            <ChevronDown size={12} />
          </div>
        </div>
        <nav className="workflow" aria-label="Editing workflow">
          <div
            className="tab-indicator"
            style={{
              transform:
                "translateX(" +
                tabs.findIndex((t) => t[0] === tab) * 100 +
                "%)",
            }}
          />
          {tabs.map(([key, title], i) => (
            <button
              key={key}
              aria-current={tab === key ? "step" : undefined}
              onClick={() => setTab(key)}
            >
              <span className="tab-num">
                {(key === "submit" &&
                  p?.versions.some((v) => v.stage === "first_cut")) ||
                (key === "review" && p?.cutLocked) ? (
                  <Check size={11} />
                ) : (
                  i + 1
                )}
              </span>
              <span>{title}</span>
            </button>
          ))}
        </nav>
        <div className="head-tools">
          <div className="update-slot" id="vibe-update-slot">
            <DesktopUpdates setSheet={setSheet} />
          </div>
          <button
            className="setup-btn"
            onClick={() => setSheet("setup")}
            title={setupBusy ? (setupJob?.stageLabel || "Installing") : ready ? "All required tools are installed" : "Some required tools are missing"}
          >
            <i className={"dot " + (ready ? "ready" : "") + (setupBusy ? " working" : "")} />
            <span>{setupBusy && setupJob && sheet !== "setup" && sheet !== "history" ? `Setup ${Math.round(setupJob.progressPct)}%` : "Setup"}</span>
            <SlidersHorizontal size={14} />
          </button>
          <button
            className="icon-button"
            title="Keyboard shortcuts (?)"
            aria-label="Open keyboard shortcuts"
            onClick={() => setSheet("shortcuts")}
          >
            <Keyboard size={16} />
          </button>
          <button
            className="icon-button"
            title={
              "Switch to " + (theme === "dark" ? "light" : "dark") + " mode"
            }
            aria-label="Toggle light or dark theme"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <a
            className="community"
            href="https://vibeeditors.com"
            target="_blank"
            rel="noreferrer"
          >
            Vibe Editors <ArrowUpRight size={12} />
          </a>
        </div>
      </header>
      <main className="workspace">
        {p && <div className="workspace-line">
          <span>
            <i className="workspace-glyph" /> {tab === "submit" ? "First cut" : tab === "review" ? "Review" : "Finish"} <b>/</b>{" "}
            <strong>{p?.name || "New project"}</strong>
          </span>
          {p && <button className="history-btn" onClick={() => setSheet("history")}>
            <History size={14} />
            History
          </button>}
        </div>}
        {friendly && !sheet && (
          <div className="error" role="alert" title={friendly.raw !== friendly.text ? friendly.raw : undefined}>
            <span>{friendly.text}</span>
            {friendly.action === "setup" && (
              <button className="error-action" onClick={() => { setError(""); setSheet("setup"); }}>
                Open Setup
              </button>
            )}
            <button aria-label="Dismiss error" onClick={() => setError("")}>
              <X size={14} />
            </button>
          </div>
        )}
        <NotesDrop />
        <Progress />
        {!p && !sheet && <MacFirstRun />}
        {sheet === "new" && !p ? null : tab === "submit" ? (
          <SubmitTab key={p?.id || "new"} newProject={() => setSheet("new")} />
        ) : tab === "review" ? (
          <ReviewTab />
        ) : (
          <MotionTab key={p?.id || "new"} />
        )}
      </main>
      {sheet === "new" && (
        <Sheet modal title="New project" close={() => setSheet("")}>
          <div className="sheet-body">
            {friendly && (
              <div className="error sheet-error" role="alert">
                <span>{friendly.text}</span>
                {friendly.action === "setup" && (
                  <button className="error-action" onClick={() => { setError(""); setSheet("setup"); }}>
                    Open Setup
                  </button>
                )}
              </div>
            )}
            <ImportSource close={() => setSheet("")} />
          </div>
        </Sheet>
      )}
      {sheet === "shortcuts" && (
        <Sheet modal title="Keyboard shortcuts" close={() => setSheet("")}>
          <div className="sheet-body stack">
            <div className="shortcuts-grid">
              {[
                ["Space", "Play or pause"],
                ["J / K / L", "Back 1s / Pause / Play"],
                ["← / →", "Step 1 frame back or forward"],
                ["\\", "Flip between Before (Raw) and After (Edit)"],
                ["Q / W", "Jump to the previous or next cut"],
                ["S", "Cut or put back the selected cut"],
                ["Drag on waveform", "Select a span to cut or keep"],
                ["Hold V", "Dictate a note"],
                ["/", "Show skills in the note box; type to filter"],
                ["Esc", "Leave draw mode or close a panel"],
                ["1 / 2 / 3", "Switch tabs"],
                ["⌘/Ctrl + / - / 0", "Zoom in, out, or reset to 100%"],
                ["?", "Show this list"],
              ].map(([k, desc]) => (
                <div className="shortcut-row" key={k}>
                  <kbd>{k}</kbd>
                  <span>{desc}</span>
                </div>
              ))}
            </div>
          </div>
        </Sheet>
      )}
      {sheet === "setup" && (
        <SetupDrawer onReady={setReady} close={() => setSheet("")} />
      )}
      {sheet === "history" && (
        <Sheet title="Version history" close={() => setSheet("")}>
          <div className="sheet-body stack">
            {p?.versions.length ? (
              [...p.versions].reverse().map((v) => {
                const fix = qaFix(v.needsFix);
                const timing = captionTimingText(captionTiming({ versionId: v.id, url: v.videoUrl }));
                return (
                <article className="setup-item" key={v.id}>
                  <div className="between">
                    <h3>{versionTitle(v)}</h3>
                    <code className={fix ? "needs-fix-chip" : undefined}>
                      {v.id}
                      {fix && " · needs a fix"}
                    </code>
                  </div>
                  <p>
                    {v.stage.replaceAll("_", " ")} · {timecode(v.durationSec)}
                  </p>
                  {fix && (
                    <p className="needs-fix-line">
                      <strong>Needs a fix:</strong> {fix.reason}. {fix.step}
                    </p>
                  )}
                  {timing && <p className={timing.passed ? undefined : "needs-fix-line"}>{timing.detail}</p>}
                  <button
                    disabled={busy || p.cutsPending || v.id === p.activeVersionId}
                    onClick={() =>
                      void run(async () => {
                        const d = await api<{ project: ProjectState }>(
                          endpoint("versions/" + v.id + "/restore"),
                          "POST",
                          {},
                        );
                        merge(d.project);
                        setSheet("");
                      })
                    }
                  >
                    {v.id === p.activeVersionId
                      ? "Active version"
                      : "Restore as new version"}
                  </button>
                </article>
                );
              })
            ) : (
              <p>Versions appear here after the first cut.</p>
            )}
            {setupJob && (setupBusy || setupJob.status === "failed") && <JobBar job={setupJob} compact />}
            {job && (
              <details>
                <summary>Latest operation</summary>
                <p>{job.stageLabel}</p>
                <details><summary>Details</summary><pre>{job.logs.join("\n")}</pre></details>
              </details>
            )}
            {error && <p role="alert">{error}</p>}
          </div>
        </Sheet>
      )}
    </>
  );
}
const rapidKeys = new Set([
  " ",
  "j",
  "k",
  "l",
  "q",
  "w",
  "s",
  "\\",
  "ArrowLeft",
  "ArrowRight",
  "1",
  "2",
  "3",
]);
window.addEventListener(
  "keydown",
  (e) => {
    if (rapidKeys.has(e.key) && !typingIn(e.target))
      document.documentElement.dataset.keyboard = "true";
  },
  { capture: true },
);
window.addEventListener(
  "pointerdown",
  () => {
    delete document.documentElement.dataset.keyboard;
  },
  { capture: true },
);
installPointerFocusRelease();
createRoot(document.getElementById("root")!).render(
  <StudioProvider>
    <App />
  </StudioProvider>,
);
