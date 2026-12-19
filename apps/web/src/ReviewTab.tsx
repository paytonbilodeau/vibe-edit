import { notesForVersion } from "@vibe-edit/shared";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { RotateCcw, Play, Scissors, FileText, Layers, ShieldCheck, Eye, X } from "lucide-react";
import type { ProjectState, TakeGroup, VersionRecord } from "@vibe-edit/shared";
import { useStudio, api, timecode } from "./studio";
import { Player, type PlayerCommand } from "./Player";
import { Feedback } from "./Feedback";
import { Waveform, type Span } from "./Waveform";
import { TranscriptPanel } from "./TranscriptPanel";
import { CutChecks } from "./CutChecks";
import { Empty } from "./components";
import { createPlayhead } from "./playhead";
import { previewNote, recordTime, sourceTime } from "./timeline";
import { previewClock } from "./preview";
import { applyEdit, signature, type Change, type CutClient, type Edit, type History } from "./cutHistory";
import { ignoreShortcut, typingIn } from "./keys";
import { groupCuts, type CutGroup } from "./cutGroups";
import { frameTimecode, levelText, versionTitle } from "./format";
import { captionTimingText, qaFix } from "./finish";
import { levelsLock, previewReason } from "./notesImport";

/** What the join check returns for each place two kept pieces meet. */
interface JoinCheck {
  outputSec: number;
  leftRangeId: string;
  rightRangeId: string;
  srcOutSec: number;
  srcInSec: number;
  removedSec: number;
  issues: string[];
  clean: boolean;
}
interface JoinAudit {
  joinsTotal: number;
  flaggedCount: number;
  joins?: JoinCheck[];
}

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

/** Which take is in use: the take marked selected, else the group's own pointer to it. */
function takeInUse(group: TakeGroup) {
  const g = group as TakeGroup & { selectedTake?: number };
  return group.takes.find((t) => t.selected)?.takeIndex ?? g.selectedTake ?? group.selectedIndex;
}
function takeTitle(group: TakeGroup) {
  const g = group as TakeGroup & { phrase?: string };
  const phrase = (g.phrase || group.takes[0]?.text || "").trim();
  return phrase ? `“${phrase.length > 48 ? phrase.slice(0, 47) + "…" : phrase}”` : "Repeated line";
}

// Session-only source positions survive tab switches and map into a newly rendered cut.
const histories = new Map<string, History>();
const places = new Map<string, Map<string, number>>();

