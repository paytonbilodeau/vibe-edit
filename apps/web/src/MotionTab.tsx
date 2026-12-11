import { useEffect, useRef, useState, type PointerEvent } from "react";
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
import { Feedback, useNotes } from "./Feedback";
import { spokenAt } from "./timeline";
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
  const { project } = useStudio(),
    [view, setView] = useState("Video & feedback"),
    version = project?.versions.find((v) => v.id === project.activeVersionId);
  return (
    <>
      <div className="page-title">
        <div>
          <h1>Motion &amp; style</h1>
          <p>Circle fixes right on the frame, browse 24 live motion templates, lock your style, and export.</p>
        </div>
      </div>
      <div className="subnav">
        <Choices
          label="Motion workspace"
          items={["Video & feedback", "Library & beats", "Style Lab"].map(
            (v) => [v, v],
          )}
          value={view}
          change={setView}
        />
      </div>
      {view === "Library & beats" ? (
        <Library />
      ) : view === "Style Lab" ? (
        <StyleLab />
      ) : project?.cutLocked && version ? (
        <MotionStage
          key={project.id + version.id}
          p={project}
          version={version}
        />
      ) : (
        <Empty>
          Confirm the cut to annotate a mastered video. The motion library and
          Style Lab are available now.
        </Empty>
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
  const { launch, endpoint, busy, run, job } = useStudio(),
    { add, remove } = useNotes(p);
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
    [copiedPath, setCopiedPath] = useState("");

  useEffect(() => {
    let active = true;
    api<{ exports: ExportItem[] }>("projects/" + p.id + "/exports")
      .then((res) => {
        if (active) setExportsList(res.exports);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [p.id, job?.id, job?.status]);
  const frameNotes = p.notes.filter(
    (n) =>
      n.versionId === version.id &&
      n.marks.length &&
      Math.abs(n.timestampSec - time) < 0.5 / (version.fps || 30) &&
      !n.resolvedInVersion,
  );
  const marks = frameNotes.flatMap((n) => n.marks);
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
      !v ||
      v.readyState < 2 ||
      busy ||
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
    capture.width = v.videoWidth;
    capture.height = v.videoHeight;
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
    saving.current = true;
    void run(async () => {
      try {
        ctx.drawImage(v, 0, 0, capture.width, capture.height);
        paint(ctx, [m], capture.width, capture.height);
        await add({
          versionId: version.id,
          tab: "motion",
          timestampSec: at,
          spokenQuote: spokenAt(p, at, version),
          text:
            "Review this " +
            (m.kind === "point" ? "pin" : m.kind) +
            " annotation.",
          category: "motion",
          marks: [m],
          annotatedPngDataUrl: capture.toDataURL("image/png"),
        });
      } finally {
        saving.current = false;
        redraw();
      }
    });
  }
  const qa = version.qa,
    metrics = qa?.audioMetrics || p.audioMetrics,
    ids = p.notes
      .filter((n) => n.tab === "motion" && !n.resolvedInVersion)
      .map((n) => n.id);
  function doExport(format: string) {
    void run(() => launch(endpoint("export"), { format }));
  }
  return (
    <div className="stack">
      <section className="panel">
        <header>
          <h2>{p.name}</h2>
          <code>{version.id}</code>
        </header>
        <div className="toolbar ink-tools">
          {(
            [
              ["freehand", PenLine, "Draw"],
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
            disabled={busy || !frameNotes.length}
            onClick={() =>
              void run(() => remove(frameNotes[frameNotes.length - 1].id))
            }
          >
            <Undo2 size={15} />
            Undo
          </button>
          <button
            disabled={busy || !frameNotes.length}
            onClick={() =>
              void run(async () => {
                for (const n of frameNotes) await remove(n.id);
              })
            }
          >
            Clear frame
          </button>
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
              className={"draw-overlay" + (playing ? " playing-hide" : "")}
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
        <div className="qa">
          <strong>QA</strong>
          <code>Flash frames · {qa?.flashFrames.length ?? "Unchecked"}</code>
          <code>
            Lip sync · {qa ? qa.lipSyncMaxDriftFrames + " fr" : "Unchecked"}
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
            {qa ? qa.safeZoneViolations.length + " violations" : "Unchecked"}
          </code>
          {p.colorMetrics && <code>Grade · {p.colorMetrics.level}</code>}
        </div>
      </section>
      <Feedback
        project={p}
        version={version}
        tab="motion"
        anchor={anchor}
        freeze={() => {
          video.current?.pause();
          setAnchor(video.current?.currentTime || 0);
        }}
      />
      <div className="actions">
        <button
          className="primary"
          disabled={busy || !ids.length}
          onClick={() =>
            void run(() =>
              launch(endpoint("apply-motion-feedback"), { noteIds: ids }),
            )
          }
        >
          Apply Queued Feedback
        </button>
      </div>
      <section className="panel">
        <header>
          <h2>Export</h2>
        </header>
        <div className="toolbar inset">
          <button disabled={busy} onClick={() => doExport("mp4")}>
            Export MP4
          </button>
          <button
            disabled={busy}
            onClick={() => doExport("prores_alpha_plates")}
          >
            ProRes 4444 Alpha Plates
          </button>
          <select
            aria-label="Timeline export format"
            value={format}
            onChange={(e) => setFormat(e.target.value)}
          >
            <option value="fcpxml">FCPXML · Final Cut / Resolve</option>
            <option value="otio">OTIO · Editorial interchange</option>
            <option value="srt">SRT · SubRip captions</option>
            <option value="vtt">VTT · WebVTT captions</option>
            <option value="wav_stem">WAV · Mastered 48 kHz audio stem</option>
          </select>
          <button disabled={busy} onClick={() => doExport(format)}>
            Export timeline
          </button>
        </div>
        {exportsList.length > 0 && (
          <div className="export-list">
            <div className="between export-list-head">
              <strong>Ready to download ({exportsList.length})</strong>
              <small>Saved inside .vibe-edit/projects/{p.id}/exports</small>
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
                    onClick={() => {
                      void navigator.clipboard?.writeText(item.filePath);
                      setCopiedPath(item.name);
                      setTimeout(() => setCopiedPath(""), 1600);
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
    </div>
  );
}
