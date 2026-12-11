import { useEffect, useRef, useState } from "react";
import { Play, Pause } from "lucide-react";
import type { StyleTokens, MotionTemplate } from "@vibe-edit/shared";
export function PreviewCard({
  template,
  aspect,
  tokens,
}: {
  template: MotionTemplate;
  aspect: string;
  tokens?: StyleTokens;
}) {
  const frame = useRef<HTMLIFrameElement>(null),
    [time, setTime] = useState(1.5),
    [play, setPlay] = useState(false),
    [ready, setReady] = useState(0);
  const currentTime = useRef(time);
  const origin = location.origin,
    duration = template.defaultDurationSec;
  useEffect(() => {
    const listener = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== origin)
        return;
      if (e.data?.type === "vibe:ready") setReady((n) => n + 1);
      if (e.data?.type === "vibe:time" && Number.isFinite(e.data.time)) {
        currentTime.current = e.data.time;
        setTime(e.data.time);
      }
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [origin]);
  useEffect(() => {
    frame.current?.contentWindow?.postMessage(
      { type: "vibe:preview", tokens, aspect },
      origin,
    );
  }, [tokens, aspect, ready, origin]);
  useEffect(() => {
    frame.current?.contentWindow?.postMessage(
      { type: "vibe:preview", time: currentTime.current, play },
      origin,
    );
  }, [play, ready, origin]);
  return (
    <div className="preview">
      <div
        className={"preview-window " + (aspect === "9:16" ? "portrait" : "")}
      >
        <iframe
          ref={frame}
          title={template.name + " animation"}
          sandbox="allow-scripts allow-same-origin"
          loading="lazy"
          src={
            "/library/templates/viewer.html?slug=" +
            encodeURIComponent(template.slug) +
            "&aspect=" +
            encodeURIComponent(aspect)
          }
        />
      </div>
      <div className="transport">
        <button
          aria-label={(play ? "Pause " : "Play ") + template.name}
          onClick={() => setPlay((v) => !v)}
        >
          {play ? <Pause size={13} /> : <Play size={13} />}
        </button>
        <input
          aria-label={"Scrub " + template.name}
          type="range"
          min={0}
          max={duration}
          step={1 / 60}
          value={time}
          onChange={(e) => {
            setPlay(false);
            currentTime.current = Number(e.target.value);
            setTime(currentTime.current);
            frame.current?.contentWindow?.postMessage(
              { type: "vibe:preview", time: currentTime.current, play: false },
              origin,
            );
          }}
        />
        <code>{duration}s</code>
      </div>
    </div>
  );
}