function Review({ p, version }: { p: ProjectState; version: VersionRecord }) {
  const { launch, endpoint, run, busy, merge, hold, captionTiming, setPreviewingId } = useStudio(),
    video = useRef<HTMLVideoElement>(null);
  const [before, setBefore] = useState(false),
    // Where a new note goes: the paused frame on the rendered version, and the same frame in the recording.
    [anchor, setAnchorAt] = useState({ record: 0, source: 0 }),
    [allVersions, setAllVersions] = useState(false),
    [all, setAll] = useState(false),
    [sideMode, setSideMode] = useState<"audit" | "takes" | "transcript" | "checks">("audit"),
    [joinAudit, setJoinAudit] = useState<JoinAudit | null>(null),
    [previewId, setPreviewId] = useState<string | null>(null),
    [confirmRestore, setConfirmRestore] = useState(false),
    [confirmLock, setConfirmLock] = useState(false),
    [span, setSpan] = useState<Span | null>(null),
    [command, setCommand] = useState<PlayerCommand>();
  const takeGroups = p.takeGroups ?? [];
  const groups = useMemo(() => groupCuts(p.cutRanges, { showKept: all, words: p.words }), [p.cutRanges, p.words, all]);
  const [selected, setSelected] = useState(() => groups.find((g) => !g.kept)?.id ?? "");
  const shown = (previewId && p.versions.find((v) => v.id === previewId)) || version;
  function setAnchor(record: number) {
    setAnchorAt({ record, source: head.source });
  }
  const head = useMemo(() => {
    const position = places.get(p.id);
    const source = position?.get(shown.id) ?? position?.get("") ?? (p.cutsPending ? 0 : sourceTime(0, shown));
    const next = createPlayhead();
    next.update(source, recordTime(source, shown), false);
    return next;
  }, [p.id, shown.id]);
  useEffect(() => {
    const position = places.get(p.id) ?? new Map<string, number>();
    places.set(p.id, position);
    setAnchor(head.record);
    return head.subscribe(() => {
      position.set(shown.id, head.source);
      position.set("", head.source);
    });
  }, [p.id, shown.id, head]);
  const previewing = shown.id !== version.id;
  // Original auditions belong to the player that started them.
  useEffect(() => { setCommand(undefined); }, [command]);
  // The Studio knows an older version is on screen, so dropped notes can say where they would go.
  useEffect(() => {
    setPreviewingId(previewing ? shown.id : null);
    return () => setPreviewingId(null);
  }, [previewing, shown.id]);
  const preview = useMemo(() => p.cutsPending && !previewing
    ? previewClock(p.cutRanges, p.sourceDurationSec) : undefined,
    [p.cutsPending, previewing, p.cutRanges, p.sourceDurationSec]);
  const fps = (preview && p.sourceFps) || shown.fps || p.sourceFps || 30;
  const noteIds = notesForVersion(p, version.id, "review").map((n) => n.id);
  const removedCount = useMemo(() => groups.filter(g => !g.kept).length, [groups]);
  const saved = p.cutRanges.filter((c) => !c.kept).reduce((n, c) => n + c.duration, 0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (sideMode !== "audit") return;
    const rows = list.current?.querySelectorAll<HTMLElement>("[data-cut]");
    let active: HTMLElement | undefined;
    const unsubscribe = head.subscribe(() => {
      let lo = 0, hi = groups.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (groups[mid].srcEnd <= head.source) lo = mid + 1;
        else hi = mid;
      }
      const row = groups[lo]?.srcStart <= head.source ? rows?.[lo] : undefined;
      if (row === active) return;
      active?.removeAttribute("data-current");
      row?.setAttribute("data-current", "");
      active = row;
    });
    return () => { unsubscribe(); active?.removeAttribute("data-current"); };
  }, [head, groups, sideMode]);
  const chosen = groups.find((g) => g.id === selected);

  // A new cut list makes old join results wrong; clear them.
  const rangesRef = useRef(p.cutRanges);
  useEffect(() => {
    if (rangesRef.current !== p.cutRanges) setJoinAudit(null);
    rangesRef.current = p.cutRanges;
  }, [p.cutRanges]);

  function seek(t: number) {
    const v = video.current;
    if (v) {
      v.pause();
      const raw = v.dataset.source === "true";
      const source = !raw && preview ? preview.resume(t) : t;
      const edited = recordTime(source, shown);
      v.currentTime = raw || preview ? source : edited;
      head.update(source, edited, false);
      setAnchor(edited);
    }
  }
  function playOriginal(start: number, end: number) {
    setCommand({
      kind: "source",
      start: Math.max(0, start - 0.35),
      end: end + 0.35,
      label: `${frameTimecode(start, fps)} – ${frameTimecode(end, fps)}`,
      nonce: Date.now(),
    });
  }
  function playEditAt(srcSec: number) {
    const v = video.current;
    if (!v) return;
    if (v.dataset.source === "true") return;
    const at = Math.max(0, (preview ? preview.toEdit(srcSec) : recordTime(srcSec, shown)) - 1.25);
    v.currentTime = preview ? preview.toSource(at) : at;
    void run(() => v.play());
  }
  function selectGroup(g: CutGroup) {
    setSelected(g.id);
    setSpan(null);
    seek(g.srcStart);
  }
  const key = useMemo(() => signature(p), [p]);
  const history = histories.get(p.id);
  const available = history?.signature === key ? history : undefined;
  const writing = useRef(false);
  function edit(change: Change | "undo" | "redo") {
    if (busy || previewing || writing.current) return;
    if (typeof change === "string" && !(change === "redo" ? available?.future.length : available?.past.length)) return;
    writing.current = true;
    const client: CutClient<ProjectState> = {
      load: async () => (await api<{ project: ProjectState }>("projects/" + encodeURIComponent(p.id))).project,
      send: (route, body) => api<{ project: ProjectState; unchanged?: boolean }>(endpoint(route), "POST", body),
    };
    void run(async () => {
      // An undo can take several requests. Show only where it ends.
      const release = hold(p.id);
      try {
        const out = await applyEdit(client, p, available, change);
        if (out.history) histories.set(p.id, out.history);
        else histories.delete(p.id);
        release();
        merge(out.project);
        if (out.message) throw new Error(out.message);
        setSpan(null);
      } finally {
        release();
        writing.current = false;
      }
    });
  }
  function toggleGroup(g: CutGroup) {
    edit({ edits: g.rangeIds.map(rangeId => ({ rangeId, kept: !g.kept })) });
  }
  function applySpan(kept: boolean) {
    if (span) edit({ srcStart: Number(span.start.toFixed(6)), srcEnd: Number(span.end.toFixed(6)), kept });
  }
  function lock() {
    setConfirmLock(false);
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
    );
  }

  const shortcut = useEffectEvent((e: KeyboardEvent) => {
    if (e.repeat || e.defaultPrevented) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "z") {
      if (typingIn(e.target) || document.querySelector("dialog[open]") || previewing) return;
      if (e.shiftKey ? available?.future.length : available?.past.length) {
        e.preventDefault();
        edit(e.shiftKey ? "redo" : "undo");
      }
      return;
    }
    if (ignoreShortcut(e)) return;
    if (!["q", "w", "s"].includes(e.key) || sideMode !== "audit" || !groups.length) return;
    const at = head.source;
    const idx = groups.findIndex((g) => g.id === selected);
    const group =
      e.key === "q"
        ? groups[idx > 0 ? idx - 1 : groups.length - 1]
        : e.key === "w"
          ? groups[(idx + 1) % groups.length]
          : chosen || groups.find((g) => g.srcStart <= at && at < g.srcEnd);
    if (!group) return;
    e.preventDefault();
    setSelected(group.id);
    if (e.key === "s") {
      if (!busy && !previewing) toggleGroup(group);
    } else {
      seek(group.srcStart);
      requestAnimationFrame(() => document.querySelector(".audit-row.selected")?.scrollIntoView({ block: "nearest" }));
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  const rows = useMemo(() => groups.map((g) => (
    <article key={g.id} data-cut={g.id} className={selected === g.id ? "audit-row selected" : "audit-row"}>
      <div className="between">
        <button className="cut-time" aria-pressed={selected === g.id} onClick={() => selectGroup(g)} title="Minutes:seconds:frames">
          {frameTimecode(g.srcStart, fps)} <span>· {g.duration.toFixed(2)}s</span>
        </button>
        <small className="tag">{g.kept ? "kept" : g.label}</small>
      </div>
      <p>
        {g.beforeText?.split(" ").slice(-4).join(" ")}{" "}
        {g.kept ? <span>{g.text}</span> : <del>{g.text || "pause"}</del>}{" "}
        {g.afterText?.split(" ").slice(0, 4).join(" ")}
      </p>
      <div className="toolbar">
        <button
          title="See and hear this moment in the original recording"
          onClick={() => {
            setSelected(g.id);
            playOriginal(g.srcStart, g.srcEnd);
          }}
        >
          <Play size={12} />
          Original
        </button>
        <button
          disabled={before}
          title="Play from just before this cut"
          onClick={() => {
            setSelected(g.id);
            playEditAt(g.srcStart);
          }}
        >
          {preview ? "Preview edit" : "Play edit"}
        </button>
        <button disabled={busy || previewing} onClick={() => toggleGroup(g)}>
          <RotateCcw size={12} />
          {g.kept ? "Cut" : "Put back"}
        </button>
      </div>
      {g.rangeIds.length > 1 && (
        <details className="parts">
          <summary>{g.rangeIds.length} parts</summary>
          {g.rangeIds.map((rid) => {
            const r = p.cutRanges.find((x) => x.id === rid);
            if (!r) return null;
            return (
              <div key={rid} className="part-row">
                <code>{frameTimecode(r.srcStart, fps)}</code>
                <small>
                  {r.reason === "silence" ? "pause" : r.reason || "cut"} · {r.duration.toFixed(2)}s
                </small>
                <button
                  disabled={busy || previewing}
                  onClick={() => edit({ edits: [{ rangeId: r.id, kept: !r.kept }] })}
                >
                  {r.kept ? "Cut" : "Put back"}
                </button>
              </div>
            );
          })}
        </details>
      )}
    </article>
  )),
    [groups, selected, fps, before, preview, busy, previewing, p, shown, run, available, merge, endpoint]);

  const runLabel =
    p.cutsPending && noteIds.length
      ? `Render changes and apply ${noteIds.length} note${noteIds.length === 1 ? "" : "s"}`
      : p.cutsPending
        ? "Render changes"
        : `Apply ${noteIds.length} note${noteIds.length === 1 ? "" : "s"}`;
  const hasWork = p.cutsPending || noteIds.length > 0;
  const flagged = (joinAudit?.joins ?? []).filter((j) => !j.clean && j.issues.length);

  return (
    <>
      <div className="cut-summary">
        <div>
          <h1>{p.cutsPending ? "Review your changes" : p.cutLocked ? "Cut locked" : "Review your cut"}</h1>
          <p>
            {timecode(p.sourceDurationSec)} original <span>→</span> {timecode(p.sourceDurationSec - saved)}{" "}
            {p.cutsPending ? "planned" : "edited"} <strong>{saved.toFixed(1)}s removed</strong>
            {takeGroups.length > 0 && <> · <strong>{takeGroups.length} repeated line{takeGroups.length === 1 ? "" : "s"}</strong></>}
            {p.joinMetrics?.fillersRemoved ? <> · {p.joinMetrics.fillersRemoved} filler{p.joinMetrics.fillersRemoved === 1 ? "" : "s"}</> : null}
          </p>
        </div>
        <div className="wrap run-actions">
          <button
            disabled={busy || !p.cutRanges.length}
            title="Check every join against the source audio for clipped words"
            onClick={() =>
              void run(async () => {
                const res = await api<JoinAudit>(endpoint("audit-joins"), "POST", {});
                setJoinAudit(res);
                setSideMode("audit");
              })
            }
          >
            <ShieldCheck size={14} />{" "}
            {joinAudit
              ? joinAudit.flaggedCount === 0
                ? `Joins clean (${joinAudit.joinsTotal})`
                : `${joinAudit.flaggedCount} of ${joinAudit.joinsTotal} joins to check`
              : "Check joins"}
          </button>
          {available && !previewing && (
            <>
              <button disabled={busy || !available.past.length} onClick={() => edit("undo")} title="Undo cut edit (Cmd/Ctrl+Z)">Undo</button>
              <button disabled={busy || !available.future.length} onClick={() => edit("redo")} title="Redo cut edit (Shift+Cmd/Ctrl+Z)">Redo</button>
            </>
          )}
          {p.cutsPending && (
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const res = await api<{ project: ProjectState }>(endpoint("reset-cuts"), "POST", {});
                  histories.delete(p.id);
                  merge(res.project);
                })
              }
            >
              Reset edits
            </button>
          )}
          {hasWork && (
            <button
              className="primary"
              disabled={busy}
              title="Make a new version with your cut edits and queued notes"
              onClick={() => void run(() => launch(endpoint("apply-cut-feedback"), { noteIds }))}
            >
              {runLabel}
            </button>
          )}
          {!p.cutLocked && (
            <span className="lock-group">
              {confirmLock ? (
                <>
                  <small>
                    {noteIds.length} note{noteIds.length === 1 ? "" : "s"} not applied. Lock anyway?
                  </small>
                  <button disabled={busy} onClick={lock}>
                    Lock anyway
                  </button>
                  <button onClick={() => setConfirmLock(false)}>Cancel</button>
                </>
              ) : (
                <>
                  {noteIds.length > 0 && !p.cutsPending && (
                    <small>
                      {noteIds.length} note{noteIds.length === 1 ? "" : "s"} not applied
                    </small>
                  )}
                  <button
                    className={hasWork ? "" : "primary"}
                    disabled={busy || p.cutsPending}
                    title={
                      p.cutsPending
                        ? "Render or reset your edits first, then lock"
                        : "Lock this version, then master the sound and color"
                    }
                    onClick={() => (noteIds.length ? setConfirmLock(true) : lock())}
                  >
                    Lock and master
                  </button>
                </>
              )}
            </span>
          )}
        </div>
      </div>
      {preview && (
        <p className="pending-note" role="status">
          Preview edit skips cuts in the source recording. Render changes to create the finished version.
        </p>
      )}
      <div className="review-grid">
        <section className="panel">
          <header>
            <h2>{p.name}</h2>
            <div className="version-strip" aria-label="Versions">
              {p.versions.length > 5 && (
                <button type="button" aria-expanded={allVersions} onClick={() => setAllVersions(!allVersions)}>
                  {allVersions ? "Show latest" : "Show all"}
                </button>
              )}
              {(allVersions ? p.versions : p.versions.slice(-5)).map((v) => {
                const isActive = v.id === version.id;
                const savedPct =
                  p.sourceDurationSec > 0
                    ? Math.round(((p.sourceDurationSec - v.durationSec) / p.sourceDurationSec) * 100)
                    : 0;
                const fix = qaFix(v.needsFix);
                const timing = captionTimingText(captionTiming({ versionId: v.id, url: v.videoUrl }));
                return (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={v.id === shown.id}
                    className={[isActive ? "active-version" : "", fix ? "needs-fix" : ""].filter(Boolean).join(" ") || undefined}
                    title={[
                      `${v.id} · ${versionTitle(v)} (${timecode(v.durationSec)})${isActive ? " · active" : " · click to preview"}`,
                      fix ? `Needs a fix: ${fix.reason}. ${fix.step}` : "",
                      timing ? timing.detail : "",
                    ].filter(Boolean).join("\n")}
                    onClick={() => {
                      setConfirmRestore(false);
                      setPreviewId(isActive ? null : v.id);
                    }}
                  >
                    <code>{v.id}</code>
                    {savedPct > 0 && <span className="trim-delta">-{savedPct}%</span>}
                    {fix && <span className="fix-mark">needs a fix</span>}
                    {timing && !timing.passed && <span className="fix-mark">captions off</span>}
                  </button>
                );
              })}
              {p.audioMetrics && (
                <code className="audio-chip" title="Measured loudness and signal to noise after mastering">
                  {levelText(p.audioMetrics.integratedLufs, "LUFS", p.audioMetrics.unavailableReason)}
                  {p.audioMetrics.snrDb !== undefined ? ` · SNR ${Math.round(p.audioMetrics.snrDb)}dB` : ""}
                </code>
              )}
            </div>
          </header>
          {previewing && (
            <div className="preview-bar" role="status">
              <Eye size={14} />
              <span>
                Previewing <strong>{shown.id}</strong> · {versionTitle(shown)}. Your active version is {version.id}.
              </span>
              {confirmRestore ? (
                <>
                  <small>
                    This adds a new version copied from {shown.id} and makes it active. {version.id} stays in History.
                  </small>
                  <button
                    className="primary"
                    disabled={busy || p.cutsPending}
                    title={p.cutsPending ? "Render or reset your edits first" : undefined}
                    onClick={() =>
                      void run(async () => {
                        const d = await api<{ project: ProjectState }>(
                          endpoint("versions/" + shown.id + "/restore"),
                          "POST",
                          {},
                        );
                        merge(d.project);
                      })
                    }
                  >
                    Make active
                  </button>
                  <button onClick={() => setConfirmRestore(false)}>Cancel</button>
                </>
              ) : (
                <>
                  <button
                    disabled={busy || p.cutsPending}
                    title={p.cutsPending ? "Render or reset your edits first" : "Copy this version and make it active"}
                    onClick={() => setConfirmRestore(true)}
                  >
                    Make this the active version
                  </button>
                  <button aria-label={`Back to ${version.id}`} onClick={() => setPreviewId(null)}>
                    <X size={13} /> Back to {version.id}
                  </button>
                </>
              )}
            </div>
          )}
          <Player
            key={shown.id}
            project={p}
            version={shown}
            preview={preview}
            video={video}
            time={head.record}
            head={head}
            command={command}
            onBefore={setBefore}
            onPause={setAnchor}
          />
          <Waveform
            selected={chosen?.rangeIds}
            project={p}
            head={head}
            span={span}
            onSpan={(s) => {
              setSpan(s);
              if (s) setSelected("");
            }}
            seek={(t) => {
              setSelected(groups.find((g) => g.srcStart <= t && t < g.srcEnd)?.id || "");
              seek(t);
            }}
          />
          {span ? (
            <div className="toolbar span-toolbar">
              <code title="Minutes:seconds:frames">
                {frameTimecode(span.start, fps)} – {frameTimecode(span.end, fps)}
              </code>
              <small>{(span.end - span.start).toFixed(2)}s selected</small>
              <button className="primary" disabled={busy || previewing} onClick={() => applySpan(false)}>
                <Scissors size={13} /> Cut selection
              </button>
              <button disabled={busy || previewing} onClick={() => applySpan(true)}>
                Keep selection
              </button>
              <button onClick={() => playOriginal(span.start, span.end)}>
                <Play size={12} /> Play original
              </button>
              <button aria-label="Clear selection" onClick={() => setSpan(null)}>
                <X size={13} />
              </button>
            </div>
          ) : (
            chosen && (
              <div className="toolbar">
                <code title="Minutes:seconds:frames">
                  {frameTimecode(chosen.srcStart, fps)} – {frameTimecode(chosen.srcEnd, fps)}
                </code>
                <small>{chosen.duration.toFixed(2)}s</small>
                <button disabled={busy || previewing} onClick={() => toggleGroup(chosen)}>
                  {chosen.kept ? "Cut" : "Put it back"}
                </button>
                {/* A kept row has no cut to move. Its edges belong to the cuts beside it. */}
                {!chosen.kept && <EdgeNudge move={item => edit({ edits: [item] })} p={p} group={chosen} fps={fps} disabled={busy || previewing} />}
              </div>
            )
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
            <h2 title="Q / W: previous or next cut. S: cut or put back the selected cut.">
              {sideMode === "audit" ? "Cuts" : sideMode === "checks" ? "Checks" : sideMode === "takes" ? "Takes" : "Transcript"}
            </h2>
            <div className="segments side-tabs">
              <button type="button" aria-pressed={sideMode === "audit"} onClick={() => setSideMode("audit")}>
                Cuts ({removedCount})
              </button>
              {takeGroups.length > 0 && (
                <button type="button" aria-pressed={sideMode === "takes"} onClick={() => setSideMode("takes")}>
                  Takes ({takeGroups.length})
                </button>
              )}
              <button type="button" aria-pressed={sideMode === "checks"} onClick={() => setSideMode("checks")}>
                Checks
              </button>
              <button type="button" aria-pressed={sideMode === "transcript"} onClick={() => setSideMode("transcript")}>
                Transcript
              </button>
            </div>
          </header>
          <div className="side-scroll" ref={list}>
            {sideMode === "checks" ? (
              <CutChecks p={p} levelsReason={levelsLock(shown.id, version.id)} head={head} seek={(srcSec) => seek(srcSec)} />
            ) : sideMode === "transcript" ? (
              <TranscriptPanel
                project={p}
                version={shown}
                lockedReason={previewing ? previewReason(shown.id, version.id, "Fix words changes") : undefined}
                head={head}
                seekSource={(srcSec) => seek(srcSec)}
              />
            ) : sideMode === "takes" ? (
              <div className="takes-list">
                {takeGroups.map((group) => {
                  const using = takeInUse(group);
                  return (
                    <article key={group.id} className="audit-row">
                      <div className="between">
                        <strong title={group.takes[0]?.text}>{takeTitle(group)}</strong>
                        <small className="tag">
                          {using !== undefined ? `Using take ${using} of ${group.takes.length}` : `${group.takes.length} takes`}
                        </small>
                      </div>
                      <div className="stack" style={{ gap: 8, marginTop: 8 }}>
                        {group.takes.map((t) => {
                          const active = t.selected || t.takeIndex === using;
                          return (
                            <div key={t.takeIndex} className={"take-option" + (active ? " selected" : "")}>
                              <div className="between">
                                <code>
                                  Take {t.takeIndex} · {timecode(t.start)}
                                </code>
                                <small className="tag">Score {Math.round(t.score)}</small>
                              </div>
                              <p>{t.text}</p>
                              <div className="toolbar">
                                <button type="button" onClick={() => playOriginal(t.start, t.end)}>
                                  <Play size={12} /> Play take
                                </button>
                                <button
                                  type="button"
                                  disabled={busy || active || previewing}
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
                                  {active ? "In use" : "Use this take"}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <>
                {joinAudit && (
                  <section className="join-results" aria-label="Join check results">
                    <div className="between">
                      <strong>
                        {flagged.length
                          ? `${flagged.length} join${flagged.length === 1 ? "" : "s"} to check`
                          : `All ${joinAudit.joinsTotal} joins sound clean`}
                      </strong>
                      <button aria-label="Close join results" onClick={() => setJoinAudit(null)}>
                        <X size={13} />
                      </button>
                    </div>
                    {flagged.map((j) => {
                      const g = groups.find(
                        (x) => x.srcStart >= j.srcOutSec - 0.001 && x.srcEnd <= j.srcInSec + 0.001 && !x.kept,
                      );
                      return (
                        <article key={j.leftRangeId + j.rightRangeId} className="join-row">
                          <code>{frameTimecode(j.outputSec, fps)}</code>
                          <p>{j.issues.join("; ")}</p>
                          <div className="toolbar">
                            <button onClick={() => playEditAt(j.srcOutSec)}>
                              <Play size={12} /> Play join
                            </button>
                            {g && <button onClick={() => selectGroup(g)}>Go to cut</button>}
                          </div>
                        </article>
                      );
                    })}
                  </section>
                )}
                <label className="check inset">
                  <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
                  Show kept sections
                </label>
                {groups.length === 0 && <p className="inset">No cuts in this pass.</p>}
                {rows}
              </>
            )}
          </div>
        </aside>
      </div>
      {previewing ? (
        <p className="pending-note" role="status">
          {previewReason(shown.id, version.id, "Notes attach to")}
        </p>
      ) : (
        <Feedback
          project={p}
          version={version}
          tab="review"
          anchor={anchor.record}
          live={preview ? previewNote(p, anchor.source, version) : undefined}
          freeze={() => {
            video.current?.pause();
            setAnchor(head.record);
          }}
        />
      )}
    </>
  );
}

/** In and Out nudges for the selected cut, one frame at a time. */
function EdgeNudge({ p, group, fps, disabled, move }: { move: (item: Edit) => void; p: ProjectState; group: CutGroup; fps: number; disabled: boolean }) {
  const frame = 1 / fps;
  const first = p.cutRanges.find((r) => r.id === group.rangeIds[0]);
  const last = p.cutRanges.find((r) => r.id === group.rangeIds[group.rangeIds.length - 1]);
  if (!first || !last) return null;
  const left = p.cutRanges[p.cutRanges.indexOf(first) - 1];
  const right = p.cutRanges[p.cutRanges.indexOf(last) + 1];
  const canShrink = (r: typeof first) => r.srcEnd - r.srcStart >= 2 * frame - 0.000001;
  const snap = (t: number) => Number((Math.round(t / frame) * frame).toFixed(6));
  const nudgeIn = (frames: number) =>
    move({
      rangeId: first.id,
      srcStart: snap(Math.max(0, Math.min(first.srcEnd - frame, first.srcStart + frames * frame))),
    });
  const nudgeOut = (frames: number) =>
    move({
      rangeId: last.id,
      srcEnd: snap(
        Math.min(p.sourceDurationSec || last.srcEnd + frame, Math.max(last.srcStart + frame, last.srcEnd + frames * frame)),
      ),
    });
  return (
    <div className="nudge-group" aria-label="Move the cut edges one frame at a time">
      <span>In {frameTimecode(first.srcStart, fps)}</span>
      <button
        type="button"
        disabled={disabled || !left || left.duration < 2 * frame - 0.000001}
        title="Start the cut one frame earlier"
        onClick={() => nudgeIn(-1)}
      >
        -1f
      </button>
      <button type="button" disabled={disabled || !left || !canShrink(first)} title="Start the cut one frame later" onClick={() => nudgeIn(1)}>
        +1f
      </button>
      <span>Out {frameTimecode(last.srcEnd, fps)}</span>
      <button type="button" disabled={disabled || !right || !canShrink(last)} title="End the cut one frame earlier" onClick={() => nudgeOut(-1)}>
        -1f
      </button>
      <button
        type="button"
        disabled={disabled || !right || right.duration < 2 * frame - 0.000001}
        title="End the cut one frame later"
        onClick={() => nudgeOut(1)}
      >
        +1f
      </button>
    </div>
  );
}
