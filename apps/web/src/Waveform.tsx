import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectState } from "@vibe-edit/shared";
import { api, timecode } from "./studio";
import { reportsTime, type Playhead } from "./playhead";
type Wave = { peaks: number[]; durationSec: number };
export type Span = { start: number; end: number };
/** Pixels the pointer must travel before a press becomes a span selection. */
const DRAG_PX = 5;
const ZOOMS = [1, 2, 4, 8] as const;

export function Waveform({
  project: p,
  head,
  seek,
  selected,
  span,
  onSpan,
}: {
  project: ProjectState;
  head: Playhead;
  /** Range ids to highlight: one cut, or every part of a grouped cut. */
  selected?: string | string[];
  seek: (s: number) => void;
  /** The span marked by dragging, in source seconds. */
  span?: Span | null;
  onSpan?: (span: Span | null) => void;
}) {
  const drag = useRef<{ x: number; t: number; moved: boolean } | null>(null);
  const [draft, setDraft] = useState<Span | null>(null);
  const shown = draft ?? span ?? null;
  const selectedKey = Array.isArray(selected) ? selected.join(",") : selected || "";
  const isSelected = useMemo(() => new Set(selectedKey ? selectedKey.split(",") : []), [selectedKey]);
  const ref = useRef<HTMLCanvasElement>(null),
    [wave, setWave] = useState<Wave>(),
    [error, setError] = useState(false),
    [attempt, setAttempt] = useState(0),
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
      .catch(() => active && setError(true));
    return () => {
      active = false;
    };
  }, [p.id, attempt]);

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
  const [center, setCenter] = useState(0);
  const marker = useRef<HTMLDivElement>(null), counter = useRef<HTMLElement>(null);
  const lastHead = useRef<number | undefined>(undefined);
  const viewStart =
    zoom === 1
      ? 0
      : Math.max(0, Math.min(totalDur - viewDur, center - viewDur * 0.5));
  const viewEnd = viewStart + viewDur;
  useEffect(() => head.subscribe(() => {
    const t = head.source;
    if (zoom > 1 && (t < viewStart || t > viewEnd)) setCenter(t);
    const pos = Math.min(1, Math.max(0, (t - viewStart) / viewDur));
    if (marker.current) marker.current.style.left = pos * 100 + "%";
    const text = timecode(t);
    if (counter.current && counter.current.textContent !== text) counter.current.textContent = text;
    if (reportsTime(lastHead.current, t, head.playing)) {
      ref.current?.setAttribute("aria-valuenow", t.toFixed(3));
      ref.current?.setAttribute("aria-valuetext", text + " of " + timecode(totalDur));
    }
    lastHead.current = t;
  }), [head, viewStart, viewEnd, viewDur, zoom, wave, totalDur]);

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
        const on = isSelected.has(range.id);
        if (range.srcEnd <= viewStart || (range.kept && !on)) continue;
        const x = Math.max(0, (range.srcStart - viewStart) / viewDur) * width;
        const w = Math.max(1, Math.min(1, (range.srcEnd - viewStart) / viewDur) * width - x);
        ctx.fillStyle = range.kept ? accent : warning;
        ctx.globalAlpha = on ? 0.24 : 0.11;
        ctx.fillRect(x, 0, w, h);
        ctx.globalAlpha = 1;
        ctx.fillRect(x, 0, w, on ? 4 : 2);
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
      if (shown && shown.end > viewStart && shown.start < viewEnd) {
        const x0 = Math.max(0, ((shown.start - viewStart) / viewDur) * width);
        const x1 = Math.min(width, ((shown.end - viewStart) / viewDur) * width);
        ctx.fillStyle = ink;
        ctx.globalAlpha = 0.16;
        ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
        ctx.globalAlpha = 0.9;
        ctx.fillRect(x0, 0, 1, h);
        ctx.fillRect(Math.max(x0, x1 - 1), 0, 1, h);
        ctx.globalAlpha = 1;
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [isSelected, sortedRanges, wave, viewStart, viewDur, viewEnd, totalDur, layoutTick, shown]);

  const timeFromClientX = (el: HTMLCanvasElement, clientX: number) => {
    const r = el.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - r.left) / (r.width || 1)));
    return Math.max(0, Math.min(totalDur, viewStart + frac * viewDur));
  };

  if (error) return (
    <div className="wave toolbar" role="status">
      <small>Couldn’t load the source waveform.</small>
      <button type="button" onClick={() => { setError(false); setAttempt(n => n + 1); }}>Retry</button>
    </div>
  );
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
                onClick={() => { setCenter(head.source); setZoom(z); }}
              >
                {z}x
              </button>
            ))}
          </div>
          <code ref={counter}>{timecode(head.source)}</code>
        </div>
      </div>
      <div className="wave-track">
      <canvas
        ref={ref}
        aria-label="Scrub source waveform"
        role="slider"
        aria-valuenow={head.source}
        aria-valuemin={0}
        aria-valuemax={totalDur}
        aria-valuetext={timecode(head.source) + " of " + timecode(totalDur)}
        tabIndex={0}
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey) return;
          e.preventDefault();
          const idx = ZOOMS.indexOf(zoom);
          const next =
            e.deltaY < 0
              ? Math.min(ZOOMS.length - 1, idx + 1)
              : Math.max(0, idx - 1);
          setCenter(head.source);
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
                  head.source + (e.key === "ArrowLeft" ? -1 : 1) / (p.sourceFps || 30),
                ),
              ),
            );
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const t = timeFromClientX(e.currentTarget, e.clientX);
          drag.current = { x: e.clientX, t, moved: false };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || e.buttons !== 1) return;
          if (!d.moved && Math.abs(e.clientX - d.x) < DRAG_PX) return;
          d.moved = true;
          const t = timeFromClientX(e.currentTarget, e.clientX);
          setDraft({ start: Math.min(d.t, t), end: Math.max(d.t, t) });
        }}
        onPointerUp={(e) => {
          const d = drag.current;
          drag.current = null;
          if (!d) return;
          if (d.moved && onSpan) {
            const t = timeFromClientX(e.currentTarget, e.clientX);
            setDraft(null);
            onSpan({ start: Math.min(d.t, t), end: Math.max(d.t, t) });
            seek(Math.min(d.t, t));
          } else {
            setDraft(null);
            onSpan?.(null);
            seek(d.t);
          }
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDraft(null);
        }}
      />
      <div ref={marker} className="wave-marker" aria-hidden="true" />
      </div>
      <small>
        {wave
          ? zoom > 1
            ? `Amber marks a cut · Showing ${timecode(viewStart)} – ${timecode(viewEnd)} (${zoom}x)`
            : "Amber marks a cut. Click to jump; drag across the wave to select a span to cut or keep."
          : "Loading audio peaks…"}
      </small>
    </div>
  );
}
