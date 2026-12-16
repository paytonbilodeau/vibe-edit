import { useRef, useState, type ReactNode } from "react";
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
import { Player } from "./Player";

const microphones: [Exclude<MicProfile, "off">, string, string][] = [
  ["no_mic", "No mic", "Phone / laptop"],
  ["wireless", "Wireless", "Lav mic"],
  ["dynamic", "Dynamic", "Studio mic"],
  ["shotgun", "Shotgun", "Boom mic"],
  ["podcast", "Podcast", "Warm desk voice"],
  ["broadcast", "Broadcast", "Crisp YouTube"],
];

const cuts: [CutLevel, string, string, string][] = [
  [
    "tight",
    "Tight",
    "Short-form",
    "Fast pace for shorts. Removes pauses, breaths and retakes without clipping words.",
  ],
  [
    "balanced",
    "Balanced",
    "Long-form",
    "Natural pace for longer videos. Removes dead air and keeps the cleanest take, with short pauses and breaths left in.",
  ],
  [
    "conservative",
    "Conservative",
    "Mistakes only",
    "Keeps natural pauses and breaths. Removes only long silences and retakes you call out, like \"cut cut\".",
  ],
];

const LOOK_PRESETS: Array<[string, string]> = [
  ["", "None (use tier grade)"],
  ["clean_rec709", "Clean Rec.709"],
  ["warm_editorial", "Warm Editorial"],
  ["crisp_studio", "Crisp Studio"],
  ["film_matte", "Film Matte"],
  ["teal_orange", "Teal & Orange"],
  ["moody_dark", "Moody Dark"],
  ["high_contrast_mono", "High Contrast Mono"],
];

function MicArt({ type }: { type: MicProfile }) {
  const shapes: Record<MicProfile, ReactNode> = {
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
    podcast: (
      <>
        <rect x="33" y="10" width="20" height="30" rx="10" />
        <path d="M26 28a17 17 0 0 0 34 0M43 45v10M31 55h24" />
      </>
    ),
    broadcast: (
      <>
        <rect x="20" y="16" width="38" height="20" rx="10" />
        <path d="M32 16v20M44 16v20M58 26h10M68 18v34M58 52h18" />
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
  const video = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  if (!project) return <ImportSource />;
  const cfg = project.config;
  function change(value: Partial<ProjectConfig>) {
    void run(() => patch("config", value));
  }
  return (
    <>
      <div className="page-title">
        <div>
          <h1>Set up your cut</h1>
          <p>Choose a pace and run the first cut. Sound and color come after you review it.</p>
        </div>
      </div>
      <div className="submit-grid">
        <section className="panel source">
          <header>
            <Film size={18} />
            <h2>Source footage</h2>
          </header>

          <Player key={project.sourceVideoUrl} project={project} video={video} time={time} onTime={setTime} simple />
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
        </section>
        <section className="panel config">
          <header>
            <SlidersHorizontal size={18} />
            <h2>First cut</h2>
          </header>
          <fieldset disabled={busy}>
            <div className="setting">
              <h3>Pace</h3>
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
              <div className="stack" style={{ gap: 8, marginTop: 12 }}>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={cfg.autoRetakes !== false}
                    onChange={(e) => change({ autoRetakes: e.target.checked })}
                  />
                  Auto-detect retakes &amp; pick the cleanest take
                </label>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={Boolean(cfg.removeFillers)}
                    onChange={(e) => change({ removeFillers: e.target.checked })}
                  />
                  Trim isolated verbal fillers (&quot;um&quot;, &quot;uh&quot;) between pauses
                </label>
              </div>
            </div>
          </fieldset>
          <div className="run-bar">
            <small>
              {project?.cutsPending ? "Review your pending edits first" : "Source ready. Review every cut before sound and color."}
            </small>
            <button
              className="primary"
              disabled={!project || busy || project.cutsPending}
              title={project.cutsPending ? "Render or reset your edits in Review first" : undefined}
              onClick={() =>
                void run(() => launch(endpoint("first-cut"), { config: cfg }))
              }
            >
              Run First Cut <ArrowRight size={16} />
            </button>
          </div>
          <fieldset disabled={busy}>
            <details className="finish-options">
              <summary>
                Audio &amp; color{" "}
                <small>
                  {microphones.find((m) => m[0] === cfg.micProfile)?.[1] || "Raw"} ·{" "}
                  {cfg.colorPreset ? cfg.colorPreset.replace(/_/g, " ") : `${cfg.colorGrade || "normal"} grade`}
                </small>
              </summary>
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
                <div className="mic-grid mic-grid-6">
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
                  Clean the voice with Auphonic (optional, paid)
                </label>
                <small className="setting-help">
                  Needs your own Auphonic key, set as AUPHONIC_API_KEY before Vibe Edit starts. Without a key the
                  built-in cleanup runs.
                </small>
              </div>
              <div className="setting">
                <div className="between">
                  <h3>Color grade</h3>
                </div>
                <small className="setting-help">Log and HDR footage is found and turned into normal color first.</small>
                <Choices<ColorGradeLevel>
                  label="Grade intensity"
                  items={[
                    ["off", "Off"],
                    ["light", "Light"],
                    ["normal", "Normal"],
                    ["heavy", "Heavy"],
                    ["custom", "Custom"],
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
                      custom: "Drive color purely from a Look preset, parametric Look, or custom .cube LUT.",
                    }[cfg.colorGrade || "normal"]
                  }
                </p>
                <label style={{ display: "grid", gap: 5, marginTop: 10 }}>
                  Look preset
                  <select
                    value={cfg.colorPreset || ""}
                    onChange={(e) => change({ colorPreset: e.target.value || null })}
                  >
                    {LOOK_PRESETS.map(([val, label]) => (
                      <option key={val} value={val}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {(cfg.colorGrade === "heavy" || cfg.colorGrade === "custom") && (
                  <label style={{ display: "grid", gap: 5, marginTop: 10 }}>
                    Local .cube LUT path
                    <input
                      key={project?.id}
                      defaultValue={cfg.customLutPath || ""}
                      placeholder="/path/to/look.cube"
                      onBlur={(e) => {
                        if ((cfg.customLutPath || "") !== e.target.value)
                          change({ customLutPath: e.target.value || null });
                      }}
                    />
                  </label>
                )}
              </div>
            </details>
          </fieldset>
        </section>
      </div>
    </>
  );
}
