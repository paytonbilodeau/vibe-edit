import { useEffect, useRef, useState } from "react";
import { RotateCcw, Play, Scissors, FileText } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { useStudio, api, timecode, editable } from "./studio";
import { Player } from "./Player";
import { Feedback } from "./Feedback";
import { Waveform } from "./Waveform";
import { TranscriptPanel } from "./TranscriptPanel";
import { Empty } from "./components";
import { sourceTime, recordTime } from "./timeline";
export function ReviewTab() {
  const { project } = useStudio(),
    version = project?.versions.find((v) => v.id === project.activeVersionId);
  return (
    <>
      <div className="page-title">
        <div>
          <h1>Review &amp; lock cut</h1>
          <p>Watch at up to 3x, flip Before and After with \, and lock the cut before mastering audio and color.</p>
        </div>
      </div>
      {project && version && version.stage !== "raw" ? (
        <Review key={project.id + version.id} p={project} version={version} />
      ) : (
        <Empty>Run a first cut to review footage and audit the edits.</Empty>
      )}
    </>
  );
}
function Review({ p, version }: { p: ProjectState; version: VersionRecord }) {
  const { patch, launch, endpoint, run, busy, merge } = useStudio(),
    video = useRef<HTMLVideoElement>(null),
    audio = useRef<HTMLAudioElement>(null);
  const [time, setTime] = useState(0),
    [anchor, setAnchor] = useState(0),
    [selected, setSelected] = useState(""),
    [all, setAll] = useState(false),
    [sideMode, setSideMode] = useState<"audit" | "transcript">("audit");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const audit = p.cutRanges.filter(
      (c) => all || !c.kept || c.reason !== "speech",
    ),
    noteIds = p.notes
      .filter((n) => n.tab === "review" && !n.resolvedInVersion)
      .map((n) => n.id);
  function seek(t: number) {
    const v = video.current;
    if (v) {
      v.pause();
      v.currentTime = recordTime(t, version);
      setTime(v.currentTime);
      setAnchor(v.currentTime);
    }
  }
  async function audition(start: number, end: number) {
    const a = audio.current;
    if (!a) return;
    video.current?.pause();
    clearTimeout(timer.current);
    a.currentTime = Math.max(0, start - 0.35);
    await a.play();
    timer.current = setTimeout(
      () => a.pause(),
      (end - a.currentTime + 0.35) * 1000,
    );
  }
  const chosen = p.cutRanges.find((c) => c.id === selected);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (
        editable(e.target) ||
        document.querySelector("dialog[open]") ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.repeat
      )
        return;
      if (!["q", "w", "s"].includes(e.key)) return;
      const at = sourceTime(video.current?.currentTime || 0, version);
      const ranges = [...p.cutRanges].sort((a, b) => a.srcStart - b.srcStart);
      const range =
        e.key === "q"
          ? [...ranges].reverse().find((c) => c.srcStart < at - 0.05)
          : e.key === "w"
            ? ranges.find((c) => c.srcStart > at + 0.05)
            : chosen || ranges.find((c) => c.srcStart <= at && at < c.srcEnd);
      if (!range) return;
      e.preventDefault();
      setSelected(range.id);
      if (e.key === "s") {
        if (!busy)
          void run(() => patch("cuts/" + range.id, { kept: !range.kept }));
      } else seek(range.srcStart);
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });
  return (
    <>
      <div className="review-grid">
        <section className="panel">
          <header>
            <h2>{p.name}</h2>
            <div className="version-strip" aria-label="Revision bar">
              {p.versions.slice(-5).map((v) => {
                const isActive = v.id === version.id;
                const savedPct =
                  p.sourceDurationSec > 0
                    ? Math.round(
                        ((p.sourceDurationSec - v.durationSec) /
                          p.sourceDurationSec) *
                          100,
                      )
                    : 0;
                return (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={isActive}
                    disabled={busy || isActive}
                    title={`${v.id} · ${v.title} (${timecode(v.durationSec)})`}
                    onClick={() =>
                      void run(async () => {
                        const d = await api<{ project: ProjectState }>(
                          endpoint("versions/" + v.id + "/restore"),
                          "POST",
                          {},
                        );
                        merge(d.project);
                      })
                    }
                  >
                    <code>{v.id}</code>
                    {isActive && savedPct > 0 && (
                      <span className="trim-delta">-{savedPct}%</span>
                    )}
                  </button>
                );
              })}
              {p.audioMetrics && (
                <code className="audio-chip" title="Verified mastered loudness and SNR">
                  {p.audioMetrics.integratedLufs.toFixed(1)} LUFS
                  {p.audioMetrics.snrDb !== undefined
                    ? ` · SNR ${Math.round(p.audioMetrics.snrDb)}dB`
                    : ""}
                </code>
              )}
            </div>
          </header>
          <Player
            project={p}
            version={version}
            video={video}
            time={time}
            onTime={setTime}
            onPause={setAnchor}
          />
          <Waveform
            project={p}
            time={sourceTime(time, version)}
            seek={(t) => {
              setSelected(
                p.cutRanges.find((c) => c.srcStart <= t && t < c.srcEnd)?.id ||
                  "",
              );
              seek(t);
            }}
          />
          {chosen && (
            <div className="toolbar">
              <code>
                {timecode(chosen.srcStart)} - {timecode(chosen.srcEnd)}
              </code>
              <button
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    patch("cuts/" + chosen.id, { kept: !chosen.kept }),
                  )
                }
              >
                {chosen.kept ? "Cut" : "Put it back"}
              </button>
              {(() => {
                const frame = 1 / (version.fps || p.sourceFps || 30);
                const nudge = (edge: "srcStart" | "srcEnd", frames: number) => {
                  const delta = frames * frame;
                  const next =
                    edge === "srcStart"
                      ? Math.max(
                          0,
                          Math.min(chosen.srcEnd - frame, chosen.srcStart + delta),
                        )
                      : Math.min(
                          p.sourceDurationSec || chosen.srcEnd + frame,
                          Math.max(chosen.srcStart + frame, chosen.srcEnd + delta),
                        );
                  void run(() =>
                    patch("cuts/" + chosen.id, {
                      [edge]: Number(next.toFixed(4)),
                    }),
                  );
                };
                return (
                  <div className="nudge-group" aria-label="Frame-accurate edge nudge">
                    <span>In</span>
                    <button
                      type="button"
                      disabled={busy}
                      title="Nudge cut start 1 frame earlier"
                      onClick={() => nudge("srcStart", -1)}
                    >
                      -1f
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      title="Nudge cut start 1 frame later"
                      onClick={() => nudge("srcStart", 1)}
                    >
                      +1f
                    </button>
                    <span>Out</span>
                    <button
                      type="button"
                      disabled={busy}
                      title="Nudge cut end 1 frame earlier"
                      onClick={() => nudge("srcEnd", -1)}
                    >
                      -1f
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      title="Nudge cut end 1 frame later"
                      onClick={() => nudge("srcEnd", 1)}
                    >
                      +1f
                    </button>
                  </div>
                );
              })()}
            </div>
          )}
        </section>
        <aside className="panel audit">
          <header>
            {sideMode === "audit" ? (
              <Scissors size={16} />
            ) : (
              <FileText size={16} />
            )}
            <h2 title="Q / W: previous or next span. S: toggle the selected cut.">
              {sideMode === "audit" ? "Cut audit" : "Transcript"}
            </h2>
            <div className="segments" style={{ marginLeft: "auto" }}>
              <button
                type="button"
                aria-pressed={sideMode === "audit"}
                onClick={() => setSideMode("audit")}
                style={{ padding: "4px 8px", fontSize: 11 }}
              >
                Cuts ({p.cutRanges.filter((c) => !c.kept).length})
              </button>
              <button
                type="button"
                aria-pressed={sideMode === "transcript"}
                onClick={() => setSideMode("transcript")}
                style={{ padding: "4px 8px", fontSize: 11 }}
              >
                Transcript
              </button>
            </div>
          </header>
          <audio ref={audio} src={p.sourceVideoUrl} preload="none" />
          {sideMode === "transcript" ? (
            <TranscriptPanel
              project={p}
              version={version}
              currentSourceTime={sourceTime(time, version)}
              seekSource={(srcSec) => seek(srcSec)}
            />
          ) : (
            <>
              <label className="check inset">
                <input
                  type="checkbox"
                  checked={all}
                  onChange={(e) => setAll(e.target.checked)}
                />
                Show kept speech
              </label>
              {audit.length === 0 && (
                <p className="inset">No cuts in this pass.</p>
              )}
              {audit.map((c) => (
                <article
                  key={c.id}
                  className={
                    selected === c.id ? "audit-row selected" : "audit-row"
                  }
                >
                  <div className="between">
                    <code>{timecode(c.srcStart)}</code>
                    <small className="tag">
                      {(c.reason || "span").toUpperCase()}
                    </small>
                  </div>
                  <p>
                    {c.beforeText}{" "}
                    {c.kept ? (
                      <span>{c.text}</span>
                    ) : (
                      <del>{c.text || c.duration.toFixed(2) + "s"}</del>
                    )}{" "}
                    {c.afterText}
                  </p>
                  <div className="toolbar">
                    <button
                      onClick={() => {
                        setSelected(c.id);
                        seek(c.srcStart);
                        void run(() => audition(c.srcStart, c.srcEnd));
                      }}
                    >
                      <Play size={12} />
                      Play
                    </button>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          patch("cuts/" + c.id, { kept: !c.kept }),
                        )
                      }
                    >
                      <RotateCcw size={12} />
                      {c.kept ? "Cut" : "Put back"}
                    </button>
                  </div>
                </article>
              ))}
            </>
          )}
        </aside>
      </div>
      <Feedback
        project={p}
        version={version}
        tab="review"
        anchor={anchor}
        freeze={() => {
          video.current?.pause();
          setAnchor(video.current?.currentTime || 0);
        }}
      />
      <div className="actions">
        <button
          disabled={busy}
          onClick={() =>
            void run(() => launch(endpoint("apply-cut-feedback"), { noteIds }))
          }
        >
          Apply Queued Feedback
        </button>
        <button
          className="primary"
          disabled={busy || !!noteIds.length || p.cutLocked}
          title={
            noteIds.length ? "Apply or remove queued notes first" : undefined
          }
          onClick={() =>
            void run(() =>
              launch(endpoint("lock-cut"), {
                micProfile: p.config.micProfile,
                colorGrade: p.config.colorGrade,
                customLutPath: p.config.customLutPath || undefined,
              }),
            )
          }
        >
          Lock Cut &amp; Master Audio + Color
        </button>
      </div>
    </>
  );
}
