import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Play, Pause, Columns2, StepBack, StepForward } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { editable, timecode } from "./studio";
import { recordTime, sourceTime } from "./timeline";
export function Player({
  project: p,
  version,
  video,
  time,
  onTime,
  overlay,
  onPause,
}: {
  project: ProjectState;
  version?: VersionRecord;
  video: RefObject<HTMLVideoElement | null>;
  time: number;
  onTime: (t: number) => void;
  overlay?: ReactNode;
  onPause?: (t: number) => void;
}) {
  const [speed, setSpeed] = useState(1),
    [playing, setPlaying] = useState(false),
    [compare, setCompare] = useState(false),
    [against, setAgainst] = useState(version?.parentId || "raw");
  const other = useRef<HTMLVideoElement>(null);
  const refVer = p.versions.find((v) => v.id === against);
  const duration = version?.durationSec || p.sourceDurationSec,
    fps = version?.fps || p.sourceFps || 30;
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
  useEffect(() => {
    const v = video.current;
    if (v) v.playbackRate = speed;
  }, [speed, video, version?.id]);
  useEffect(() => {
    const v = video.current,
      o = other.current;
    if (!v || !o || !compare) return;
    let raf = 0;
    function sync() {
      if (!v || !o) return;
      const target = recordTime(sourceTime(v.currentTime, version), refVer);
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
  }, [compare, against, version, video, refVer]);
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
      if ([" ", "ArrowLeft", "ArrowRight", "j", "k", "l"].includes(e.key)) {
        e.preventDefault();
        if (e.key === " ") toggle();
        if (e.key === "ArrowLeft") step(-1);
        if (e.key === "ArrowRight") step(1);
        if (e.key === "k") v.pause();
        if (e.key === "j") step(-fps);
        if (e.key === "l") void v.play().catch(() => {});
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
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
              src={version?.videoUrl || p.sourceVideoUrl}
              preload="metadata"
              onTimeUpdate={(e) => onTime(e.currentTarget.currentTime)}
              onSeeked={(e) => {
                const t = e.currentTarget.currentTime;
                onTime(t);
                onPause?.(t);
              }}
              onPlay={() => setPlaying(true)}
              onPause={(e) => {
                setPlaying(false);
                onPause?.(e.currentTarget.currentTime);
              }}
            />
            {overlay}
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
          {timecode(time)} / {timecode(duration)}
        </code>
        <input
          aria-label="Seek video"
          type="range"
          min="0"
          max={duration || 1}
          step={1 / fps}
          value={time}
          onChange={(e) => {
            const v = video.current;
            if (v) {
              v.pause();
              v.currentTime = Number(e.target.value);
              onTime(v.currentTime);
              onPause?.(v.currentTime);
            }
          }}
        />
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
