import { useState } from "react";
import { ArrowRight, Check, Film, SlidersHorizontal } from "lucide-react";
import type {
  ProjectConfig,
  MicProfile,
  CutLevel,
  ColorGradeLevel,
} from "@vibe-edit/shared";
import { useStudio, timecode } from "./studio";
import { Choices } from "./components";
import { ImportSource } from "./ImportSource";
const microphones: [Exclude<MicProfile, "off">, string, string][] = [
  ["no_mic", "No mic", "Phone / laptop"],
  ["wireless", "Wireless", "Lav mic"],
  ["dynamic", "Dynamic", "Studio mic"],
  ["shotgun", "Shotgun", "Boom mic"],
];
const cuts: [CutLevel, string, string, string][] = [
  [
    "tight",
    "Tight",
    "Short-form",
    "Cuts dead air and breaths between phrases for fast short-form pacing.",
  ],
  [
    "balanced",
    "Balanced",
    "Long-form",
    "Trims dead air while keeping natural pauses and breaths. Best default for YouTube.",
  ],
  [
    "conservative",
    "Conservative",
    "Mistakes only",
    "Only removes long dead air and spoken retakes like \"cut cut\" or \"full stop restart\".",
  ],
];
function MicArt({ type }: { type: MicProfile }) {
  const shapes = {
    no_mic: (
      <>
        <rect x="28" y="9" width="31" height="46" rx="5" />
        <path d="M37 14h12M39 49h8M17 29v8m-5-5v3m52-8v13m5-10v7" />
      </>
    ),
    wireless: (
      <>
        <rect x="23" y="21" width="27" height="32" rx="5" />
        <path d="M30 26h12M29 33h14m-10 6h6M44 20v-9m6 19c18 1 7-22 18-20" />
        <rect x="62" y="8" width="9" height="15" rx="4" />
      </>
    ),
    dynamic: (
      <>
        <g transform="rotate(31 44 30)">
          <rect x="33" y="5" width="20" height="34" rx="9" />
          <path d="M34 14h17m-17 6h17m-16 6h15m-13 13v11h10V39" />
        </g>
        <path d="M42 39v12m-11 3h25" />
      </>
    ),
    shotgun: (
      <>
        <g transform="rotate(-28 44 31)">
          <rect x="13" y="22" width="57" height="12" rx="5" />
          <path d="M22 23v7m6-7v7m6-7v7m6-7v7m6-7v7m6-7v7M64 34v6H49v-6M18 34v6h9v-6" />
        </g>
        <path d="M51 36l10 15m-6 0h12" />
      </>
    ),
    off: null,
  };
  return (
    <svg
      viewBox="0 0 86 64"
      aria-hidden="true"
      className="mic-art"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {shapes[type]}
    </svg>
  );
}
export function SubmitTab({ newProject }: { newProject: () => void }) {
  const { project, patch, launch, endpoint, busy, run } = useStudio();
  const [draft, setDraft] = useState<Partial<ProjectConfig>>({
    micProfile: "no_mic",
    cutLevel: "balanced",
    colorGrade: "normal",
    useAuphonicIfConfigured: false,
  });
  const cfg = project?.config || draft;
  function change(value: Partial<ProjectConfig>) {
    if (project) void run(() => patch("config", value));
    else setDraft((prev) => ({ ...prev, ...value }));
  }
  return (
    <>
      <div className="page-title">
        <div>
          <h1>{project ? "Set up your cut" : "Start with a video"}</h1>
          <p>{project ? "Choose the pacing now. Audio and color wait until you lock the cut." : "Your original stays untouched. Try the sample to review two cuts without importing a file."}</p>
        </div>
      </div>
      <div className="submit-grid">
        <section className="panel source">
          <header>
            <Film size={18} />
            <h2>Source footage</h2>
          </header>
          {project ? (
            <>
              <video
                key={project.sourceVideoUrl}
                className="source-video"
                src={project.sourceVideoUrl}
                controls
                preload="metadata"
              />
              <div className="source-details">
                <h3>{project.name}</h3>
                <div className="badges">
                  <code>
                    {project.sourceWidth} × {project.sourceHeight}
                  </code>
                  <code>{project.sourceFps.toFixed(2)} FPS</code>
                  <code>{timecode(project.sourceDurationSec)}</code>
                  {project.colorMetrics?.detectedLog && (
                    <code>{project.colorMetrics.detectedLog} Log</code>
                  )}
                  {project.colorMetrics?.hdrApplied && project.colorMetrics.detectedHdr && (
                    <code>{project.colorMetrics.detectedHdr} to Rec.709</code>
                  )}
                </div>
                <button onClick={newProject}>Import another source</button>
              </div>
            </>
          ) : (
            <ImportSource config={draft} />
          )}
        </section>
        <section className="panel config">
          <header>
            <SlidersHorizontal size={18} />
            <h2>First cut settings</h2>
          </header>
          <fieldset disabled={busy}>
            <div className="setting">
              <div className="between">
                <h3>Microphone</h3>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={cfg.micProfile === "off"}
                    onChange={(e) =>
                      change({
                        micProfile: e.target.checked ? "off" : "no_mic",
                      })
                    }
                  />
                  Raw / Off
                </label>
              </div>
              <div className="mic-grid">
                {microphones.map(([v, name, sub]) => (
                  <button
                    key={v}
                    aria-pressed={cfg.micProfile === v}
                    className="mic-card"
                    onClick={() => change({ micProfile: v })}
                  >
                    <MicArt type={v} />
                    <strong>{name}</strong>
                    <small>{sub}</small>
                    {cfg.micProfile === v && (
                      <Check className="chosen" size={12} />
                    )}
                  </button>
                ))}
              </div>
              <label className="check">
                <input
                  type="checkbox"
                  checked={!!cfg.useAuphonicIfConfigured}
                  onChange={(e) =>
                    change({ useAuphonicIfConfigured: e.target.checked })
                  }
                />
                Use my Auphonic key
              </label>
            </div>
            <div className="setting">
              <h3>Cut &amp; breath level</h3>
              <div className="cut-grid">
                {cuts.map(([v, name, sub]) => (
                  <button
                    key={v}
                    aria-pressed={cfg.cutLevel === v}
                    onClick={() => change({ cutLevel: v })}
                  >
                    <strong>{name}</strong>
                    <small>{sub}</small>
                  </button>
                ))}
              </div>
              <p>{cuts.find((c) => c[0] === cfg.cutLevel)?.[3]}</p>
            </div>
            <div className="setting">
              <div className="between">
                <h3>Color grade</h3>
                <small className="tag">Auto-Log</small>
              </div>
              <Choices<ColorGradeLevel>
                label="Grade intensity"
                items={[
                  ["off", "Off"],
                  ["light", "Light"],
                  ["normal", "Normal"],
                  ["heavy", "Heavy"],
                ]}
                value={cfg.colorGrade || "normal"}
                change={(colorGrade) => change({ colorGrade })}
              />
              <p>
                {
                  {
                    off: "Keep the original camera color.",
                    light: "Clean, subtle Rec.709 correction.",
                    normal: "Balanced contrast and natural skin tones.",
                    heavy: "Stronger cinematic contrast, with an optional .cube LUT.",
                  }[cfg.colorGrade || "normal"]
                }
              </p>
              {cfg.colorGrade === "heavy" && (
                <label>
                  Local .cube LUT path
                  <input
                    key={project?.id}
                    defaultValue={cfg.customLutPath || ""}
                    onBlur={(e) => {
                      if ((cfg.customLutPath || "") !== e.target.value)
                        change({ customLutPath: e.target.value || null });
                    }}
                  />
                </label>
              )}
            </div>
          </fieldset>
          <footer className="run-bar">
            <small>
              {project?.cutsPending ? "Review your pending edits first" : project ? "Source ready" : "Waiting for a video"}
            </small>
            <button
              className="primary"
              disabled={!project || busy || project.cutsPending}
              onClick={() =>
                void run(() => launch(endpoint("first-cut"), { config: cfg }))
              }
            >
              Run First Cut <ArrowRight size={16} />
            </button>
          </footer>
        </section>
      </div>
    </>
  );
}
