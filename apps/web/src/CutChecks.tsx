import type { Playhead } from "./playhead";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Info, SlidersHorizontal, Timer, Wind } from "lucide-react";
import type { ProjectState } from "@vibe-edit/shared";
import { api, timecode, useStudio } from "./studio";
import { levelRows, type LevelsReport } from "./finish";

interface ReviewItem {
  atSec: number;
  kind: string;
  severity: "fix" | "check" | "info";
  message: string;
}
interface Review {
  items: ReviewItem[];
  counts: Record<string, number>;
  joins: number;
}
interface FitDrop {
  start: number;
  end: number;
  text: string;
  savesSec: number;
  value: number;
  why: string[];
}
interface FitResult {
  currentSec: number;
  targetSec: number;
  predictedSec: number;
  drops: FitDrop[];
  applied: boolean;
  note?: string;
  project?: ProjectState;
}

const ICON = { fix: AlertTriangle, check: Info, info: Info } as const;

/** Pre-export checks for the current cut: review list, tighten pauses near the playhead, fit to length. */
export function CutChecks({ p, head, seek, levelsReason }: { p: ProjectState; levelsReason?: string; head: Playhead; seek: (srcSec: number) => void }) {
  const { endpoint, run, busy, merge, launch } = useStudio();
  const here = useRef<HTMLSpanElement>(null);
  useEffect(() => head.subscribe(() => {
    if (here.current) here.current.textContent = timecode(head.source);
  }), [head]);
  const [levels, setLevels] = useState<LevelsReport | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [tightened, setTightened] = useState<string>("");
  const [target, setTarget] = useState<string>("");
  const [fit, setFit] = useState<FitResult | null>(null);
  const kept = p.cutRanges.filter((r) => r.kept).reduce((n, r) => n + r.duration, 0);

  const runReview = () => run(async () => setReview(await api<Review>(endpoint("cuts/review"), "POST", {})));
  const tightenHere = (span: number | null) =>
    run(async () => {
      const body = span === null ? {} : { startSec: Math.max(0, head.source - span), endSec: head.source + span };
      const res = await api<{ pausesShortened: number; removedSec: number; applied: boolean; project?: ProjectState }>(
        endpoint("cuts/tighten"), "POST", body);
      if (res.project) merge(res.project);
      setTightened(res.pausesShortened ? `${res.pausesShortened} pause${res.pausesShortened === 1 ? "" : "s"} shortened, ${res.removedSec.toFixed(1)}s saved. Play the preview to hear it.` : "No long pauses there.");
    });
  const fitTo = (apply: boolean) =>
    run(async () => {
      const res = await api<FitResult>(endpoint("story/fit"), "POST", { targetSec: Number(target), apply });
      if (res.project) merge(res.project);
      setFit(res);
    });

  const measureLevels = () => run(async () => setLevels(await api<LevelsReport>(endpoint("audio/levels"), "POST", {})));
  const levelView = levels ? levelRows(levels) : null;

  return (
    <div className="checks">
      <section className="checks-block">
        <div className="between">
          <strong>Cut review</strong>
          <button type="button" disabled={busy || !p.cutRanges.length} onClick={() => void runReview()}>
            {review ? "Run again" : "Review cut"}
          </button>
        </div>
        {!review && <p className="inset">Checks every join, the ending and long pauses against the source audio.</p>}
        {review && review.items.length === 0 && (
          <p className="inset ok-line"><CheckCircle2 size={14} /> Nothing to fix across {review.joins} joins.</p>
        )}
        {review?.items.map((it, i) => {
          const Icon = ICON[it.severity] ?? Info;
          return (
            <button key={i} type="button" className={`check-item ${it.severity}`} onClick={() => seek(it.atSec)}>
              <Icon size={13} />
              <code>{timecode(it.atSec)}</code>
              <span>{it.message}</span>
            </button>
          );
        })}
      </section>

      <section className="checks-block">
        <div className="between">
          <strong><Wind size={13} /> Tighten pauses</strong>
        </div>
        <div className="toolbar">
          <button type="button" disabled={busy || !p.cutRanges.length} title="Shorten pauses within 15 seconds of the playhead"
            onClick={() => void tightenHere(15)}>Here (<span ref={here} />)</button>
          <button type="button" disabled={busy || !p.cutRanges.length} onClick={() => void tightenHere(null)}>Whole cut</button>
        </div>
        {tightened && <p className="inset" role="status">{tightened}</p>}
      </section>

      <section className="checks-block">
        <div className="between">
          <strong><SlidersHorizontal size={13} /> Even levels</strong>
          {!levelsReason && levels && levelView && (
            <small className={"tag" + (levelView.even ? "" : " warn-tag")}>
              {levelView.even ? "even" : `${levels.rangeP10P90Db.toFixed(1)} dB apart`}
            </small>
          )}
        </div>
        <div className="toolbar">
          <button type="button" disabled={busy || !p.cutRanges.length || !!levelsReason} title={levelsReason} onClick={() => void measureLevels()}>Measure</button>
          <button type="button" disabled={busy || !p.cutRanges.length || !!levelsReason} title={levelsReason ?? "Save a copy with even phrase levels in exports"}
            onClick={() => void run(() => launch(endpoint("audio/even-levels"), {}))}>Even levels</button>
        </div>
        {levelsReason ? <p className="inset" role="status">{levelsReason}</p> : levelView ? (
          <>
            <p className={"inset" + (levelView.even ? " ok-line" : "")} role="status">
              {levelView.even && <CheckCircle2 size={14} />} {levelView.summary}
            </p>
            {levelView.rows.map((q) => (
              <div key={q.kind + q.start} className={"check-item " + (q.kind === "loud" ? "check" : "info")}>
                <code>{timecode(q.start)}</code>
                <span>
                  {q.kind === "loud" ? "Loud" : "Quiet"} phrase at {q.levelDb.toFixed(1)} dB
                </span>
              </div>
            ))}
          </>
        ) : (
          <p className="inset">Brings quiet asides up and loud bursts down, with each move in a pause. Run it before the master.</p>
        )}
      </section>

      <section className="checks-block">
        <div className="between">
          <strong><Timer size={13} /> Fit to length</strong>
          <small className="tag">now {kept.toFixed(1)}s</small>
        </div>
        <div className="toolbar">
          <input aria-label="Target seconds" type="number" min={1} step={1} placeholder="seconds" value={target}
            onChange={(e) => { setTarget(e.target.value); setFit(null); }} style={{ width: 90 }} />
          <button type="button" disabled={busy || !Number(target)} onClick={() => void fitTo(false)}>Preview</button>
          <button type="button" className="primary" disabled={busy || !fit || fit.applied || !fit.drops.length} onClick={() => void fitTo(true)}>Apply</button>
        </div>
        {fit && (
          <>
            <p className="inset" role="status">
              {fit.drops.length
                ? `${fit.applied ? "Dropped" : "Would drop"} ${fit.drops.length} sentence${fit.drops.length === 1 ? "" : "s"}: ${fit.currentSec.toFixed(1)}s to ${fit.predictedSec.toFixed(1)}s.`
                : fit.note || "Already within the target."}
              {fit.applied ? " Play the preview to hear it." : ""}
            </p>
            {fit.drops.map((d, i) => (
              <button key={i} type="button" className="check-item check" onClick={() => seek(d.start)}>
                <code>{timecode(d.start)}</code>
                <span><del>{d.text}</del> <small>-{d.savesSec.toFixed(1)}s</small></span>
              </button>
            ))}
          </>
        )}
      </section>
    </div>
  );
}
