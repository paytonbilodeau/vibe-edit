import { notesForVersion } from "@vibe-edit/shared";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Play,
  Pause,
  Columns2,
  StepBack,
  StepForward,
  ArrowLeftRight,
  Frame,
} from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { editable, timecode } from "./studio";
import { recordTime, sourceTime } from "./timeline";

type GuideMode = "off" | "9:16" | "16:9";

export function Player({
  project: p,
  version,
  video,
  time,
  onTime,
  overlay,
  onPause,
  onPlayingChange,
  onSourceTime,
}: {
  project: ProjectState;
  version?: VersionRecord;
  video: RefObject<HTMLVideoElement | null>;
  time: number;
  onTime: (t: number) => void;
  overlay?: ReactNode;
  onPause?: (t: number) => void;
  onSourceTime?: (time: number | null) => void;
  onPlayingChange?: (playing: boolean) => void;
}) {
  const [speed, setSpeed] = useState(1),
    [rawTime, setRawTime] = useState(0),
    [playing, setPlaying] = useState(false),
    [compare, setCompare] = useState(false),
    [against, setAgainst] = useState(version?.parentId || "raw"),
    [showRaw, setShowRaw] = useState(false),
    [flashAfter, setFlashAfter] = useState(false),
    [guide, setGuide] = useState<GuideMode>("off"),
    [skipToast, setSkipToast] = useState("");
  const other = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<{ time: number; play: boolean } | null>(null);
  const prevTime = useRef(0);
  const skipTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const canFlipRaw = Boolean(
    version && version.stage !== "raw" && p.sourceVideoUrl,
  );
  const refVer = p.versions.find((v) => v.id === against);
  const duration = showRaw
      ? p.sourceDurationSec || version?.durationSec || 1
      : version?.durationSec || p.sourceDurationSec || 1,
    fps = version?.fps || p.sourceFps || 30;
  const activeNotes = notesForVersion(p, version?.id);

  useEffect(() => {
    return () => {
      clearTimeout(skipTimer.current);
      clearTimeout(flashTimer.current);
    };
  }, []);

  function updatePlaying(next: boolean) {
    setPlaying(next);
    onPlayingChange?.(next);
  }

  function step(frames: number) {
    const v = video.current;
    if (v) {
      v.pause();
      v.currentTime = Math.min(
        duration,
        Math.max(0, v.currentTime + frames / fps),
      );
    }
  }
  function toggle() {
    const v = video.current;
    if (v) {
      if (v.paused) void v.play().catch(() => {});
      else v.pause();
    }
  }
  function flipRaw() {
    if (!canFlipRaw || !version) return;
    const v = video.current;
    const nextRaw = !showRaw;
    if (v) {
      const cur = v.currentTime;
      const target = nextRaw
        ? sourceTime(cur, version)
        : recordTime(cur, version);
      pendingSeek.current = { time: Math.max(0, target), play: !v.paused };
    }
    const nextTime = pendingSeek.current?.time ?? 0;
    setRawTime(nextTime);
    onSourceTime?.(nextRaw ? nextTime : null);
    setShowRaw(nextRaw);
    if (!nextRaw) {
      setFlashAfter(true);
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlashAfter(false), 1400);
    } else {
      setFlashAfter(false);
    }
  }
  function cycleGuide() {
    setGuide((g) => (g === "off" ? "9:16" : g === "9:16" ? "16:9" : "off"));
  }
  useEffect(() => {
    const v = video.current;
    if (v) v.playbackRate = speed;
  }, [speed, video, version?.id, showRaw]);
  useEffect(() => {
    const v = video.current,
      o = other.current;
    if (!v || !o || !compare) return;
    let raf = 0;
    function sync() {
      if (!v || !o) return;
      const srcT = showRaw ? v.currentTime : sourceTime(v.currentTime, version);
      const target = recordTime(srcT, refVer);
      if (
        o.readyState > 0 &&
        Math.abs(o.currentTime - target) > (v.paused ? 0.012 : 0.09)
      )
        o.currentTime = target;
      o.playbackRate = v.playbackRate;
      if (v.paused && !o.paused) o.pause();
      if (!v.paused && o.paused && !o.ended) void o.play().catch(() => {});
      raf = requestAnimationFrame(sync);
    }
    sync();
    return () => cancelAnimationFrame(raf);
  }, [compare, against, version, video, refVer, showRaw]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        editable(e.target) ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        document.querySelector("dialog[open]")
      )
        return;
      const v = video.current;
      if (!v) return;
      if (
        [" ", "ArrowLeft", "ArrowRight", "j", "k", "l", "\\"].includes(e.key)
      ) {
        e.preventDefault();
        if (e.key === " ") toggle();
        if (e.key === "ArrowLeft") step(-1);
        if (e.key === "ArrowRight") step(1);
        if (e.key === "k") v.pause();
        if (e.key === "j") step(-fps);
        if (e.key === "l") void v.play().catch(() => {});
        if (e.key === "\\") flipRaw();
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  function handleTimeUpdate(cur: number) {
    if (!showRaw && version?.cutMap?.removedSpans?.length) {
      const prev = prevTime.current;
      if (cur > prev && cur - prev < 0.7) {
        const crossed = version.cutMap.removedSpans.find(
          (c) => c.outputSec > prev && c.outputSec <= cur && c.removedSec >= 0.2,
        );
        if (crossed) {
          setSkipToast(`Skipped ${crossed.removedSec.toFixed(1)}s cut`);
          clearTimeout(skipTimer.current);
          skipTimer.current = setTimeout(() => setSkipToast(""), 1600);
        }
      }
    }
    if (showRaw) {
      setRawTime(cur);
      onSourceTime?.(cur);
    }
    prevTime.current = cur;
    onTime(showRaw && version ? recordTime(cur, version) : cur);
  }

  const displayTime = showRaw ? rawTime : time;

  return (
    <div className="player">
      <div className={"screens " + (compare ? "compare" : "")}>
        <div className="screen">
          <div
            className="video-wrap"
            style={{
              aspectRatio:
                (version?.width || p.sourceWidth || 16) +
                " / " +
                (version?.height || p.sourceHeight || 9),
            }}
          >
            <video
              playsInline
              ref={video}
              data-source={showRaw}
              src={showRaw ? p.sourceVideoUrl : version?.videoUrl || p.sourceVideoUrl}
              preload="metadata"
              onLoadedMetadata={(e) => {
                const pending = pendingSeek.current;
                if (pending) {
                  e.currentTarget.currentTime = Math.min(
                    e.currentTarget.duration || pending.time,
                    pending.time,
                  );
                  e.currentTarget.playbackRate = speed;
                  if (pending.play) void e.currentTarget.play().catch(() => {});
                  pendingSeek.current = null;
                }
              }}
              onTimeUpdate={(e) => handleTimeUpdate(e.currentTarget.currentTime)}
              onSeeked={(e) => {
                const cur = e.currentTarget.currentTime;
                const mapped = showRaw && version ? recordTime(cur, version) : cur;
                onTime(mapped);
                onPause?.(mapped);
              }}
              onPlay={() => updatePlaying(true)}
              onPause={(e) => {
                updatePlaying(false);
                const cur = e.currentTarget.currentTime;
                onPause?.(showRaw && version ? recordTime(cur, version) : cur);
              }}
              onEnded={() => updatePlaying(false)}
            />
            {guide !== "off" && (
              <div
                className={"safe-guide safe-" + guide.replace(":", "-")}
                aria-hidden="true"
              >
                {guide === "9:16" ? (
                  <>
                    <div className="sg-band sg-top">Top 14% header</div>
                    <div className="sg-band sg-bottom">
                      Bottom 22% captions &amp; CTA
                    </div>
                    <div className="sg-band sg-right">UI</div>
                    <div className="sg-box sg-social" />
                  </>
                ) : (
                  <>
                    <div className="sg-box sg-action" />
                    <div className="sg-box sg-title">Title safe 90%</div>
                  </>
                )}
              </div>
            )}
            {(showRaw || flashAfter) && (
              <span
                className={"before-after-pill " + (showRaw ? "raw" : "edited")}
              >
                {showRaw ? "BEFORE · RAW" : `AFTER · ${version?.id || "EDIT"}`}
              </span>
            )}
            {skipToast && <span className="skip-toast">{skipToast}</span>}
            {!showRaw && overlay}
          </div>
        </div>
        {compare && (
          <div className="screen">
            <video
              playsInline
              ref={other}
              muted
              src={refVer?.videoUrl || p.sourceVideoUrl}
            />
          </div>
        )}
      </div>
      <div className="transport">
        <button aria-label="Previous frame" onClick={() => step(-1)}>
          <StepBack size={15} />
        </button>
        <button aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button aria-label="Next frame" onClick={() => step(1)}>
          <StepForward size={15} />
        </button>
        <code>
          {timecode(displayTime)} / {timecode(duration)}
        </code>
        <div className="scrubber-wrap">
          <input
            aria-label="Seek video"
            type="range"
            min="0"
            max={duration || 1}
            step={1 / fps}
            value={Math.min(duration || 1, displayTime)}
            onChange={(e) => {
              const v = video.current;
              if (v) {
                v.pause();
                v.currentTime = Number(e.target.value);
                const mapped =
                  showRaw && version ? recordTime(v.currentTime, version) : v.currentTime;
                onTime(mapped);
                onPause?.(mapped);
              }
            }}
          />
          {!showRaw && duration > 0 && activeNotes.length > 0 && (
            <div className="scrubber-pins" aria-label="Timeline feedback notes">
              {activeNotes.map((n) => {
                const pct = Math.min(99, Math.max(1, (n.timestampSec / duration) * 100));
                return (
                  <button
                    key={n.id}
                    type="button"
                    className="note-pin"
                    style={{ left: `${pct}%` }}
                    aria-label={`Jump to note at ${timecode(n.timestampSec)}: ${n.text}`}
                    onClick={() => {
                      const v = video.current;
                      if (v) {
                        v.pause();
                        v.currentTime = n.timestampSec;
                        onTime(n.timestampSec);
                        onPause?.(n.timestampSec);
                      }
                    }}
                  >
                    <span className="note-pin-tip">
                      {timecode(n.timestampSec)} · {n.text.slice(0, 44)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
      <div className="toolbar">
        <div className="segments" aria-label="Playback speed">
          {[1, 1.5, 2, 3].map((n) => (
            <button
              key={n}
              aria-pressed={n === speed}
              onClick={() => setSpeed(n)}
            >
              {n}x
            </button>
          ))}
        </div>
        {canFlipRaw && (
          <button
            type="button"
            aria-pressed={showRaw}
            title="Press \ to flip instantly between raw and edited"
            onClick={flipRaw}
          >
            <ArrowLeftRight size={14} />
            {showRaw ? "Before (Raw)" : "After (Edit)"}
            <kbd>\</kbd>
          </button>
        )}
        <button
          type="button"
          aria-pressed={guide !== "off"}
          title="Toggle non-destructive safe-zone framing guides"
          onClick={cycleGuide}
        >
          <Frame size={14} />
          {guide === "off" ? "Safe guides" : `Guide · ${guide}`}
        </button>
        <button aria-pressed={compare} onClick={() => setCompare(!compare)}>
          <Columns2 size={15} />
          Compare
        </button>
        {compare && (
          <select
            aria-label="Compare with"
            value={against}
            onChange={(e) => setAgainst(e.target.value)}
          >
            <option value="raw">Raw footage</option>
            {p.versions
              .filter((v) => v.id !== version?.id && v.id !== "raw")
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {v.id} · {v.title}
                </option>
              ))}
          </select>
        )}
      </div>
    </div>
  );
}
