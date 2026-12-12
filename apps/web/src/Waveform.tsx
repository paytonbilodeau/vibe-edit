import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectState } from "@vibe-edit/shared";
import { api, timecode } from "./studio";
type Wave = { peaks: number[]; durationSec: number };
const ZOOMS = [1, 2, 4, 8] as const;

export function Waveform({
  project: p,
  time,
  seek,
  selected,
}: {
  project: ProjectState;
  time: number;
  selected?: string;
  seek: (s: number) => void;
}) {
  const ref = useRef<HTMLCanvasElement>(null),
    [wave, setWave] = useState<Wave>(),
    [error, setError] = useState(""),
    [zoom, setZoom] = useState<(typeof ZOOMS)[number]>(1),
    [layoutTick, setLayoutTick] = useState(0);
  const colorsRef = useRef({
    surface: "#141515",
    accent: "#72dfa5",
    waveOff: "#545b56",
    ink: "#f2f0ef",
  });
  const sortedRanges = useMemo(
    () => [...p.cutRanges].sort((a, b) => a.srcStart - b.srcStart),
    [p.cutRanges],
  );

  useEffect(() => {
    let active = true;
    api<Wave>("projects/" + p.id + "/waveform")
      .then((w) => active && setWave(w))
      .catch((e) => active && setError(e.message));
    return () => {
      active = false;
    };
  }, [p.id]);

  // Observe container resizes and light/dark theme changes once instead of per playback tick.
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const readColors = () => {
      const css = getComputedStyle(canvas);
      colorsRef.current = {
        surface: css.getPropertyValue("--surface").trim() || "#141515",
        accent: css.getPropertyValue("--accent").trim() || "#72dfa5",
        waveOff: css.getPropertyValue("--wave-off").trim() || "#545b56",
        ink: css.getPropertyValue("--ink").trim() || "#f2f0ef",
      };
      setLayoutTick((n) => n + 1);
    };
    const observer = new ResizeObserver(() => setLayoutTick((n) => n + 1));
    observer.observe(canvas);
    const theme = new MutationObserver(readColors);
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    readColors();
    return () => {
      observer.disconnect();
      theme.disconnect();
    };
  }, [wave]);

  const totalDur = wave?.durationSec || p.sourceDurationSec || 1;
  const viewDur = totalDur / zoom;
  const viewStart =
    zoom === 1
      ? 0
      : Math.max(0, Math.min(totalDur - viewDur, time - viewDur * 0.5));
  const viewEnd = viewStart + viewDur;

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !wave) return;
    let raf = requestAnimationFrame(() => {
      const width = canvas.clientWidth;
      if (!width) return;
      const h = 72;
      const scale = devicePixelRatio || 1;
      const targetW = Math.round(width * scale);
      const targetH = Math.round(h * scale);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      const { surface, accent, waveOff, ink } = colorsRef.current;
      ctx.fillStyle = surface;
      ctx.fillRect(0, 0, width, h);
      const warning = getComputedStyle(canvas).getPropertyValue("--warn");
      for (const range of sortedRanges) {
        if (range.srcStart >= viewEnd) break;
        if (range.srcEnd <= viewStart || (range.kept && range.id !== selected)) continue;
        const x = Math.max(0, (range.srcStart - viewStart) / viewDur) * width;
        const w = Math.max(1, Math.min(1, (range.srcEnd - viewStart) / viewDur) * width - x);
        ctx.fillStyle = range.kept ? accent : warning;
        ctx.globalAlpha = range.id === selected ? 0.24 : 0.11;
        ctx.fillRect(x, 0, w, h);
        ctx.globalAlpha = 1;
        ctx.fillRect(x, 0, w, range.id === selected ? 4 : 2);
      }
      let ri = 0;
      while (ri < sortedRanges.length && sortedRanges[ri].srcEnd <= viewStart)
        ri++;
      const peakLen = wave.peaks.length;
      for (let x = 0; x < width; x += 3) {
        const t = viewStart + (x / width) * viewDur;
        while (ri < sortedRanges.length && sortedRanges[ri].srcEnd <= t) ri++;
        const cut = sortedRanges[ri];
        ctx.fillStyle =
          cut && cut.srcStart <= t && !cut.kept ? waveOff : accent;
        const idx = Math.min(
          peakLen - 1,
          Math.max(0, Math.floor((t / totalDur) * peakLen)),
        );
        const peak = Math.max(
          1,
          Math.min(1, Math.abs(wave.peaks[idx] || 0)) * 57,
        );
        ctx.fillRect(x, (h - peak) / 2, 2, peak);
      }
      if (time >= viewStart && time <= viewEnd) {
        ctx.fillStyle = ink;
        ctx.fillRect(
          Math.min(width - 2, ((time - viewStart) / viewDur) * width),
          0,
          2,
          h,
        );
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [selected, sortedRanges, wave, time, viewStart, viewDur, viewEnd, totalDur, layoutTick]);

  const timeFromClientX = (el: HTMLCanvasElement, clientX: number) => {
    const r = el.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / (r.width || 1)));
    return Math.max(0, Math.min(totalDur, viewStart + frac * viewDur));
  };

  if (error) return <small role="status">{error}</small>;
  return (
    <div className="wave">
      <div className="between">
        <strong>Source waveform</strong>
        <div className="wave-tools">
          <div className="segments zoom-bar" aria-label="Waveform zoom">
            {ZOOMS.map((z) => (
              <button
                key={z}
                type="button"
                aria-pressed={zoom === z}
                onClick={() => setZoom(z)}
              >
                {z}x
              </button>
            ))}
          </div>
          <code>{timecode(time)}</code>
        </div>
      </div>
      <canvas
        ref={ref}
        aria-label="Scrub source waveform"
        role="slider"
        aria-valuenow={time}
        aria-valuemin={0}
        aria-valuemax={wave?.durationSec || 0}
        tabIndex={0}
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          const idx = ZOOMS.indexOf(zoom);
          const next =
            e.deltaY < 0
              ? Math.min(ZOOMS.length - 1, idx + 1)
              : Math.max(0, idx - 1);
          setZoom(ZOOMS[next]);
        }}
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
          seek(timeFromClientX(e.currentTarget, e.clientX));
        }}
        onPointerMove={(e) => {
          if (e.buttons === 1) {
            seek(timeFromClientX(e.currentTarget, e.clientX));
          }
        }}
      />
      <small>
        {wave
          ? zoom > 1
            ? `Amber marks a cut · Showing ${timecode(viewStart)} – ${timecode(viewEnd)} (${zoom}x)`
            : "Amber marks a cut. Select a span to adjust its edges."
          : "Loading audio peaks…"}
      </small>
    </div>
  );
}
