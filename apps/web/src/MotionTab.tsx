import { notesForVersion } from "@vibe-edit/shared";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  Undo2,
  Square,
  Circle,
  PenLine,
  MoveUpRight,
  MapPin,
  Download,
  Copy,
  Check,
  Palette,
  Music,
  Scissors,
  Captions,
  Pencil,
} from "lucide-react";
import type {
  FrameMark,
  NormalizedPoint,
  ProjectState,
  VersionRecord,
} from "@vibe-edit/shared";
import { api, useStudio } from "./studio";
import { Player } from "./Player";
import { Choices, Empty } from "./components";
import { Library } from "./Library";
import { StyleLab } from "./StyleLab";
import { Feedback, useNotes, type DraftMarks } from "./Feedback";
import { typingIn } from "./keys";
import { EditsView } from "./EditsPanel";
function paint(
  ctx: CanvasRenderingContext2D,
  marks: FrameMark[],
  w: number,
  h: number,
) {
  for (const mark of marks) {
    if (!mark.points.length) continue;
    const points = mark.points.map((p) => ({ x: p.x * w, y: p.y * h })),
      a = points[0],
      b = points[points.length - 1],
      stroke = Math.max(2, w * 0.004);
    ctx.strokeStyle = mark.color;
    ctx.fillStyle = mark.color;
    ctx.lineWidth = stroke;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    if (mark.kind === "circle") {
      ctx.ellipse(
        (a.x + b.x) / 2,
        (a.y + b.y) / 2,
        Math.max(1, Math.abs(b.x - a.x) / 2),
        Math.max(1, Math.abs(b.y - a.y) / 2),
        0,
        0,
        Math.PI * 2,
      );
    } else if (mark.kind === "box") {
      ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
    } else if (mark.kind === "point") {
      ctx.arc(a.x, a.y, stroke * 2.3, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.moveTo(a.x, a.y);
      for (const p of points.slice(1)) ctx.lineTo(p.x, p.y);
      if (mark.kind === "arrow") {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        for (const offset of [-0.52, 0.52]) {
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(
            b.x - stroke * 5 * Math.cos(angle + offset),
            b.y - stroke * 5 * Math.sin(angle + offset),
          );
        }
      }
    }
    ctx.stroke();
  }
}
export function MotionTab() {
  const { project, launch, endpoint, run, busy, setTab } = useStudio(),
    [view, setView] = useState("Video & feedback"),
    version = project?.versions.find((v) => v.id === project.activeVersionId);
  const p = project;
  const openNotes = p && version ? notesForVersion(p, version.id, "review").length : 0;
  return (
    <>
      <div className="subnav finish-nav">
        <h1>Finish</h1>
        <Choices
          label="Motion workspace"
          items={["Video & feedback", "Edits", "Library & beats", "Style Lab"].map(
            (v) => [v, v],
          )}
          value={view}
          change={setView}
        />
      </div>
      {view === "Edits" ? (
        <EditsView />
      ) : view === "Library & beats" ? (
        <Library />
      ) : view === "Style Lab" ? (
        <StyleLab />
      ) : project?.cutLocked && version ? (
        <MotionStage
          key={project.id + version.id}
          p={project}
          version={version}
        />
      ) : p && version && version.stage !== "raw" ? (
        <Empty>
          <p>
            Lock the cut to master the sound and color, then draw notes on the finished video here. Library and Style Lab
            work now.
          </p>
          <div className="toolbar">
            <button
              className="primary"
              disabled={busy || p.cutsPending}
              title={p.cutsPending ? "Render or reset your cut edits in Review first" : undefined}
              onClick={() =>
                void run(() =>
                  launch(endpoint("lock-cut"), {
                    micProfile: p.config.micProfile,
                    colorGrade: p.config.colorGrade,
                    colorPreset: p.config.colorPreset || undefined,
                    colorLook: p.config.colorLook || undefined,
                    fromLog: p.config.fromLog || undefined,
                    targetLufs: p.config.targetLufs,
                    customLutPath: p.config.customLutPath || undefined,
                  }),
                )
              }
            >
              Lock and master
            </button>
            <button onClick={() => setTab("review")}>Back to Review</button>
            {openNotes > 0 && (
              <small>
                {openNotes} review note{openNotes === 1 ? "" : "s"} not applied
              </small>
            )}
          </div>
        </Empty>
      ) : (
        <Empty>Make the first cut, then lock it to finish here. Library and Style Lab work now.</Empty>
      )}
    </>
  );
}
interface ExportItem {
  name: string;
  sizeBytes: number;
  format: string;
  createdAt: string;
  url: string;
  filePath: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function MotionStage({
  p,
  version,
}: {
  p: ProjectState;
  version: VersionRecord;
}) {
  const { launch, endpoint, busy, run, job, setError } = useStudio(),
    { remove } = useNotes(p);
  const video = useRef<HTMLVideoElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    stroke = useRef<FrameMark | null>(null),
    stamp = useRef(0),
    saving = useRef(false);
  const [kind, setKind] = useState<FrameMark["kind"]>("circle"),
    [color, setColor] = useState("#72DFA5"),
    [time, setTime] = useState(0),
    [anchor, setAnchor] = useState(0),
    [playing, setPlaying] = useState(false),
    [format, setFormat] = useState("fcpxml"),
    [exportsList, setExportsList] = useState<ExportItem[]>([]),
    [copiedPath, setCopiedPath] = useState(""),
    [scopeData, setScopeData] = useState<{
      timeSec: number;
      detectedLog: string | null;
      detectedHdr: string | null;
      luma: { p10: number; p50: number; p90: number };
      clipPct: { black: number; white: number };
      saturation: number;
      skin?: { angleDeg: number | null; coherence: number | null };
      scopes?: { histogram: { luma: number[] } };
    } | null>(null),
    [lookPreset, setLookPreset] = useState(p.config.colorPreset || "warm_editorial"),
    [musicPath, setMusicPath] = useState(""),
    [drawing, setDrawing] = useState(false),
    [draft, setDraft] = useState<DraftMarks | null>(null),
    [focusSignal, setFocusSignal] = useState(0);
  // Escape leaves draw mode, unless the user is typing in a field.
  useEffect(() => {
    if (!drawing) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || typingIn(e.target) || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      stroke.current = null;
      setDrawing(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [drawing]);

  useEffect(() => {
    let active = true;
    api<{ exports: ExportItem[] }>("projects/" + p.id + "/exports")
      .then((res) => {
        if (active) setExportsList(res.exports);
      })
      .catch(() => { if (active) setError("Couldn’t read the export folder. Check project storage."); });
    return () => {
      active = false;
    };
  }, [p.id, job?.id, job?.status]);
  const frameNotes = notesForVersion(p, version.id, "motion").filter(
    (n) =>
      n.marks.length &&
      Math.abs(n.timestampSec - time) < 0.5 / (version.fps || 30) &&
      !n.resolvedInVersion,
  );
  const onDraftFrame = draft && Math.abs(draft.at - time) < 0.5 / (version.fps || 30);
  const marks = [...frameNotes.flatMap((n) => n.marks), ...(onDraftFrame ? draft.marks : [])];
  function redraw() {
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, c.width, c.height);
    paint(
      ctx,
      [...marks, ...(stroke.current ? [stroke.current] : [])],
      c.width,
      c.height,
    );
  }
  useEffect(() => {
    redraw();
  });
  function point(e: PointerEvent<HTMLCanvasElement>): NormalizedPoint {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  }
  function down(e: PointerEvent<HTMLCanvasElement>) {
    const v = video.current;
    if (
      !drawing ||
      !v ||
      v.readyState < 2 ||
      saving.current ||
      stroke.current ||
      e.button !== 0
    )
      return;
    v.pause();
    stamp.current = v.currentTime;
    setTime(v.currentTime);
    setAnchor(v.currentTime);
    e.currentTarget.setPointerCapture(e.pointerId);
    stroke.current = {
      id: crypto.randomUUID(),
      kind,
      color,
      points: [point(e)],
    };
    redraw();
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    const m = stroke.current;
    if (!m) return;
    const end = point(e);
    if (m.kind === "freehand") m.points.push(end);
    else if (m.kind !== "point") m.points = [m.points[0], end];
    redraw();
  }
  function up(e: PointerEvent<HTMLCanvasElement>) {
    const m = stroke.current,
      v = video.current;
    if (!m || !v) return;
    move(e);
    stroke.current = null;
    const capture = document.createElement("canvas");
    const scale = Math.min(1, 1920 / Math.max(v.videoWidth, v.videoHeight));
    capture.width = Math.round(v.videoWidth * scale);
    capture.height = Math.round(v.videoHeight * scale);
    const ctx = capture.getContext("2d");
    if (!ctx) return;
    const at = stamp.current;
    if (m.kind === "box" || m.kind === "circle") {
      const a = m.points[0],
        b = m.points[m.points.length - 1];
      m.box = {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        w: Math.abs(a.x - b.x),
        h: Math.abs(a.y - b.y),
      };
    }
    // Marks on one frame gather into one draft note. The note box takes focus so the
    // user can say what is wrong; nothing is queued until they do.
    const sameFrame = draft && Math.abs(draft.at - at) < 0.5 / (version.fps || 30);
    const all = [...(sameFrame ? draft.marks : []), m];
    let png: string | undefined;
    try {
      ctx.drawImage(v, 0, 0, capture.width, capture.height);
      paint(ctx, all, capture.width, capture.height);
      png = capture.toDataURL("image/png");
    } catch {
      png = undefined;
    }
    setDraft({ at: sameFrame ? draft.at : at, marks: all, png });
    setFocusSignal((n) => n + 1);
    redraw();
  }
  const qa = version.qa,
    metrics = qa?.audioMetrics || p.audioMetrics,
    ids = notesForVersion(p, version.id, "motion")
      .map((n) => n.id);
  const hasCaptions = useMemo(
    () => p.words.some(({ word, start, end }) => {
      const mid = (start + end) / 2;
      return word.trim() && p.cutRanges.some((r) => r.kept && r.srcStart <= mid && mid < r.srcEnd);
    }),
    [p.words, p.cutRanges],
  );
  const hasTimeline = p.cutRanges.some((r) => r.kept);
  const hasGraphics = p.beats.some((b) => b.templateSlug && b.shotType !== "a_roll");
  const exportingCaptions = format === "srt" || format === "vtt";
  const exportBusy = busy || !!p.cutsPending;
  const qaWarning = job?.projectId === p.id && job.kind === "export_nle" && job.status === "succeeded"
    ? job.exportWarning
    : undefined;
  function doExport(format: string) {
    void run(() => launch(endpoint("export"), { format }));
  }
  return (
    <div className="finish-layout">
      <section className="panel finish-video">
        <header>
          <h2>{p.name}</h2>
          <code>{version.id}</code>
        </header>
        <div className={"toolbar ink-tools" + (drawing ? " drawing" : "")}>
          <button
            className={drawing ? "primary" : ""}
            aria-pressed={drawing}
            title={drawing ? "Stop drawing (Esc)" : "Mark the frame, then say what is wrong"}
            onClick={() => {
              setDrawing((d) => !d);
              video.current?.pause();
            }}
          >
            <Pencil size={15} />
            {drawing ? "Done drawing" : "Draw on frame"}
          </button>
          {drawing && (
            <>
          {(
            [
              ["freehand", PenLine, "Pen"],
              ["circle", Circle, "Circle"],
              ["box", Square, "Box"],
              ["arrow", MoveUpRight, "Arrow"],
              ["point", MapPin, "Pin"],
            ] as const
          ).map(([v, Icon, label]) => (
            <button
              key={v}
              aria-label={label}
              aria-pressed={kind === v}
              onClick={() => setKind(v)}
            >
              <Icon size={15} />
              {label}
            </button>
          ))}
          <div className="inks">
            {["#72DFA5", "#FF5A5F", "#F5A524"].map((c, i) => (
              <button
                key={c}
                className="ink"
                aria-label={["Mint ink", "Coral ink", "Amber ink"][i]}
                aria-pressed={color === c}
                style={{ background: c }}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
          <button
            disabled={!draft?.marks.length && (busy || !frameNotes.length)}
            title={draft?.marks.length ? "Remove the last mark" : "Remove the last note on this frame"}
            onClick={() => {
              if (draft?.marks.length) {
                const rest = draft.marks.slice(0, -1);
                setDraft(rest.length ? { ...draft, marks: rest, png: undefined } : null);
              } else void run(() => remove(frameNotes[frameNotes.length - 1].id));
            }}
          >
            <Undo2 size={15} />
            Undo
          </button>
          <button
            disabled={!draft?.marks.length && (busy || !frameNotes.length)}
            onClick={() => {
              setDraft(null);
              if (frameNotes.length)
                void run(async () => {
                  for (const n of frameNotes) await remove(n.id);
                });
            }}
          >
            Clear frame
          </button>
            </>
          )}
        </div>
        <Player
          project={p}
          version={version}
          video={video}
          time={time}
          onTime={setTime}
          onPause={setAnchor}
          onPlayingChange={setPlaying}
          overlay={
            <canvas
              className={"draw-overlay" + (playing ? " playing-hide" : "") + (drawing ? " drawing" : "")}
              ref={canvas}
              width={version.width || 1280}
              height={version.height || 720}
              aria-label="Draw feedback on this video frame"
              onPointerDown={down}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => {
                stroke.current = null;
                redraw();
              }}
            />
          }
        />
        <details className="delivery-check"><summary>Quality checks</summary><div className="qa">
          <strong>QA</strong>
          <code>Flash frames · {qa?.flashFrames.length ?? "Unchecked"}</code>
          <code>
            A/V timing · {qa ? qa.lipSyncMaxDriftFrames + " fr" : "Unchecked"}
          </code>
          <code>
            {metrics
              ? metrics.integratedLufs.toFixed(1) + " LUFS"
              : "LUFS unchecked"}
          </code>
          <code>
            {metrics
              ? metrics.truePeakDbtp.toFixed(1) + " dBTP"
              : "Peak unchecked"}
          </code>
          <code>
            Safe zones ·{" "}
            {qa?.safeZonesChecked ? qa.safeZoneViolations.length + " violations" : "Unchecked"}
          </code>
          {p.colorMetrics && <code>Grade · {p.colorMetrics.level}</code>}
        </div></details>
      </section>
      <aside className="finish-tools">
      <section className="panel">
        <header>
          <h2>Export</h2>
          <code>{version.width} × {version.height}</code>
        </header>
        <div className="toolbar inset">
          <button className="primary" disabled={exportBusy} onClick={() => doExport("mp4")}>
            <Download size={15} />
            Export MP4
          </button>
          {hasGraphics && <button
            disabled={exportBusy}
            title={hasGraphics ? "One transparent MOV per graphic beat" : "Add a graphic beat to export plates"}
            onClick={() => doExport("prores_alpha_plates")}
          >
            ProRes 4444 Alpha Plates
          </button>}
          <select
            aria-label="Timeline export format"
            aria-describedby={!hasCaptions ? "caption-help" : undefined}
            value={format}
            onChange={(e) => setFormat(e.target.value)}
          >
            <option value="fcpxml" disabled={!hasTimeline}>FCPXML · Final Cut / Resolve</option>
            <option value="otio" disabled={!hasTimeline}>OTIO · Editorial interchange</option>
            <option value="edl" disabled={!hasTimeline}>EDL · CMX 3600 universal NLE</option>
            <option value="srt" disabled={!hasCaptions}>SRT · SubRip captions</option>
            <option value="vtt" disabled={!hasCaptions}>VTT · WebVTT captions</option>
            <option value="wav_stem">WAV · Mastered 48 kHz audio stem</option>
          </select>
          <button
            disabled={exportBusy || (format !== "wav_stem" && !hasTimeline) || (exportingCaptions && !hasCaptions)}
            onClick={() => doExport(format)}
          >
            {exportingCaptions ? "Export captions" : format === "wav_stem" ? "Export WAV" : "Export timeline"}
          </button>
        </div>
        {!hasCaptions && (
          <p className="inset" id="caption-help">
            {p.words.length
              ? "SRT and VTT need spoken words. Keep a spoken range in Review to enable captions."
              : "For SRT and VTT captions, install Whisper in Setup and run the first cut again."}
          </p>
        )}
        {qaWarning && (
          <p className="inset" role="status">
            <strong>Check the MP4 before sharing.</strong> {qaWarning}
          </p>
        )}
        {exportsList.length > 0 && (
          <div className="export-list">
            <div className="between export-list-head">
              <strong>Ready to download ({exportsList.length})</strong>
              <small>Saved in this project</small>
            </div>
            {exportsList.map((item) => (
              <div className="export-row" key={item.name}>
                <div className="export-meta">
                  <small className="tag">{item.format.toUpperCase()}</small>
                  <code>{item.name}</code>
                  <small>{formatBytes(item.sizeBytes)}</small>
                </div>
                <div className="export-actions">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(item.filePath);
                        setCopiedPath(item.name);
                        setTimeout(() => setCopiedPath(""), 1600);
                      } catch {
                        setError("Copy unavailable. File saved at " + item.filePath);
                      }
                    }}
                  >
                    {copiedPath === item.name ? (
                      <>
                        <Check size={12} />
                        Copied path
                      </>
                    ) : (
                      <>
                        <Copy size={12} />
                        Copy path
                      </>
                    )}
                  </button>
                  <a className="export-dl" href={item.url} download={item.name}>
                    <Download size={12} />
                    Download
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="panel">
        <details className="finish-options">
          <summary>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Palette size={14} />Color Scopes &amp; Look Lab
            </span>
            <small>{p.colorMetrics?.preset || p.colorMetrics?.level || "Inspect"}</small>
          </summary>
          <div className="inset stack" style={{ gap: 12 }}>
            <div className="toolbar" style={{ padding: 0 }}>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const res = await api<NonNullable<typeof scopeData>>(
                      endpoint("color/analyze"),
                      "POST",
                      { atSec: time, scopes: true, skin: true },
                    );
                    setScopeData(res);
                  })
                }
              >
                Analyze frame @ {time.toFixed(1)}s
              </button>
              <select
                aria-label="Color Look Preset"
                value={lookPreset}
                onChange={(e) => setLookPreset(e.target.value)}
              >
                <option value="clean_rec709">Clean Rec.709</option>
                <option value="warm_editorial">Warm Editorial</option>
                <option value="crisp_studio">Crisp Studio</option>
                <option value="film_matte">Film Matte</option>
                <option value="teal_orange">Teal &amp; Orange</option>
                <option value="moody_dark">Moody Dark</option>
                <option value="high_contrast_mono">High Contrast Mono</option>
              </select>
            </div>
            <div className="toolbar" style={{ padding: 0 }}>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    launch(endpoint("color/grade"), { level: "custom", preset: lookPreset }),
                  )
                }
              >
                Render preset MP4
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api(endpoint("color/create-lut"), "POST", {
                      name: lookPreset.replace(/_/g, " "),
                      preset: lookPreset,
                    });
                    const list = await api<{ exports: ExportItem[] }>("projects/" + p.id + "/exports");
                    setExportsList(list.exports);
                  })
                }
              >
                Save .cube LUT
              </button>
            </div>
            {scopeData && (
              <div className="scope-card">
                <div className="badges">
                  <code>Mid {Math.round(scopeData.luma.p50 * 100)}%</code>
                  <code>Blk clip {scopeData.clipPct.black.toFixed(1)}%</code>
                  <code>Wht clip {scopeData.clipPct.white.toFixed(1)}%</code>
                  <code>Sat {Math.round(scopeData.saturation * 100)}%</code>
                  {scopeData.detectedLog && <code>{scopeData.detectedLog}</code>}
                  {scopeData.detectedHdr && <code>{scopeData.detectedHdr}</code>}
                </div>
                {scopeData.scopes?.histogram?.luma && (
                  <div className="scope-hist" aria-label="Luma histogram">
                    {(() => {
                      const bins = scopeData.scopes.histogram.luma;
                      const peak = Math.max(1, ...bins);
                      return bins.map((v, i) => (
                        <span
                          key={i}
                          style={{ height: `${Math.max(4, Math.round((v / peak) * 100))}%` }}
                          title={`Bin ${i + 1}: ${v} px`}
                        />
                      ));
                    })()}
                  </div>
                )}
              </div>
            )}
          </div>
        </details>
      </section>
      <section className="panel">
        <details className="finish-options">
          <summary>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Music size={14} />Music, Captions &amp; Shorts
            </span>
            <small>1-click deliverables</small>
          </summary>
          <div className="inset stack" style={{ gap: 10 }}>
            <label style={{ display: "grid", gap: 4 }}>
              Background music file (local path)
              <input
                value={musicPath}
                placeholder="/path/to/music.wav or .mp3"
                onChange={(e) => setMusicPath(e.target.value)}
              />
            </label>
            <div className="toolbar" style={{ padding: 0 }}>
              <button
                type="button"
                disabled={busy || !musicPath.trim()}
                onClick={() =>
                  void run(() =>
                    launch(endpoint("audio/duck"), { musicPath: musicPath.trim() }),
                  )
                }
              >
                <Music size={13} /> Duck music under voice
              </button>
              <button
                type="button"
                disabled={busy || !hasCaptions}
                onClick={() =>
                  void run(() =>
                    launch(endpoint("ops/captions"), { style: "clean", safeZone: true }),
                  )
                }
              >
                <Captions size={13} /> Burn safe-zone captions
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    launch(endpoint("ops/clips"), { count: 3, aspect: "9:16" }),
                  )
                }
              >
                <Scissors size={13} /> Extract 9:16 Shorts
              </button>
            </div>
          </div>
        </details>
      </section>
      <Feedback
        project={p}
        version={version}
        tab="motion"
        anchor={anchor}
        draft={draft}
        clearDraft={() => setDraft(null)}
        focusSignal={focusSignal}
        freeze={() => {
          video.current?.pause();
          setAnchor(video.current?.currentTime || 0);
        }}
      />
      {ids.length > 0 && <div className="actions">
        <button
          className="primary"
          disabled={busy || !ids.length}
          onClick={() =>
            void run(() =>
              launch(endpoint("apply-motion-feedback"), { noteIds: ids }),
            )
          }
        >
          Apply {ids.length} note{ids.length === 1 ? "" : "s"}
        </button>
      </div>}
      </aside>
    </div>
  );
}
