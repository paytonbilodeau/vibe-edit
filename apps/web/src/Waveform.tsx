import { useEffect, useRef, useState } from "react";
import type { ProjectState } from "@vibe-edit/shared";
import { api, timecode } from "./studio";
type Wave = { peaks: number[]; durationSec: number };
export function Waveform({
  project: p,
  time,
  seek,
}: {
  project: ProjectState;
  time: number;
  seek: (s: number) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null),
    [wave, setWave] = useState<Wave>(),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<Wave>("projects/" + p.id + "/waveform")
      .then((w) => active && setWave(w))
      .catch((e) => active && setError(e.message));
    return () => {
      active = false;
    };
  }, [p.id]);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !wave) return;
    function paint() {
      if (!canvas || !wave) return;
      const width = canvas.clientWidth,
        h = 72,
        scale = devicePixelRatio || 1;
      canvas.width = width * scale;
      canvas.height = h * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(scale, scale);
      const css = getComputedStyle(canvas);
      ctx.fillStyle = css.getPropertyValue("--surface");
      ctx.fillRect(0, 0, width, h);
      const ranges = [...p.cutRanges].sort((a, b) => a.srcStart - b.srcStart);
      let ri = 0;
      for (let x = 0; x < width; x += 3) {
        const frac = x / width,
          t = frac * wave.durationSec;
        while (ri < ranges.length && ranges[ri].srcEnd <= t) ri++;
        const cut = ranges[ri];
        ctx.fillStyle = css.getPropertyValue(
          cut && cut.srcStart <= t && !cut.kept ? "--wave-off" : "--accent",
        );
        const peak = Math.max(
          1,
          Math.min(
            1,
            Math.abs(wave.peaks[Math.floor(frac * wave.peaks.length)] || 0),
          ) * 57,
        );
        ctx.fillRect(x, (h - peak) / 2, 2, peak);
      }
      ctx.fillStyle = css.getPropertyValue("--ink");
      ctx.fillRect(
        Math.min(width - 2, (time / (wave.durationSec || 1)) * width),
        0,
        2,
        h,
      );
    }
    const observer = new ResizeObserver(paint);
    observer.observe(canvas);
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    paint();
    return () => {
      observer.disconnect();
      theme.disconnect();
    };
  }, [p.cutRanges, wave, time]);
  if (error) return <small role="status">{error}</small>;
  return (
    <div className="wave">
      <div className="between">
        <strong>Source waveform</strong>
        <code>{timecode(time)}</code>
      </div>
      <canvas
        ref={ref}
        aria-label="Scrub source waveform"
        role="slider"
        aria-valuenow={time}
        aria-valuemin={0}
        aria-valuemax={wave?.durationSec || 0}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.stopPropagation();
            e.preventDefault();
            seek(
              Math.max(
                0,
                Math.min(
                  wave?.durationSec || 0,
                  time + (e.key === "ArrowLeft" ? -1 : 1) / (p.sourceFps || 30),
                ),
              ),
            );
          }
        }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          const r = e.currentTarget.getBoundingClientRect();
          seek(
            Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) *
              (wave?.durationSec || 0),
          );
        }}
        onPointerMove={(e) => {
          if (e.buttons === 1) {
            const r = e.currentTarget.getBoundingClientRect();
            seek(
              Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) *
                (wave?.durationSec || 0),
            );
          }
        }}
      />
      <small>
        {wave
          ? "Mint spans are kept. Dim spans are cut."
          : "Loading audio peaks…"}
      </small>
    </div>
  );
}
