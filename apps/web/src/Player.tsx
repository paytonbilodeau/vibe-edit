import { notesForVersion } from "@vibe-edit/shared";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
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
  Square,
} from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { api, timecode } from "./studio";
import { ignoreShortcut, playerAction } from "./keys";
import { guideWindow, versionTitle } from "./format";
import { cropWindowPct } from "./finish";
import { recordTime, sourceTime } from "./timeline";
import { createScrubber, frameStep } from "./scrub";
import type { Playhead } from "./playhead";
import { previewSkip, skipDelayMs, type PreviewClock } from "./preview";

// Safari and the desktop WebKit view can switch to keyframes alone above 2x.
const webkit = /AppleWebKit/.test(navigator.userAgent) && !/(Chrome|Chromium|Edg)\//.test(navigator.userAgent);
const speeds = webkit ? [0.25, 0.5, 1, 1.5, 2] : [0.25, 0.5, 1, 1.5, 2, 3];

type GuideMode = "off" | "9:16" | "16:9";

/** Play a stretch of the original recording with picture and sound, then return to the edit. */
export interface PlayerCommand {
  kind: "source";
  start: number;
  end: number;
  label: string;
  nonce: number;
}

export function Player({
  project: p,
  version,
  video,
  time,
  onTime,
  head,
  overlay,
  onPause,
  onPlayingChange,
  command,
  preview,
  onBefore,
  simple = false,
}: {
  project: ProjectState;
  version?: VersionRecord;
  video: RefObject<HTMLVideoElement | null>;
  time: number;
  head?: Playhead;
  onTime?: (t: number) => void;
  overlay?: ReactNode;
  onPause?: (t: number) => void;
  onPlayingChange?: (playing: boolean) => void;
  command?: PlayerCommand;
  preview?: PreviewClock;
  onBefore?: (before: boolean) => void;
  /** Hide Compare when there is only the source to show. */
  simple?: boolean;
}) {
  const [crop, setCrop] = useState<{
      key: string;
      win: { left: number; top: number; width: number; height: number };
      onFace: boolean;
    } | null>(null),
    [speed, setSpeed] = useState(1),
    [rawTime, setRawTime] = useState(0),
    [playing, setPlaying] = useState(false),
    [compare, setCompare] = useState(false),
    [against, setAgainst] = useState(version?.parentId || "raw"),
    [showRaw, setShowRaw] = useState(false),
    [flashAfter, setFlashAfter] = useState(false),
    [guide, setGuide] = useState<GuideMode>("off"),
    [skipToast, setSkipToast] = useState(""),
    [original, setOriginal] = useState<{ end: number; back: number; label: string } | null>(null);
  const other = useRef<HTMLVideoElement>(null);
  const previousMedia = useRef<HTMLVideoElement | null>(null);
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
  const sourceMedia = showRaw || !!preview;
  const duration = showRaw
      ? p.sourceDurationSec || version?.durationSec || 1
      : preview?.duration || version?.durationSec || p.sourceDurationSec || 1,
    fps = (sourceMedia && p.sourceFps) || version?.fps || p.sourceFps || 30;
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

  function applySeek(v: HTMLVideoElement) {
    const pending = pendingSeek.current;
    if (v !== video.current || !pending || !v.readyState) return;
    pendingSeek.current = null;
    v.playbackRate = speed;
    v.currentTime = Math.min(v.duration || pending.time, pending.time);
    if (pending.play) void v.play().catch(() => { if (v === video.current) updatePlaying(false); });
    else updatePlaying(false);
  }

  // The active ref follows the visible element. Ignore late media events from the hidden one.
  useLayoutEffect(() => {
    const v = video.current;
    if (!v) return;
    const prev = previousMedia.current;
    if (prev && prev !== v) {
      const target = sourceMedia ? sourceTime(prev.currentTime, version) : recordTime(prev.currentTime, version);
      pendingSeek.current ??= { time: preview ? preview.resume(target) : target, play: !prev.paused };
      prev.pause();
    } else if (!prev && head && (preview || head.record > 0)) {
      pendingSeek.current = { time: preview ? preview.resume(head.source) : head.record, play: false };
    }
    previousMedia.current = v;
    applySeek(v);
  }, [sourceMedia, video]);

  useLayoutEffect(() => {
    onBefore?.(showRaw);
    const v = video.current;
    if (!v || !preview || showRaw) return;
    // One media element carries both tracks. A single seek skips audio and picture together.
    const lead = () => (v.paused ? 0 : Math.min(.5 / fps, v.playbackRate / 120));
    // True while the playhead sits in a removed span that runs to the end of the file.
    let parked = false;
    const skip = () => {
      if (v.seeking) return;
      const next = previewSkip(preview, v.currentTime, lead(), v.duration, parked);
      parked = next.atEnd;
      if (next.to !== undefined) v.currentTime = next.to;
      if (next.atEnd && !v.paused) v.pause();
    };
    let frame = 0;
    const tick = () => {
      skip();
      if (!v.paused) frame = requestAnimationFrame(tick);
    };
    // A hidden tab gets no animation frames. Time the next skip for the start of the next removed span.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!document.hidden || v.paused || v.seeking) return;
      const wait = skipDelayMs(preview, v.currentTime, v.playbackRate, lead());
      if (wait === undefined) return;
      timer = setTimeout(() => {
        skip();
        arm();
      }, Math.max(4, wait));
    };
    const start = () => {
      cancelAnimationFrame(frame);
      // Nothing is left to play after a removed ending. Play starts over, as it does at the end of a file.
      if (parked && !v.paused) {
        parked = false;
        v.currentTime = preview.resume(0);
      }
      tick();
      arm();
    };
    const moved = () => {
      skip();
      arm();
    };
    start();
    v.addEventListener("play", start);
    v.addEventListener("pause", arm);
    v.addEventListener("seeking", arm);
    v.addEventListener("seeked", moved);
    v.addEventListener("ratechange", arm);
    v.addEventListener("timeupdate", skip);
    document.addEventListener("visibilitychange", start);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      v.removeEventListener("play", start);
      v.removeEventListener("pause", arm);
      v.removeEventListener("seeking", arm);
      v.removeEventListener("seeked", moved);
      v.removeEventListener("ratechange", arm);
      v.removeEventListener("timeupdate", skip);
      document.removeEventListener("visibilitychange", start);
    };
  }, [preview, showRaw, fps, video]);

  const scrubber = useRef<ReturnType<typeof createScrubber> | null>(null);
  const slider = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const v = video.current;
    if (!v) return;
    const queue = createScrubber(v, fps);
    scrubber.current = queue;
    v.addEventListener("play", queue.flush);
    return () => {
      v.removeEventListener("play", queue.flush);
      queue.cancel();
    };
  }, [video, fps, preview, showRaw]);

  function toMedia(t: number) {
    return !showRaw && preview ? preview.toSource(t) : t;
  }
  function step(frames: number) {
    const v = video.current;
    if (v) {
      v.pause();
      scrubber.current?.flush();
      const t = preview && !showRaw ? preview.toEdit(v.currentTime) : v.currentTime;
      v.currentTime = toMedia(frameStep(t, frames, fps, duration));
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
    scrubber.current?.flush();
    if (v && preview) {
      v.currentTime = nextRaw ? v.currentTime : preview.resume(v.currentTime);
      setRawTime(v.currentTime);
      setShowRaw(nextRaw);
      return;
    }
    if (v) {
      const cur = pendingSeek.current?.time ?? v.currentTime;
      const target = nextRaw
        ? sourceTime(cur, version)
        : recordTime(cur, version);
      pendingSeek.current = { time: Math.max(0, target), play: !v.paused };
    }
    const nextTime = pendingSeek.current?.time ?? 0;
    setRawTime(nextTime);
    setShowRaw(nextRaw);
    if (!nextRaw) {
      setFlashAfter(true);
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlashAfter(false), 1400);
    } else {
      setFlashAfter(false);
    }
  }
  /** Show the original recording from `start` and play it until `end`. */
  function playSource(cmd: PlayerCommand) {
    const v = video.current;
    if (!v) return;
    if (!canFlipRaw || !version) {
      v.currentTime = Math.max(0, cmd.start);
      void v.play().catch(() => {});
      return;
    }
    setOriginal({
      end: Math.min(p.sourceDurationSec || cmd.end, cmd.end),
      back: preview ? preview.resume(cmd.start) : recordTime(cmd.start, version),
      label: cmd.label,
    });
    setFlashAfter(false);
    if (sourceMedia) {
      setShowRaw(true);
      v.currentTime = Math.max(0, cmd.start);
      void v.play().catch(() => {});
      return;
    }
    pendingSeek.current = { time: Math.max(0, cmd.start), play: true };
    setRawTime(cmd.start);
    setShowRaw(true);
  }
  /** Leave the original and go back to the edit where the cut is. */
  function stopOriginal() {
    const v = video.current;
    const back = original?.back ?? 0;
    setOriginal(null);
    if (v) v.pause();
    if (!showRaw) return;
    if (preview && v) v.currentTime = back;
    else pendingSeek.current = { time: back, play: false };
    setShowRaw(false);
  }
  const commandNonce = command?.nonce;
  useEffect(() => {
    if (command) playSource(command);
  }, [commandNonce]);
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
      const srcT = sourceMedia ? v.currentTime : sourceTime(v.currentTime, version);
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
  }, [compare, against, version, video, refVer, sourceMedia]);
  const key = useEffectEvent((e: KeyboardEvent) => {
    if (ignoreShortcut(e)) return;
    const v = video.current;
    if (!v) return;
    const action = playerAction(e);
    if (!action) return;
    e.preventDefault();
    if (action === "toggle") toggle();
    else if (action === "prevFrame") step(-1);
    else if (action === "nextFrame") step(1);
    else if (action === "pause") v.pause();
    else if (action === "backSec") step(-fps);
    else if (action === "play") void v.play().catch(() => {});
    else if (action === "flipRaw") {
      setOriginal(null);
      flipRaw();
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  function handleTimeUpdate(cur: number) {
    if (!sourceMedia && version?.cutMap?.removedSpans?.length) {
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
    if (sourceMedia) {
      if (!head) setRawTime(cur);
      if (original && (cur >= original.end || video.current?.ended)) {
        stopOriginal();
        return;
      }
    }
    prevTime.current = cur;
    const record = sourceMedia ? recordTime(cur, version) : cur;
    head?.update(sourceMedia ? cur : sourceTime(cur, version), record, !video.current?.paused);
    onTime?.(record);
  }

  const readTime = () => {
    const source = head?.source ?? rawTime;
    return showRaw ? source : preview ? preview.toEdit(source) : head?.record ?? time;
  };
  const displayTime = readTime();
  const counter = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    function paint() {
      const t = readTime();
      if (slider.current && !scrubber.current?.pending()) slider.current.value = String(t);
      const text = timecode(t);
      if (counter.current && counter.current.textContent !== text) counter.current.textContent = text;
    }
    if (head) return head.subscribe(paint);
    paint();
  }, [head, showRaw, preview, displayTime, duration]);
  useEffect(() => {
    if (!head || !playing) return;
    let frame = 0;
    const tick = () => {
      const v = video.current;
      if (v && !v.paused && !v.seeking) handleTimeUpdate(v.currentTime);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, head, version, sourceMedia, original]);
  const frameW = (sourceMedia ? p.sourceWidth : version?.width) || p.sourceWidth || version?.width || 16;
  const frameH = (sourceMedia ? p.sourceHeight : version?.height) || p.sourceHeight || version?.height || 9;
  // On wide footage the 9:16 guide shows the window the engine would crop, centered on the face.
  const cropKey = sourceMedia || !version ? "source" : version.id;
  const wantsCrop = guide === "9:16" && frameW / frameH > 9 / 16 + 0.01;
  const pausedAt = Math.round((sourceMedia ? head?.source ?? rawTime : displayTime) * 2) / 2;
  useEffect(() => {
    if (!wantsCrop || playing) return;
    let active = true;
    const timer = setTimeout(() => {
      api<{ crop916?: { x: number; y: number; w: number; h: number }; method?: string; facesDetected?: number }>(
        "projects/" + encodeURIComponent(p.id) + "/inspect/faces",
        "POST",
        { atSec: pausedAt, versionId: cropKey },
      )
        .then((res) => {
          const pct = cropWindowPct(res.crop916);
          if (active && pct) setCrop({ key: cropKey, win: pct, onFace: res.method !== "fallback" && (res.facesDetected ?? 0) > 0 });
        })
        .catch(() => undefined); // Keep the centered guide when the check is not available.
    }, 350);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [wantsCrop, playing, cropKey, pausedAt, p.id]);
  const engineCrop = wantsCrop && crop?.key === cropKey ? crop : null;
  const win =
    guide === "off"
      ? null
      : engineCrop?.win ?? guideWindow(frameW, frameH, guide === "9:16" ? 9 / 16 : 16 / 9);
  const cropped = !!win && (win.width < 99.5 || win.height < 99.5);
  const leftLabel = showRaw ? "Raw footage" : preview ? "Preview edit" : version ? `${version.id} · ${versionTitle(version)}` : "Edit";
  const rightLabel = refVer ? `${refVer.id} · ${versionTitle(refVer)}` : "Raw footage";

  return (
    <div className="player">
      <div className={"screens " + (compare ? "compare" : "")}>
        <div className="screen">
          <div
            className="video-wrap"
            style={{
              aspectRatio: frameW + " / " + frameH,
            }}
          >
            {(canFlipRaw ? [false, true] : [false]).map(raw => {
              const active = raw === sourceMedia;
              return (
                <video
                  key={raw ? "source" : "render"}
                  playsInline
                  ref={active ? video : undefined}
                  aria-hidden={!active}
                  style={active ? undefined : { display: "none" }}
                  data-source={active && showRaw}
                  src={raw ? p.sourceVideoUrl : version?.videoUrl || p.sourceVideoUrl}
                  preload={canFlipRaw ? "auto" : "metadata"}
                  onLoadedMetadata={e => applySeek(e.currentTarget)}
                  onTimeUpdate={(e) => active && handleTimeUpdate(e.currentTarget.currentTime)}
                  onSeeked={(e) => {
                    if (!active) return;
                    const cur = e.currentTarget.currentTime;
                    const mapped = sourceMedia && version ? recordTime(cur, version) : cur;
                    handleTimeUpdate(cur);
                    if (e.currentTarget.paused) onPause?.(mapped);
                  }}
                  onPlay={() => active && updatePlaying(true)}
                  onPause={(e) => {
                    if (!active) return;
                    updatePlaying(false);
                    const cur = e.currentTarget.currentTime;
                    handleTimeUpdate(cur);
                    onPause?.(sourceMedia && version ? recordTime(cur, version) : cur);
                  }}
                  onEnded={() => active && updatePlaying(false)}
                />
              );
            })}
            {win && (
              <div
                className={"safe-guide safe-" + guide.replace(":", "-") + (cropped ? " cropped" : "")}
                style={{ left: win.left + "%", top: win.top + "%", width: win.width + "%", height: win.height + "%" }}
                aria-hidden="true"
              >
                {cropped && (
                  <span className="sg-crop-label">
                    {guide} crop{engineCrop ? (engineCrop.onFace ? " · on the face" : " · centered") : ""}
                  </span>
                )}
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
            {original && showRaw ? (
              <span className="before-after-pill raw original-pill" role="status">
                ORIGINAL · {original.label}
                <button type="button" aria-label="Stop and go back to the edit" onClick={stopOriginal}>
                  <Square size={10} /> Stop
                </button>
              </span>
            ) : (
              (showRaw || flashAfter) && (
                <span className={"before-after-pill " + (showRaw ? "raw" : "edited")}>
                  {showRaw ? "BEFORE · RAW" : `AFTER · ${version?.id || "EDIT"}`}
                </span>
              )
            )}
            {compare && !showRaw && !flashAfter && <span className="pane-badge">{leftLabel}</span>}
            {skipToast && <span className="skip-toast">{skipToast}</span>}
            {!showRaw && overlay}
          </div>
        </div>
        {compare && (
          <div className="screen">
            <div
              className="video-wrap"
              style={{
                aspectRatio:
                  (refVer?.width || p.sourceWidth || 16) + " / " + (refVer?.height || p.sourceHeight || 9),
              }}
            >
              <video playsInline ref={other} muted src={refVer?.videoUrl || p.sourceVideoUrl} />
              <span className="pane-badge">{rightLabel}</span>
            </div>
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
          <span ref={counter}>{timecode(displayTime)}</span> / {timecode(duration)}
        </code>
        <div className="scrubber-wrap">
          <input
            aria-label="Seek video"
            type="range"
            min="0"
            max={duration || 1}
            step={1 / fps}
            ref={slider}
            defaultValue={0}
            onChange={(e) => {
              video.current?.pause();
              scrubber.current?.seek(toMedia(Number(e.currentTarget.value)));
            }}
          />
          {!showRaw && duration > 0 && activeNotes.length > 0 && (
            <div className="scrubber-pins" aria-label="Timeline feedback notes">
              {activeNotes.map((n) => {
                // Notes stay attached to the rendered version even when the preview moves their pins.
                const at = preview ? preview.toEdit(sourceTime(n.timestampSec, version)) : n.timestampSec;
                const pct = Math.min(99, Math.max(1, (at / duration) * 100));
                return (
                  <button
                    key={n.id}
                    type="button"
                    className="note-pin"
                    style={{ left: `${pct}%` }}
                    aria-label={`Jump to note at ${timecode(at)}: ${n.text}`}
                    onClick={() => {
                      const v = video.current;
                      if (v) {
                        v.pause();
                        scrubber.current?.cancel();
                        v.currentTime = toMedia(at);
                        onTime?.(n.timestampSec);
                        onPause?.(n.timestampSec);
                      }
                    }}
                  >
                    <span className="note-pin-tip">
                      {timecode(at)} · {n.text.slice(0, 44)}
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
          {speeds.map((n) => (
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
            onClick={() => {
              setOriginal(null);
              flipRaw();
            }}
          >
            <ArrowLeftRight size={14} />
            {showRaw ? "Before (Raw)" : preview ? "After (Preview)" : "After (Edit)"}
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
        {!simple && (
          <button aria-pressed={compare} onClick={() => setCompare(!compare)}>
            <Columns2 size={15} />
            Compare
          </button>
        )}
        {compare && !simple && (
          <select
            className="compare-select"
            aria-label="Compare with"
            value={against}
            onChange={(e) => setAgainst(e.target.value)}
          >
            <option value="raw">Raw footage</option>
            {p.versions
              .filter((v) => v.id !== version?.id && v.id !== "raw")
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {v.id} · {versionTitle(v)}
                </option>
              ))}
          </select>
        )}
      </div>
    </div>
  );
}
