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
  editable,
  timecode,
  type Tab,
} from "./studio";
import { SetupDrawer, type SetupData } from "./SetupDrawer";
import { Sheet, Progress } from "./components";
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
  } = useStudio();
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
    api<SetupData>("setup/tools")
      .then((d) =>
        setReady(
          d.tools.length > 0 &&
            d.tools.filter((t) => t.required).every((t) => t.installed),
        ),
      )
      .catch(() => setReady(false));
  }, []);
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
      if (
        sheet ||
        editable(e.target) ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.repeat
      )
        return;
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
              disabled={busy}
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
                  {v.name}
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
          <button className="setup-btn" onClick={() => setSheet("setup")}>
            <i className={"dot " + (ready ? "ready" : "")} />
            <span>Setup</span>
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
        {error && !sheet && (
          <div className="error" role="alert">
            {error}
            <button aria-label="Dismiss error" onClick={() => setError("")}>
              <X size={14} />
            </button>
          </div>
        )}
        <Progress />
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
            <ImportSource close={() => setSheet("")} />
            {error && <p role="alert">{error}</p>}
          </div>
        </Sheet>
      )}
      {sheet === "shortcuts" && (
        <Sheet modal title="Keyboard shortcuts" close={() => setSheet("")}>
          <div className="sheet-body stack">
            <div className="shortcuts-grid">
              {[
                ["Space", "Play or pause video"],
                ["J / K / L", "Back 1s / Pause / Play"],
                ["← / →", "Step 1 frame back or forward"],
                ["\\", "Flip instantly between Before (Raw) and After (Edit)"],
                ["Q / W", "Jump to previous or next cut span"],
                ["S", "Toggle selected cut (Cut / Put back)"],
                ["Hold V", "Dictate a voice feedback note"],
                ["/", "Open quick skill chips inside feedback box"],
                ["1 / 2 / 3", "Switch between Studio workflow tabs"],
                ["⌘/Ctrl + / - / 0", "Zoom interface in, out, or reset to 100%"],
                ["?", "Show this keyboard shortcuts reference"],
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
              [...p.versions].reverse().map((v) => (
                <article className="setup-item" key={v.id}>
                  <div className="between">
                    <h3>{v.title}</h3>
                    <code>{v.id}</code>
                  </div>
                  <p>
                    {v.stage.replaceAll("_", " ")} · {timecode(v.durationSec)}
                  </p>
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
              ))
            ) : (
              <p>Versions appear here after the first cut.</p>
            )}
            {job && (
              <details>
                <summary>Latest operation</summary>
                <p>{job.stageLabel}</p>
                <pre>{job.logs.join("\n")}</pre>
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
    if (rapidKeys.has(e.key) && !editable(e.target))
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
createRoot(document.getElementById("root")!).render(
  <StudioProvider>
    <App />
  </StudioProvider>,
);
