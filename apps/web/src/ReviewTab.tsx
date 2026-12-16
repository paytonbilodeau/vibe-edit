import { notesForVersion } from "@vibe-edit/shared";
import { useEffect, useRef, useState } from "react";
import { RotateCcw, Play, Scissors, FileText, Layers, ShieldCheck } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { useStudio, api, timecode, editable } from "./studio";
import { Player } from "./Player";
import { Feedback } from "./Feedback";
import { Waveform } from "./Waveform";
import { TranscriptPanel } from "./TranscriptPanel";
import { CutChecks } from "./CutChecks";
import { Empty } from "./components";
import { sourceTime, recordTime } from "./timeline";
export function ReviewTab() {
  const { project } = useStudio(),
    version = project?.versions.find((v) => v.id === project.activeVersionId);
  return (
    <>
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
  const [rawTime, setRawTime] = useState<number | null>(null),
    [time, setTime] = useState(0),
    [anchor, setAnchor] = useState(0),
    [selected, setSelected] = useState(p.cutRanges.find(c => !c.kept)?.id ?? ""),
    [all, setAll] = useState(false),
    [sideMode, setSideMode] = useState<"audit" | "takes" | "transcript" | "checks">("audit"),
    [joinAudit, setJoinAudit] = useState<{ joinsTotal: number; flaggedCount: number } | null>(null);
  const takeGroups = p.takeGroups ?? [];
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const audit = p.cutRanges.filter(
      (c) => all || !c.kept || c.reason !== "speech",
    ),
    noteIds = notesForVersion(p, version.id, "review")
      .map((n) => n.id);
  const removed = p.cutRanges.filter(c => !c.kept);
  const saved = removed.reduce((n, c) => n + c.duration, 0);
  const currentSource = rawTime ?? sourceTime(time, version);
  function stopAudition() {
    clearTimeout(timer.current);
    audio.current?.pause();
  }
  function seek(t: number) {
    stopAudition();
    const v = video.current;
    if (v) {
      v.pause();
      const edited = recordTime(t, version);
      v.currentTime = rawTime === null ? edited : t;
      if (rawTime !== null) setRawTime(t);
      setTime(edited);
      setAnchor(edited);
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
      const at = currentSource;
      const idx = audit.findIndex(c => c.id === selected);
      const range =
        e.key === "q" ? audit[idx > 0 ? idx - 1 : audit.length - 1]
        : e.key === "w" ? audit[(idx + 1) % audit.length]
        : chosen || audit.find(c => c.srcStart <= at && at < c.srcEnd);
      if (!range || sideMode !== "audit") return;
      e.preventDefault();
      setSelected(range.id);
      if (e.key === "s") {
        if (!busy)
          void run(() => patch("cuts/" + range.id, { kept: !range.kept }));
      } else {
        setSideMode("audit");
        seek(range.srcStart);
        requestAnimationFrame(() => document.querySelector(".audit-row.selected")?.scrollIntoView({block:"nearest"}));
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });
  return (
    <>
      <div className="cut-summary">
        <div>
          <h1>{p.cutsPending ? "Review your changes" : p.cutLocked ? "Cut locked" : "Review your cut"}</h1>
          <p>
            {timecode(p.sourceDurationSec)} original <span>→</span> {timecode(p.sourceDurationSec - saved)}{" "}
            {p.cutsPending ? "planned" : "edited"} <strong>{saved.toFixed(1)}s removed</strong>
            {takeGroups.length > 0 && <> · <strong>{takeGroups.length} take group{takeGroups.length === 1 ? "" : "s"}</strong></>}
            {p.joinMetrics?.fillersRemoved ? <> · {p.joinMetrics.fillersRemoved} filler{p.joinMetrics.fillersRemoved === 1 ? "" : "s"}</> : null}
          </p>
        </div>
        <div className="wrap">
          <button
            disabled={busy || !p.cutRanges.length}
            title="Check every cut boundary against real source audio levels for clipped word endings"
            onClick={() =>
              void run(async () => {
                const res = await api<{ joinsTotal: number; flaggedCount: number }>(endpoint("audit-joins"), "POST", {});
                setJoinAudit(res);
              })
            }
          >
            <ShieldCheck size={14} />{" "}
            {joinAudit
              ? joinAudit.flaggedCount === 0
                ? `Joins clean (${joinAudit.joinsTotal})`
                : `${joinAudit.flaggedCount}/${joinAudit.joinsTotal} joins flagged`
              : "Audit joins"}
          </button>
          {p.cutsPending && <button disabled={busy} onClick={() => void run(async () => {
            const res = await api<{project: ProjectState}>(endpoint("reset-cuts"), "POST", {});
            merge(res.project);
          })}>Reset edits</button>}
          {(noteIds.length > 0 || p.cutsPending) && (
            <button className="primary" disabled={busy} onClick={() => void run(() =>
              launch(endpoint("apply-cut-feedback"), { noteIds: p.cutsPending ? [] : noteIds }))}>
              {p.cutsPending ? "Render changes" : `Apply feedback (${noteIds.length})`}
            </button>
          )}
          {!p.cutLocked && !noteIds.length && !p.cutsPending && (
            <button className="primary" disabled={busy} title="Lock this version and master audio and color"
              onClick={() => void run(() => launch(endpoint("lock-cut"), {
                micProfile: p.config.micProfile,
                colorGrade: p.config.colorGrade,
                colorPreset: p.config.colorPreset || undefined,
                colorLook: p.config.colorLook || undefined,
                fromLog: p.config.fromLog || undefined,
                targetLufs: p.config.targetLufs,
                customLutPath: p.config.customLutPath || undefined,
              }))}>Lock cut &amp; master</button>
          )}
        </div>
      </div>
      {p.cutsPending && <p className="pending-note" role="status">The player still shows {version.id}. Render changes to hear the new timing.</p>}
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
                    disabled={busy || isActive || p.cutsPending}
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
            onSourceTime={setRawTime}
            onPlayingChange={playing => { if (playing) stopAudition(); }}
            onTime={setTime}
            onPause={setAnchor}
          />
          <Waveform
            selected={selected}
            project={p}
            time={currentSource}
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
                const index = p.cutRanges.indexOf(chosen);
                const left = p.cutRanges[index - 1], right = p.cutRanges[index + 1];
                const canShrink = chosen.srcEnd - chosen.srcStart >= 2 * frame - 0.000001;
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
                      [edge]: Number((Math.round(next / frame) * frame).toFixed(6)),
                    }),
                  );
                };
                return (
                  <div className="nudge-group" aria-label="Frame-accurate edge nudge">
                    <span>In</span>
                    <button
                      type="button"
                      disabled={busy || !left || left.duration < 2 * frame - 0.000001}
                      title="Nudge cut start 1 frame earlier"
                      onClick={() => nudge("srcStart", -1)}
                    >
                      -1f
                    </button>
                    <button
                      type="button"
                      disabled={busy || !left || !canShrink}
                      title="Nudge cut start 1 frame later"
                      onClick={() => nudge("srcStart", 1)}
                    >
                      +1f
                    </button>
                    <span>Out</span>
                    <button
                      type="button"
                      disabled={busy || !right || !canShrink}
                      title="Nudge cut end 1 frame earlier"
                      onClick={() => nudge("srcEnd", -1)}
                    >
                      -1f
                    </button>
                    <button
                      type="button"
                      disabled={busy || !right || right.duration < 2 * frame - 0.000001}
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
            ) : sideMode === "checks" ? (
              <ShieldCheck size={16} />
            ) : sideMode === "takes" ? (
              <Layers size={16} />
            ) : (
              <FileText size={16} />
            )}
            <h2 title="Q / W: previous or next span. S: toggle the selected cut.">
              {sideMode === "audit" ? "Review" : sideMode === "checks" ? "Checks" : sideMode === "takes" ? "Best Takes" : "Find a line"}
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
              {takeGroups.length > 0 && (
                <button
                  type="button"
                  aria-pressed={sideMode === "takes"}
                  onClick={() => setSideMode("takes")}
                  style={{ padding: "4px 8px", fontSize: 11 }}
                >
                  Takes ({takeGroups.length})
                </button>
              )}
              <button
                type="button"
                aria-pressed={sideMode === "checks"}
                onClick={() => setSideMode("checks")}
                style={{ padding: "4px 8px", fontSize: 11 }}
              >
                Checks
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
          {sideMode === "checks" ? (
            <CutChecks p={p} sourceTime={currentSource} seek={(srcSec) => seek(srcSec)} />
          ) : sideMode === "transcript" ? (
            <TranscriptPanel
              project={p}
              version={version}
              currentSourceTime={currentSource}
              seekSource={(srcSec) => seek(srcSec)}
            />
          ) : sideMode === "takes" ? (
            <div className="takes-list">
              {takeGroups.length === 0 ? (
                <p className="inset">No repeated takes detected in this recording.</p>
              ) : (
                takeGroups.map((group) => (
                  <article key={group.id} className="audit-row">
                    <div className="between">
                      <strong>Take group {group.id.toUpperCase()}</strong>
                      <small className="tag">
                        Using Take {group.selectedIndex} of {group.takes.length}
                      </small>
                    </div>
                    <div className="stack" style={{ gap: 8, marginTop: 8 }}>
                      {group.takes.map((t) => (
                        <div
                          key={t.takeIndex}
                          className={"take-option" + (t.selected ? " selected" : "")}
                        >
                          <div className="between">
                            <code>
                              Take {t.takeIndex} · {timecode(t.start)}
                            </code>
                            <small className="tag">Score {Math.round(t.score)}</small>
                          </div>
                          <p>{t.text}</p>
                          <div className="toolbar">
                            <button
                              type="button"
                              onClick={() => {
                                seek(t.start);
                                void run(() => audition(t.start, t.end));
                              }}
                            >
                              <Play size={12} /> Audition
                            </button>
                            <button
                              type="button"
                              disabled={busy || t.selected}
                              onClick={() =>
                                void run(async () => {
                                  const res = await api<{ project: ProjectState }>(
                                    endpoint(`takes/${group.id}/select`),
                                    "POST",
                                    { takeIndex: t.takeIndex },
                                  );
                                  merge(res.project);
                                })
                              }
                            >
                              {t.selected ? "Active take" : "Use this take"}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </article>
                ))
              )}
            </div>
          ) : (
            <>
              <label className="check inset">
                <input
                  type="checkbox"
                  checked={all}
                  onChange={(e) => setAll(e.target.checked)}
                />
                Show kept sections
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
                    <button className="cut-time" onClick={() => { setSelected(c.id); seek(c.srcStart); }}>
                      {timecode(c.srcStart)} <span>· {c.duration.toFixed(2)}s</span>
                    </button>
                    <small className="tag">
                      {c.kept ? "KEPT" : (c.reason || "cut").toUpperCase()}
                    </small>
                  </div>
                  <p>
                    {c.beforeText?.split(" ").slice(-4).join(" ")}{" "}
                    {c.kept ? (
                      <span>{c.text}</span>
                    ) : (
                      <del>{c.text || "pause"}</del>
                    )}{" "}
                    {c.afterText?.split(" ").slice(0, 4).join(" ")}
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
                      Original
                    </button>
                    <button disabled={rawTime !== null || p.cutsPending}
                      title={rawTime !== null ? "Flip to the edit first" : "Play from just before this cut"}
                      onClick={() => {
                        const v = video.current;
                        if (!v) return;
                        setSelected(c.id);
                        stopAudition();
                        v.currentTime = Math.max(0, recordTime(c.srcStart, version) - 1.25);
                        void run(() => v.play());
                      }}>Play edit</button>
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
          setAnchor(time);
        }}
      />
    </>
  );
}
