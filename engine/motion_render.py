"""Hybrid slice renderer and NLE handoff exports.

Render
  scenes.json splits the timeline on the frame grid into talking-head slices (fast hardware
  FFmpeg encode of the base video) and designed graphic slices (HyperFrames CLI, Remotion CLI,
  or the built-in FFmpeg "canvas" card). Every slice is normalized to the same size, rate,
  pixel format and encoder, so they concatenate by stream copy, and the result is laid over
  ONE continuous global audio stem: no per-slice audio, no drift.

  {"width": 1080, "height": 1920, "fps": 30, "base": "locked.mp4", "audio": "master.m4a",
   "style": {StyleTokens...},
   "scenes": [{"id": "b1", "start": 2.0, "end": 4.5, "kind": "graphic", "engine": "canvas",
               "text": "3x faster", "subtext": "same budget"},
              {"id": "b2", "start": 6.0, "end": 8.0, "kind": "graphic", "engine": "hyperframes",
               "project": "beats/b2"}]}
  Time not covered by a graphic scene is a talking-head slice.

Exports
  fcpxml               FCPXML 1.10, one fit conform per clip, cutaways connected as picture only
  otio                 OpenTimelineIO JSON (Timeline.1 / Clip.2)
  srt                  captions on output time, snapped to frame boundaries from frame 0
  prores_alpha_plates  one ProRes 4444 (yuva444p10le) .mov per graphic scene

Usage
  python3 -m engine.motion_render render scenes.json --out final.mp4
  python3 -m engine.motion_render export --format fcpxml --cut cut_result.json --source src.mp4 --out x.fcpxml
"""

from __future__ import annotations

import argparse
import bisect
import json
import math
import os
import sys
import tempfile
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from pathlib import Path
from typing import Any

from engine import qa_checks
from engine.common import (EngineError, audio_encoder_args, emit, ffmpeg, filter_message, filters, log, probe, progress,
                           run, video_encoder_args, which)

FONT_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
]
DEFAULT_STYLE = {"palette": {"bg": "#0E1116", "ink": "#F4F1EA", "muted": "#9AA3AE", "accent": "#7CE0B5"}}


def _font() -> str | None:
    return next((f for f in FONT_CANDIDATES if Path(f).exists()), None)


def _esc(path: str | Path) -> str:
    """Escape a path for use inside an FFmpeg filter argument."""
    return str(path).replace("\\", "/").replace(":", "\\:").replace("'", "\\'")


# --------------------------------------------------------------------------- slices

def plan_slices(scenes: list[dict[str, Any]], total: float, fps: float) -> list[dict[str, Any]]:
    """Frame-grid slices covering [0, total]: graphic scenes plus a_roll fill."""
    total_frames = int(round(total * fps))
    graphics = sorted((s for s in scenes if s.get("kind", "graphic") != "a_roll"), key=lambda s: s["start"])
    slices, cursor = [], 0
    for sc in graphics:
        a = max(cursor, int(round(float(sc["start"]) * fps)))
        b = min(total_frames, int(round(float(sc["end"]) * fps)))
        if b <= a:
            continue
        if a > cursor:
            slices.append({"kind": "a_roll", "f0": cursor, "f1": a})
        slices.append({"kind": "graphic", "f0": a, "f1": b, "scene": sc})
        cursor = b
    if cursor < total_frames:
        slices.append({"kind": "a_roll", "f0": cursor, "f1": total_frames})
    return slices


def _norm_vf(w: int, h: int, fps: float) -> str:
    # fps before scale: FFmpeg 7.1's scale ends the stream at the last frame's start,
    # and a later fps drops that frame.
    return (f"fps={fps},scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},"
            f"setsar=1,format=yuv420p")


def canvas_card(scene: dict[str, Any], style: dict[str, Any], w: int, h: int, fps: float, frames: int,
                out: Path, alpha: bool = False) -> Path:
    """Built-in graphic: palette background, big accent text, optional subtext, gentle fades."""
    pal = {**DEFAULT_STYLE["palette"], **(style.get("palette") or {})}
    dur = frames / fps
    bg = "black@0.0" if alpha else pal["bg"]
    src = f"color=c={bg}:s={w}x{h}:r={fps}:d={dur:.6f}" + (",format=rgba" if alpha else "")
    chain = [src]
    font = _font()
    tmp = out.parent
    has_text = any(str(scene.get(k) or "").strip() for k in ("text", "subtext"))
    avail = filters()
    if has_text and avail and "drawtext" not in avail:
        # Without drawtext the card would be the background colour only: fail instead of shipping a blank.
        raise EngineError(filter_message("drawtext", "Graphic cards with text"))
    if "drawtext" in avail:
        for key, color, size_div, dy in (("text", pal["accent"], 9, -0.04), ("subtext", pal["ink"], 22, 0.07)):
            text = str(scene.get(key) or "").strip()
            if not text:
                continue
            tf = tmp / f"{out.stem}_{key}.txt"
            tf.write_text(text)
            fontpart = f"fontfile='{_esc(font)}':" if font else ""
            size = max(18, int(min(w, h) / size_div * (1.6 if h > w else 1.0)))
            chain.append(f"drawtext={fontpart}textfile='{_esc(tf)}':fontcolor={color}:fontsize={size}:"
                         f"x=(w-text_w)/2:y=(h-text_h)/2+{dy}*h")
    fade = min(0.25, dur / 4)
    if alpha:
        chain.append(f"fade=t=in:d={fade:.3f}:alpha=1,fade=t=out:st={dur - fade:.3f}:d={fade:.3f}:alpha=1")
        ffmpeg(["-f", "lavfi", "-i", ",".join(chain), "-frames:v", str(frames), "-c:v", "prores_ks",
                "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-vendor", "apl0", str(out)])
    else:
        chain.append(f"fade=t=in:d={fade:.3f}:c={pal['bg']},fade=t=out:st={dur - fade:.3f}:d={fade:.3f}:c={pal['bg']}")
        chain.append(_norm_vf(w, h, fps))
        ffmpeg(["-f", "lavfi", "-i", ",".join(chain), "-frames:v", str(frames),
                *video_encoder_args(w, h, fps), str(out)])
    return out


def _find_blender() -> str | None:
    found = which("blender")
    if found:
        return found
    for candidate in (
        "/Applications/Blender.app/Contents/MacOS/Blender",
        r"C:\Program Files\Blender Foundation\Blender 4.3\blender.exe",
        r"C:\Program Files\Blender Foundation\Blender 4.2\blender.exe",
        "/usr/bin/blender",
    ):
        if Path(candidate).exists():
            return candidate
    return None


def _html_capture_env() -> dict[str, str]:
    """Build a clean subprocess environment for Playwright/Chromium without mutating os.environ."""
    from engine.setup_tools import node_module_paths, system_chrome
    env = dict(os.environ)
    existing = [p for p in env.get("NODE_PATH", "").split(os.pathsep) if p]
    env["NODE_PATH"] = os.pathsep.join([*node_module_paths(), *existing])
    chrome = env.get("VIBE_EDIT_CHROME") or system_chrome()
    if chrome:
        env["VIBE_EDIT_CHROME"] = chrome
    return env


def _sample_times(duration_sec: float, fps: float, check_times: list[float] | None = None) -> list[float]:
    """Deduplicated, time-ordered sample timestamps clamped inside [0, max_t]."""
    max_frame = max(0, int(round(duration_sec * fps)) - 1)
    max_t = max_frame / max(fps, 1.0)
    raw = check_times if check_times else [duration_sec * 0.15, duration_sec * 0.50, duration_sec * 0.85]
    seen: set[int] = set()
    out: list[float] = []
    for t in raw:
        clamped = min(max(0.0, float(t)), max_t)
        frame = min(max_frame, max(0, int(round(clamped * fps))))
        if frame not in seen:
            seen.add(frame)
            out.append(round(frame / max(fps, 1.0), 4))
    out.sort()
    return out or [0.0]


_HTML_CAPTURE_DRIVER = r"""
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

let pw;
try { pw = await import('playwright'); } catch {
  // Fall back to CommonJS resolution, which honors NODE_PATH (Vibe Edit node tools, global npm root).
  const req = createRequire(import.meta.url);
  try { pw = req('playwright'); } catch { pw = req('playwright-core'); }
}
const [htmlFile, outDir, wStr, hStr, fpsStr, nStr, alphaStr, mode, timesJson, reportPath] = process.argv.slice(2);
const w = Number(wStr), h = Number(hStr), fps = Number(fpsStr), n = Number(nStr), alpha = alphaStr === '1';
const opts = {
  headless: true,
  args: [
    '--use-gl=angle',
    '--enable-webgl',
    '--allow-file-access-from-files',
    '--disk-cache-size=0',
    '--disable-gpu-shader-disk-cache',
  ],
};
let browser;
try { browser = await pw.chromium.launch(opts); } catch (err) {
  if (!process.env.VIBE_EDIT_CHROME) throw err;
  browser = await pw.chromium.launch({ ...opts, executablePath: process.env.VIBE_EDIT_CHROME });
}
const pageErrors = [];
const consoleErrors = [];
try {
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  let crashed = false;
  page.on('crash', () => {
    crashed = true;
    pageErrors.push('Renderer page crashed');
  });
  page.on('pageerror', (err) => pageErrors.push(String(err?.message || err).slice(0, 300)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300));
  });
  const capturePng = async (file) => {
    if (crashed) throw new Error('Graphic page crashed before screenshot');
    try {
      await page.screenshot({ path: file, omitBackground: alpha, timeout: 30000 });
    } catch (err) {
      if (crashed) throw new Error('Graphic page crashed during screenshot');
      await page.waitForTimeout(120);
      await page.screenshot({ path: file, omitBackground: alpha, timeout: 30000 });
    }
  };
  await page.goto(pathToFileURL(htmlFile).href, { waitUntil: 'networkidle' });
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]);
    }
  });
  const seekAndSettle = async (sec) => {
    await page.evaluate(async (s) => {
      const fn = window.vibeSeek || window.seek;
      if (typeof fn === 'function') await fn(s);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, sec);
  };
  if (mode === 'preview') {
    const times = JSON.parse(timesJson);
    const samples = [];
    for (let idx = 0; idx < times.length; idx++) {
      const t = Number(times[idx]);
      await seekAndSettle(t);
      const metrics = await page.evaluate(({ vw, vh }) => {
        const docEl = document.documentElement;
        const body = document.body;
        const scrollWidth = Math.max(docEl?.scrollWidth || 0, body?.scrollWidth || 0);
        const scrollHeight = Math.max(docEl?.scrollHeight || 0, body?.scrollHeight || 0);
        const clipped = [];
        let visibleArea = 0;
        // Hidden when the element or any parent is invisible (opacity is not inherited, so walk up).
        const hidden = (el) => {
          if (typeof el.checkVisibility === 'function') {
            try {
              if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
            } catch (e) { /* older browser: walk up below */ }
          }
          for (let n = el; n && n !== docEl; n = n.parentElement) {
            const s = getComputedStyle(n);
            if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity || '1') <= 0.01) return true;
          }
          return false;
        };
        // The part that parents with overflow hidden, clip, auto or scroll still show. A positioned
        // element is only clipped by parents at or above its containing block.
        const holds = (s, fixed) => s.transform !== 'none' || s.filter !== 'none' || s.perspective !== 'none' ||
          /paint|layout|strict|content/.test(s.contain || '') || (!fixed && s.position !== 'static');
        const shown = (el, r) => {
          let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
          let mode = getComputedStyle(el).position;
          for (let n = el.parentElement; n && n !== body && n !== docEl; n = n.parentElement) {
            const s = getComputedStyle(n);
            const escapes = (mode === 'absolute' && !holds(s, false)) || (mode === 'fixed' && !holds(s, true));
            if (escapes) continue;
            mode = s.position;
            const cx = s.overflowX !== 'visible', cy = s.overflowY !== 'visible';
            if (!cx && !cy) continue;
            const p = n.getBoundingClientRect();
            if (cx) { left = Math.max(left, p.left); right = Math.min(right, p.right); }
            if (cy) { top = Math.max(top, p.top); bottom = Math.min(bottom, p.bottom); }
          }
          return { left, top, right, bottom, width: right - left, height: bottom - top };
        };
        let outX = false, outY = false;
        const unfilledPlaceholders = [];
        const placeholderRe = /\{\{[^{}\r\n]{1,48}\}\}/g;
        const scanDirectText = (el) => {
          if (!el || el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'NOSCRIPT') return;
          for (const child of el.childNodes) {
            if (child.nodeType !== 3 || !child.nodeValue) continue;
            const matches = child.nodeValue.match(placeholderRe);
            if (!matches) continue;
            for (const m of matches) {
              if (unfilledPlaceholders.length < 8 && !unfilledPlaceholders.includes(m)) unfilledPlaceholders.push(m);
            }
          }
        };
        if (body && !hidden(body)) scanDirectText(body);
        const nodes = document.querySelectorAll('body *');
        for (const el of nodes) {
          if (hidden(el)) continue;
          const r = shown(el, el.getBoundingClientRect());
          if (r.width <= 0.5 || r.height <= 0.5) continue;
          if (r.left < -2 || r.right > vw + 2) outX = true;
          if (r.top < -2 || r.bottom > vh + 2) outY = true;
          const isLeafOrVisual = el.children.length === 0 || el.tagName === 'CANVAS' || el.tagName === 'SVG' || el.tagName === 'IMG' || el.tagName === 'VIDEO';
          scanDirectText(el);
          if (isLeafOrVisual) {
            const ix = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left));
            const iy = Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
            visibleArea += ix * iy;
          }
          if (isLeafOrVisual && (r.left < -2 || r.top < -2 || r.right > vw + 2 || r.bottom > vh + 2)) {
            if (clipped.length < 8) {
              const label = el.id ? `#${el.id}` : (el.tagName.toLowerCase() + (el.textContent?.trim() ? `("${el.textContent.trim().slice(0, 28)}")` : ''));
              clipped.push({
                element: label,
                left: Math.round(r.left), top: Math.round(r.top),
                right: Math.round(r.right), bottom: Math.round(r.bottom),
              });
            }
          }
        }
        const brokenImages = [];
        for (const img of document.querySelectorAll('img')) {
          if (!img.complete || img.naturalWidth === 0) brokenImages.push(img.getAttribute('src') || '(unnamed img)');
        }
        const loadedFonts = [];
        const missingFonts = [];
        if (document.fonts) {
          for (const f of document.fonts) {
            if (f.status === 'loaded') loadedFonts.push(f.family);
            else if (f.status === 'error') missingFonts.push(f.family);
          }
        }
        return {
          rootWidth: docEl?.offsetWidth || vw,
          rootHeight: docEl?.offsetHeight || vh,
          scrollWidth, scrollHeight,
          // Only visible content counts: hidden or masked layers waiting off frame are fine.
          overflowX: scrollWidth > vw + 2 && outX,
          overflowY: scrollHeight > vh + 2 && outY,
          clippedElements: clipped,
          brokenImages: brokenImages.slice(0, 8),
          loadedFonts: [...new Set(loadedFonts)].slice(0, 12),
          missingFonts: [...new Set(missingFonts)].slice(0, 12),
          unfilledPlaceholders,
          hasVisibleContent: visibleArea > 4,
        };
      }, { vw: w, vh: h });
      const file = `${outDir}/check_${String(idx).padStart(3, '0')}.png`;
      await capturePng(file);
      samples.push({ index: idx, timeSec: t, path: file, ...metrics });
    }
    writeFileSync(reportPath, JSON.stringify({
      samples,
      pageErrors: [...new Set(pageErrors)].slice(0, 10),
      consoleErrors: [...new Set(consoleErrors)].slice(0, 10),
    }));
  } else {
    for (let i = 0; i < n; i++) {
      const t = i / fps;
      await seekAndSettle(t);
      const file = `${outDir}/frame_${String(i).padStart(6, '0')}.png`;
      await capturePng(file);
    }
    if (reportPath) {
      writeFileSync(reportPath, JSON.stringify({
        pageErrors: [...new Set(pageErrors)].slice(0, 10),
        consoleErrors: [...new Set(consoleErrors)].slice(0, 10),
      }));
    }
  }
  // Release any off-screen media decoders cleanly before closing.
  await page.evaluate(() => {
    for (const m of document.querySelectorAll('video, audio')) {
      try { m.pause(); m.removeAttribute('src'); m.load(); } catch {}
    }
  }).catch(() => {});
} finally {
  await browser.close();
}
"""


def _composite_preview_strip(samples: list[dict[str, Any]], out_dir: Path, width: int, height: int,
                             over_video: Path | None = None, over_sec: float | None = None) -> tuple[Path | None, list[str]]:
    """Optionally composite sample PNGs over source footage and build one horizontal contact strip JPEG."""
    if not samples:
        return None, []
    tile_w = min(640, max(240, width // 3 if width >= 960 else width))
    tile_h = max(136, int(round(tile_w * height / max(width, 1))))
    tile_w -= tile_w % 2
    tile_h -= tile_h % 2
    tiles: list[Path] = []
    composites: list[str] = []
    use_video = over_video is not None and over_video.is_file()
    base_sec = max(0.0, float(over_sec or 0.0))
    for i, s in enumerate(samples):
        src_png = Path(s["path"])
        tile = out_dir / f"tile_{i:03d}.png"
        if use_video:
            assert over_video is not None
            at = base_sec + float(s["timeSec"])
            comp = out_dir / f"composite_{i:03d}.png"
            fc = (
                f"[0:v]scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},format=rgba[bg];"
                f"[1:v]setpts=PTS-STARTPTS,scale={width}:{height}:force_original_aspect_ratio=decrease,format=rgba[g];"
                f"[bg][g]overlay=x=(W-w)/2:y=(H-h)/2:format=auto[out]"
            )
            ffmpeg(["-ss", f"{at:.3f}", "-i", str(over_video), "-i", str(src_png),
                    "-filter_complex", fc, "-map", "[out]", "-frames:v", "1", str(comp)])
            composites.append(str(comp))
            ffmpeg(["-i", str(comp), "-vf", f"scale={tile_w}:{tile_h}:force_original_aspect_ratio=decrease,pad={tile_w}:{tile_h}:(ow-iw)/2:(oh-ih)/2:color=#14181f",
                    "-frames:v", "1", str(tile)])
        else:
            fc = (
                f"color=c=#14181f:s={tile_w}x{tile_h}:d=0.1,format=rgba[bg];"
                f"[0:v]setpts=PTS-STARTPTS,scale={tile_w}:{tile_h}:force_original_aspect_ratio=decrease,format=rgba[g];"
                f"[bg][g]overlay=x=(W-w)/2:y=(H-h)/2:format=auto[out]"
            )
            ffmpeg(["-i", str(src_png), "-filter_complex", fc, "-map", "[out]", "-frames:v", "1", str(tile)])
        tiles.append(tile)
    sheet = out_dir / "preview-sheet.jpg"
    if len(tiles) == 1:
        ffmpeg(["-i", str(tiles[0]), "-q:v", "3", str(sheet)])
    else:
        inputs: list[str] = []
        for t in tiles:
            inputs += ["-i", str(t)]
        stack = "".join(f"[{i}:v]" for i in range(len(tiles))) + f"hstack=inputs={len(tiles)}[s]"
        ffmpeg([*inputs, "-filter_complex", stack, "-map", "[s]", "-frames:v", "1", "-q:v", "3", str(sheet)])
    return (sheet if sheet.is_file() else None), composites


def preview_html_graphic(html_path: Path, out_dir: Path, *, width: int = 1920, height: int = 1080,
                         fps: float = 30.0, duration_sec: float = 3.0, alpha: bool = True,
                         check_times: list[float] | None = None, over_video: Path | None = None,
                         over_sec: float | None = None) -> dict[str, Any]:
    """Capture sample timestamps of an HTML/Three.js graphic to audit layout before a full render."""
    if not html_path.is_file():
        raise EngineError(f"HTML graphic file not found: {html_path}")
    node = which("node")
    if not node:
        raise EngineError("Node.js is required to drive headless Chromium for HTML/Three.js graphics")
    out_dir.mkdir(parents=True, exist_ok=True)
    times = _sample_times(duration_sec, fps, check_times)
    with tempfile.TemporaryDirectory(prefix="vibe-html-preview-") as tmpd:
        tmp = Path(tmpd)
        driver = tmp / "capture.mjs"
        report_file = tmp / "report.json"
        driver.write_text(_HTML_CAPTURE_DRIVER)
        proc = run([
            node, str(driver), str(html_path.resolve()), str(out_dir),
            str(width), str(height), str(fps), str(max(1, int(round(duration_sec * fps)))),
            "1" if alpha else "0", "preview", json.dumps(times), str(report_file),
        ], check=False, env=_html_capture_env())
        if proc.returncode != 0 or not report_file.is_file():
            raise EngineError(
                "HTML and Three.js layout preview needs Playwright and a Chromium or Chrome browser. "
                "Install them with `vibe-edit setup playwright --confirm`: "
                + (proc.stderr or "")[-400:]
            )
        report = json.loads(report_file.read_text())
    samples: list[dict[str, Any]] = report.get("samples", [])
    page_errors: list[str] = report.get("pageErrors", [])
    console_errors: list[str] = report.get("consoleErrors", [])
    issues: list[str] = []
    for err in page_errors:
        issues.append(f"pageerror: {err}")
    for err in console_errors:
        issues.append(f"console error: {err}")
    for s in samples:
        t = s["timeSec"]
        if s.get("overflowX") or s.get("overflowY"):
            issues.append(f"t={t}s: content overflows viewport ({s.get('scrollWidth')}x{s.get('scrollHeight')} vs {width}x{height})")
        if s.get("clippedElements"):
            names = ", ".join(c["element"] for c in s["clippedElements"][:3])
            issues.append(f"t={t}s: {len(s['clippedElements'])} element(s) clipped outside frame ({names})")
        if s.get("brokenImages"):
            issues.append(f"t={t}s: {len(s['brokenImages'])} broken image(s)")
        if s.get("missingFonts"):
            issues.append(f"t={t}s: missing font(s): {', '.join(s['missingFonts'])}")
        if s.get("unfilledPlaceholders"):
            issues.append(f"t={t}s: unfilled placeholder(s): {', '.join(s['unfilledPlaceholders'][:4])}")
        if not s.get("hasVisibleContent"):
            issues.append(f"t={t}s: frame appears empty (no visible painted elements)")
    sheet, composites = _composite_preview_strip(samples, out_dir, width, height, over_video=over_video, over_sec=over_sec)
    return {
        "previewOnly": True,
        "ok": not issues,
        "issues": issues,
        "width": width,
        "height": height,
        "fps": fps,
        "durationSec": duration_sec,
        "alpha": alpha,
        "checkTimes": times,
        "samples": samples,
        "samplePaths": [s["path"] for s in samples],
        "compositePaths": composites,
        "contactSheetPath": str(sheet) if sheet else None,
        "outputPath": str(sheet) if sheet else (samples[0]["path"] if samples else str(out_dir)),
        "pageErrors": page_errors,
        "consoleErrors": console_errors,
    }


def render_html_graphic(html_path: Path, out: Path, *, width: int = 1920, height: int = 1080,
                        fps: float = 30.0, duration_sec: float = 3.0, alpha: bool = True) -> dict[str, Any]:
    """Deterministically render an HTML/CSS/JS or Three.js page exposing window.vibeSeek(sec) to video."""
    if not html_path.is_file():
        raise EngineError(f"HTML graphic file not found: {html_path}")
    node = which("node")
    if not node:
        raise EngineError("Node.js is required to drive headless Chromium for HTML/Three.js graphics")
    frames = max(1, int(round(duration_sec * fps)))
    out.parent.mkdir(parents=True, exist_ok=True)
    page_errors: list[str] = []
    console_errors: list[str] = []
    try:
        with tempfile.TemporaryDirectory(prefix="vibe-html-gfx-") as tmpd:
            tmp = Path(tmpd)
            frames_dir = tmp / "frames"
            frames_dir.mkdir()
            driver = tmp / "capture.mjs"
            report_file = tmp / "report.json"
            driver.write_text(_HTML_CAPTURE_DRIVER)
            proc = run([
                node, str(driver), str(html_path.resolve()), str(frames_dir),
                str(width), str(height), str(fps), str(frames), "1" if alpha else "0",
                "render", "[]", str(report_file),
            ], check=False, env=_html_capture_env())
            if proc.returncode != 0:
                raise EngineError(
                    "HTML and Three.js renders need Playwright and a Chromium or Chrome browser. "
                    "Install them with `vibe-edit setup playwright --confirm`: "
                    + (proc.stderr or "")[-400:]
                )
            if report_file.is_file():
                diag = json.loads(report_file.read_text())
                page_errors = diag.get("pageErrors", [])
                console_errors = diag.get("consoleErrors", [])
            missing_or_empty = [
                i for i in range(frames)
                if not (frames_dir / f"frame_{i:06d}.png").is_file()
                or (frames_dir / f"frame_{i:06d}.png").stat().st_size == 0
            ]
            if missing_or_empty:
                raise EngineError(
                    f"HTML graphic capture missed {len(missing_or_empty)} of {frames} frame(s) "
                    f"(first missing: frame {missing_or_empty[0]})."
                )
            if alpha and out.suffix.lower() == ".mov":
                ffmpeg(["-framerate", str(fps), "-i", str(frames_dir / "frame_%06d.png"),
                        "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
                        "-vendor", "apl0", str(out)])
            else:
                ffmpeg(["-framerate", str(fps), "-i", str(frames_dir / "frame_%06d.png"),
                        *video_encoder_args(width, height, fps), "-movflags", "+faststart", str(out)])
    except BaseException:
        out.unlink(missing_ok=True)
        raise
    return {"outputPath": str(out), "width": width, "height": height, "fps": fps, "frames": frames, "alpha": alpha,
            "pageErrors": page_errors, "consoleErrors": console_errors}


def render_blender_scene(out: Path, *, blend_file: Path | None = None, script_file: Path | None = None,
                         start_frame: int = 1, end_frame: int = 90, fps: float = 30.0,
                         alpha: bool = False) -> dict[str, Any]:
    """Render a Blender .blend scene or Python 3D script headlessly to MP4 or ProRes 4444 alpha."""
    blender = _find_blender()
    if not blender:
        raise EngineError("Blender is not installed (run Setup -> Motion & 3D -> Blender or `brew install --cask blender`)")
    if not blend_file and not script_file:
        raise EngineError("provide --blend or --script for Blender rendering")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="vibe-blender-") as tmpd:
        frames_dir = Path(tmpd) / "frames"
        frames_dir.mkdir()
        cmd = [blender, "-b"]
        if blend_file:
            cmd.append(str(blend_file))
        if script_file:
            cmd += ["-P", str(script_file)]
        cmd += ["-o", str(frames_dir / "frame_######"), "-F", "PNG", "-s", str(start_frame), "-e", str(end_frame), "-a"]
        progress(20, "Rendering 3D frames in Blender")
        proc = run(cmd, check=False)
        if proc.returncode != 0:
            raise EngineError(f"Blender render failed: {(proc.stderr or proc.stdout or '')[-500:]}")
        pngs = sorted(frames_dir.glob("frame_*.png"))
        if not pngs:
            raise EngineError("Blender produced no PNG frames")
        first_info = probe(pngs[0])
        w, h = int(first_info.get("width") or 1920), int(first_info.get("height") or 1080)
        progress(80, "Encoding Blender frames")
        if alpha and out.suffix.lower() == ".mov":
            ffmpeg(["-framerate", str(fps), "-start_number", str(start_frame),
                    "-i", str(frames_dir / "frame_%06d.png"),
                    "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
                    "-vendor", "apl0", str(out)])
        else:
            ffmpeg(["-framerate", str(fps), "-start_number", str(start_frame),
                    "-i", str(frames_dir / "frame_%06d.png"),
                    *video_encoder_args(w, h, fps), "-movflags", "+faststart", str(out)])
    progress(100, "Blender 3D render ready")
    return {"outputPath": str(out), "frames": len(pngs), "width": w, "height": h, "fps": fps, "alpha": alpha}


def external_render(scene: dict[str, Any], engine: str, tmp: Path, fps: float,
                    width: int = 1920, height: int = 1080) -> Path | None:
    """Render a graphic with HyperFrames, Remotion, HTML/Three.js, or Blender if reachable; None on failure."""
    raw = tmp / f"{scene['id']}_{engine}.mp4"
    npx = which("npx")
    if engine == "hyperframes" and scene.get("project"):
        exe = [which("hyperframes")] if which("hyperframes") else ([npx, "--no-install", "hyperframes"] if npx else None)
        cmd = exe and [*exe, "render", str(scene["project"]), "-o", str(raw), "--fps", str(fps), "--quiet"]
    elif engine == "remotion" and scene.get("entry") and scene.get("composition"):
        exe = [which("remotion")] if which("remotion") else ([npx, "--no-install", "remotion"] if npx else None)
        props = tmp / f"{scene['id']}_props.json"
        props.write_text(json.dumps(scene.get("props") or {}))
        cmd = exe and [*exe, "render", str(scene["entry"]), str(scene["composition"]), str(raw), f"--props={props}"]
    elif engine in ("threejs", "html") and scene.get("html"):
        try:
            dur = max(0.2, float(scene["end"]) - float(scene["start"]))
            render_html_graphic(Path(scene["html"]), raw, width=width, height=height, fps=fps, duration_sec=dur, alpha=False)
            return raw if raw.exists() else None
        except EngineError as exc:
            log(f"{engine} render failed for {scene['id']}: {exc}")
            return None
    elif engine == "blender" and (scene.get("blend") or scene.get("script")):
        try:
            frames = max(1, int(round((float(scene["end"]) - float(scene["start"])) * fps)))
            render_blender_scene(
                raw,
                blend_file=Path(scene["blend"]) if scene.get("blend") else None,
                script_file=Path(scene["script"]) if scene.get("script") else None,
                start_frame=1, end_frame=frames, fps=fps, alpha=False,
            )
            return raw if raw.exists() else None
        except EngineError as exc:
            log(f"blender render failed for {scene['id']}: {exc}")
            return None
    else:
        return None
    if not cmd:
        return None
    proc = run([str(c) for c in cmd], check=False)
    if proc.returncode != 0 or not raw.exists():
        log(f"{engine} render failed for {scene['id']}: {(proc.stderr or '')[-300:]}")
        return None
    return raw


def render(scenes_doc: dict[str, Any], out: Path) -> dict[str, Any]:
    w, h, fps = int(scenes_doc.get("width", 1920)), int(scenes_doc.get("height", 1080)), float(scenes_doc.get("fps", 30))
    base = scenes_doc.get("base")
    audio = scenes_doc.get("audio") or base
    if not audio:
        raise EngineError("scenes.json needs an audio stem or a base video with audio")
    total = float(scenes_doc.get("durationSec") or probe(audio)["durationSec"])
    style = scenes_doc.get("style") or DEFAULT_STYLE
    slices = plan_slices(scenes_doc.get("scenes", []), total, fps)
    report = []
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="vibe-slices-") as tmpd:
        tmp = Path(tmpd)
        parts = []

        def render_slice(i: int) -> tuple[Path, dict[str, Any]]:
            sl = slices[i]
            frames = sl["f1"] - sl["f0"]
            part = tmp / f"slice_{i:04d}.mp4"
            used = sl["kind"]
            if sl["kind"] == "a_roll":
                if base:
                    ffmpeg(["-ss", f"{sl['f0'] / fps:.6f}", "-i", str(base), "-an", "-vf", _norm_vf(w, h, fps),
                            "-frames:v", str(frames), *video_encoder_args(w, h, fps), str(part)])
                else:
                    canvas_card({"id": f"fill{i}"}, style, w, h, fps, frames, part)
                    used = "canvas_fill"
            else:
                sc = sl["scene"]
                engine = sc.get("engine", "canvas")
                raw = external_render(sc, engine, tmp, fps, w, h) if engine in ("hyperframes", "remotion", "threejs", "html", "blender") else None
                if raw:
                    ffmpeg(["-i", str(raw), "-an", "-vf", _norm_vf(w, h, fps) + ",tpad=stop_mode=clone:stop=-1",
                            "-frames:v", str(frames), *video_encoder_args(w, h, fps), str(part)])
                    used = engine
                else:
                    canvas_card(sc, style, w, h, fps, frames, part)
                    used = "canvas" if engine == "canvas" else f"canvas (fallback from {engine})"
            return part, {"index": i, "kind": sl["kind"], "engine": used, "startSec": round(sl["f0"] / fps, 6),
                          "endSec": round(sl["f1"] / fps, 6), "frames": frames, "sceneId": sl.get("scene", {}).get("id")}

        def collect(result: tuple[Path, dict[str, Any]]) -> None:
            part, row = result
            parts.append(part)
            report.append(row)
            progress(5 + 80 * len(parts) / len(slices), f"Slice {len(parts)}/{len(slices)} ({row['kind']})")

        # External renderers can share project state. Hardware sessions compete for the same encoder.
        parallel = (len(slices) > 1 and w * h <= 1920 * 1080 and (os.cpu_count() or 1) >= 4
                    and all(s.get("scene", {}).get("engine", "canvas") == "canvas" for s in slices)
                    and "libx264" in video_encoder_args(w, h, fps))
        if parallel:
            with ThreadPoolExecutor(max_workers=2) as pool:
                # Submit only one pair at a time so cancellation never starts a backlog of encodes.
                for i in range(0, len(slices), 2):
                    for result in pool.map(render_slice, range(i, min(i + 2, len(slices)))):
                        collect(result)
        else:
            for i in range(len(slices)):
                collect(render_slice(i))
        listing = tmp / "concat.txt"
        listing.write_text("".join(f"file '{p.as_posix()}'\n" for p in parts))
        progress(90, "Joining slices over the global audio stem")
        ainfo = probe(audio)
        acodec = ["-c:a", "copy"] if ainfo.get("audioCodec") == "aac" else audio_encoder_args("320k")
        ffmpeg(["-f", "concat", "-safe", "0", "-i", str(listing), "-i", str(audio), "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "copy", *acodec, "-shortest", "-movflags", "+faststart", str(out)])
    oinfo = probe(out)
    progress(100, "Motion render ready")
    return {"outputPath": str(out), "durationSec": oinfo["durationSec"], "width": oinfo.get("width"),
            "height": oinfo.get("height"), "fps": oinfo.get("fps"), "slices": report}


# --------------------------------------------------------------------------- exports

def _fps_fraction(fps: float, rational: str | None = None) -> Fraction:
    if rational and "/" in rational:
        try:
            return Fraction(rational)
        except (ValueError, ZeroDivisionError):
            pass
    for common in (Fraction(24000, 1001), Fraction(30000, 1001), Fraction(60000, 1001)):
        if abs(float(common) - fps) < 0.01:
            return common
    return Fraction(round(fps)).limit_denominator(1001)


def _t(frames: int, rate: Fraction) -> str:
    """FCPXML rational time for a frame count."""
    v = Fraction(frames) / rate
    return f"{v.numerator}/{v.denominator}s" if v.denominator != 1 else f"{v.numerator}s"


def _frames(sec: float, rate: Fraction, how: str = "round") -> int:
    x = sec * float(rate)
    # Range times and ffprobe durations are serialized to six decimal places.
    # Snap only within half a microsecond before rounding a boundary outwards.
    if abs(x - round(x)) <= float(rate) * 0.5e-6 + 1e-8:
        return round(x)
    return math.floor(x) if how == "floor" else math.ceil(x) if how == "ceil" else round(x)


def _clip_frames(item: dict[str, Any], rate: Fraction, available: int) -> tuple[int, int]:
    # Planning already expanded speech to its enclosing frames. Round each
    # stored boundary once, never expand every legacy proxy interval again.
    start = _frames(item["srcStart"], rate)
    end = min(available, _frames(item["srcEnd"], rate))
    if start < 0 or end <= start or item["srcEnd"] * float(rate) > available + 1:
        raise EngineError("Timeline range is outside the source video")
    return start, end


def kept_ranges(cut: dict[str, Any]) -> list[dict[str, Any]]:
    return [r for r in cut["cutRanges"] if r["kept"]]


def export_fcpxml(cut: dict[str, Any], source: Path, out: Path, cutaways: list[dict[str, Any]] | None = None,
                  name: str = "Vibe Edit") -> dict[str, Any]:
    info = probe(source)
    rate = _fps_fraction(info.get("fps") or 30.0, info.get("fpsRational"))
    w, h = info.get("width", 1920), info.get("height", 1080)
    root = ET.Element("fcpxml", version="1.10")
    res = ET.SubElement(root, "resources")
    ET.SubElement(res, "format", id="r1", frameDuration=_t(1, rate), width=str(w), height=str(h),
                  name=f"Vibe {w}x{h} {float(rate):.3f}")
    src_frames = _frames(info.get("videoDuration") or info["durationSec"], rate, "ceil")
    asset = ET.SubElement(res, "asset", id="r2", name=source.stem, start="0s", duration=_t(src_frames, rate),
                          hasVideo="1", hasAudio="1" if info["hasAudio"] else "0", format="r1",
                          audioSources="1", audioChannels=str(info.get("channels", 1) or 1),
                          audioRate=str(info.get("sampleRate", 48000) or 48000))
    ET.SubElement(asset, "media-rep", kind="original-media", src=source.resolve().as_uri())
    cut_ids = []
    for i, ca in enumerate(cutaways or []):
        cpath = Path(ca["path"])
        cinfo = probe(cpath)
        cid = f"r{3 + i}"
        a = ET.SubElement(res, "asset", id=cid, name=cpath.stem, start="0s",
                          duration=_t(_frames(cinfo["durationSec"], rate, "floor"), rate), hasVideo="1",
                          hasAudio="1" if cinfo["hasAudio"] else "0", format="r1")
        ET.SubElement(a, "media-rep", kind="original-media", src=cpath.resolve().as_uri())
        cut_ids.append((cid, ca))
    lib = ET.SubElement(root, "library")
    proj = ET.SubElement(ET.SubElement(lib, "event", name=name), "project", name=name)
    kept = kept_ranges(cut)
    clips, offset = [], 0
    for r in kept:
        f0, f1 = _clip_frames(r, rate, src_frames)
        clips.append((r, f0, f1 - f0, offset))
        offset += f1 - f0
    seq = ET.SubElement(proj, "sequence", format="r1", duration=_t(offset, rate), tcStart="0s", tcFormat="NDF",
                        audioLayout="mono", audioRate="48k")
    spine = ET.SubElement(seq, "spine")
    clip_elems = []
    for r, f0, n, off in clips:
        el = ET.SubElement(spine, "asset-clip", ref="r2", name=r.get("text", "")[:60] or r["id"], offset=_t(off, rate),
                           start=_t(f0, rate), duration=_t(n, rate), format="r1", tcFormat="NDF")
        ET.SubElement(el, "adjust-conform", type="fit")
        clip_elems.append((el, f0, n, off))
    for cid, ca in cut_ids:
        at = _frames(float(ca["start"]), rate)
        n = max(1, _frames(float(ca["end"]) - float(ca["start"]), rate))
        host = next(((el, f0, cn, off) for el, f0, cn, off in clip_elems if off <= at < off + cn), clip_elems[-1])
        el, f0, _cn, off = host
        conn = ET.SubElement(el, "asset-clip", ref=cid, lane="1", offset=_t(f0 + (at - off), rate), start="0s",
                             duration=_t(n, rate), srcEnable="video", name=Path(ca["path"]).stem)
        ET.SubElement(conn, "adjust-conform", type="fit")
    ET.indent(root)
    xml = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n' + ET.tostring(root, encoding="unicode")
    out.write_text(xml)
    return {"outputPath": str(out), "format": "fcpxml", "verification": verify_fcpxml(out)}


def verify_fcpxml(path: Path) -> dict[str, Any]:
    root = ET.parse(path).getroot()
    issues = []
    fmt = root.find("resources/format")
    rate = 1 / Fraction(fmt.get("frameDuration").rstrip("s")) if fmt is not None else Fraction(30)
    seq = root.find(".//sequence")
    spine = seq.find("spine") if seq is not None else None
    if spine is None:
        return {"ok": False, "issues": ["no spine"]}
    assets = {a.get("id"): Fraction(a.get("duration").rstrip("s")) for a in root.findall("resources/asset")}
    expect = Fraction(0)
    for clip in spine.findall("asset-clip"):
        off, dur = Fraction(clip.get("offset").rstrip("s")), Fraction(clip.get("duration").rstrip("s"))
        start = Fraction(clip.get("start", "0s").rstrip("s"))
        if start < 0 or dur <= 0 or start + dur > assets.get(clip.get("ref"), 0):
            issues.append(f"clip outside source media at {float(off):.3f}s")
        if (start * rate).denominator != 1:
            issues.append(f"off-frame source in point at {float(off):.3f}s")
        if off != expect:
            issues.append(f"gap/overlap at {float(off):.3f}s")
        if (dur * rate).denominator != 1:
            issues.append(f"off-frame duration at {float(off):.3f}s")
        if len(clip.findall("adjust-conform")) != 1:
            issues.append(f"clip at {float(off):.3f}s must have exactly one fit conform")
        for conn in clip.findall("asset-clip"):
            if conn.get("srcEnable") != "video":
                issues.append("connected cutaway is not picture-only")
        expect = off + dur
    if Fraction(seq.get("duration").rstrip("s")) != expect:
        issues.append("sequence duration does not match spine")
    return {"ok": not issues, "issues": issues, "clips": len(spine.findall("asset-clip")),
            "durationSec": float(expect)}


def export_otio(cut: dict[str, Any], source: Path, out: Path, name: str = "Vibe Edit") -> dict[str, Any]:
    info = probe(source)
    exact_rate = _fps_fraction(info.get("fps") or 30.0, info.get("fpsRational"))
    rate = float(exact_rate)
    available = _frames(info.get("videoDuration") or info["durationSec"], exact_rate, "ceil")

    def rt(v: float) -> dict[str, Any]:
        return {"OTIO_SCHEMA": "RationalTime.1", "rate": rate, "value": v}

    def clip(r: dict[str, Any]) -> dict[str, Any]:
        f0, f1 = _clip_frames(r, exact_rate, available)
        return {"OTIO_SCHEMA": "Clip.2", "name": r["id"], "enabled": True, "effects": [], "markers": [],
                "metadata": {"vibe_edit": {"reason": r.get("reason"), "text": r.get("text", "")}},
                "source_range": {"OTIO_SCHEMA": "TimeRange.1", "start_time": rt(f0), "duration": rt(f1 - f0)},
                "media_references": {"DEFAULT_MEDIA": {
                    "OTIO_SCHEMA": "ExternalReference.1", "name": source.name, "metadata": {},
                    "target_url": source.resolve().as_uri(),
                    "available_range": {"OTIO_SCHEMA": "TimeRange.1", "start_time": rt(0),
                                        "duration": rt(available)}}},
                "active_media_reference_key": "DEFAULT_MEDIA"}

    kept = kept_ranges(cut)
    tracks = [{"OTIO_SCHEMA": "Track.1", "name": kind, "kind": kind, "enabled": True, "effects": [], "markers": [],
               "metadata": {}, "source_range": None, "children": [clip(r) for r in kept]}
              for kind in (["Video"] if info["hasVideo"] else []) + (["Audio"] if info["hasAudio"] else [])]
    doc = {"OTIO_SCHEMA": "Timeline.1", "name": name, "metadata": {"vibe_edit": {"version": "1.0.0"}},
           "global_start_time": None,
           "tracks": {"OTIO_SCHEMA": "Stack.1", "name": "tracks", "enabled": True, "effects": [], "markers": [],
                      "metadata": {}, "source_range": None, "children": tracks}}
    out.write_text(json.dumps(doc, indent=2))
    return {"outputPath": str(out), "format": "otio", "clips": len(kept)}


def _srt_time(t: float) -> str:
    ms = int(round(t * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"


# A word whose midpoint a cut removed still plays when at least this much of it is kept.
MIN_WORD_OVERLAP_SEC = 0.08


def meets_word_overlap(seconds: float, minimum: float) -> bool:
    """Accept an exact boundary even when subtracting two times rounds down."""
    return seconds >= minimum - 1e-9


def range_for_word(kept: list[dict[str, Any]], w: dict[str, Any], starts: list[float] | None = None,
                   disjoint: bool | None = None) -> dict[str, Any] | None:
    """The kept range a source word plays in: the one holding its midpoint, else the one that keeps
    the most of it if that is at least MIN_WORD_OVERLAP_SEC. One rule for delivery, plan renders,
    the server and the Studio."""
    mid = (w["start"] + w["end"]) / 2
    if disjoint is None:
        disjoint = all(a["srcEnd"] <= b["srcStart"] for a, b in zip(kept, kept[1:]))
    if disjoint:
        starts = starts if starts is not None else [r["srcStart"] for r in kept]
        i = bisect.bisect_right(starts, mid) - 1
        r = kept[i] if i >= 0 and mid < kept[i]["srcEnd"] else None
    else:  # Preserve first-match semantics for imported, overlapping ranges.
        r = next((r for r in kept if r["srcStart"] <= mid < r["srcEnd"]), None)
    if r is not None:
        return r
    best, best_ov = None, MIN_WORD_OVERLAP_SEC
    for x in kept:
        ov = min(w["end"], x["srcEnd"]) - max(w["start"], x["srcStart"])
        if meets_word_overlap(ov, best_ov):
            best, best_ov = x, ov
    return best


def output_words(cut: dict[str, Any]) -> list[dict[str, Any]]:
    """Map source word timings onto the cut's output timeline (kept words only, see range_for_word)."""
    out = []
    kept = kept_ranges(cut)
    if not kept:
        return out
    starts = [r["srcStart"] for r in kept]
    disjoint = all(a["srcEnd"] <= b["srcStart"] for a, b in zip(kept, kept[1:]))
    for w in cut.get("words", []):
        r = range_for_word(kept, w, starts, disjoint)
        if r is None:
            continue
        shift = r["recStart"] - r["srcStart"]
        out.append({"word": w["word"], "start": max(r["recStart"], w["start"] + shift),
                    "end": min(r["recStart"] + r["duration"], w["end"] + shift)})
    return out


def export_srt(cut: dict[str, Any], out: Path, fps: float = 30.0, max_words: int = 6, max_sec: float = 2.5) -> dict[str, Any]:
    words = output_words(cut)
    rate = _fps_fraction(fps)
    cues: list[list[dict[str, Any]]] = []
    for w in words:
        cur = cues[-1] if cues else None
        if (cur is None or len(cur) >= max_words or w["end"] - cur[0]["start"] > max_sec
                or cur[-1]["word"].rstrip()[-1:] in ".?!" or w["start"] - cur[-1]["end"] > 0.6):
            cues.append([w])
        else:
            cur.append(w)
    lines, prev_end = [], 0
    for i, cue in enumerate(cues, 1):
        f0 = max(prev_end, _frames(cue[0]["start"], rate, "floor"))
        f1 = max(f0 + 1, _frames(cue[-1]["end"], rate, "ceil"))
        prev_end = f1
        text = " ".join(w["word"] for w in cue).strip()
        lines.append(f"{i}\n{_srt_time(f0 / float(rate))} --> {_srt_time(f1 / float(rate))}\n{text}\n")
    out.write_text("\n".join(lines))
    return {"outputPath": str(out), "format": "srt", "cues": len(cues)}


def _vtt_time(t: float) -> str:
    ms = int(round(t * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"


def export_vtt(cut: dict[str, Any], out: Path, fps: float = 30.0, max_words: int = 6, max_sec: float = 2.5) -> dict[str, Any]:
    words = output_words(cut)
    rate = _fps_fraction(fps)
    cues: list[list[dict[str, Any]]] = []
    for w in words:
        cur = cues[-1] if cues else None
        if (cur is None or len(cur) >= max_words or w["end"] - cur[0]["start"] > max_sec
                or cur[-1]["word"].rstrip()[-1:] in ".?!" or w["start"] - cur[-1]["end"] > 0.6):
            cues.append([w])
        else:
            cur.append(w)
    lines, prev_end = ["WEBVTT\n"], 0
    for cue in cues:
        f0 = max(prev_end, _frames(cue[0]["start"], rate, "floor"))
        f1 = max(f0 + 1, _frames(cue[-1]["end"], rate, "ceil"))
        prev_end = f1
        text = " ".join(w["word"] for w in cue).strip()
        lines.append(f"{_vtt_time(f0 / float(rate))} --> {_vtt_time(f1 / float(rate))}\n{text}\n")
    out.write_text("\n".join(lines))
    return {"outputPath": str(out), "format": "vtt", "cues": len(cues)}


def _tc(frames: int, fps_int: int) -> str:
    f = frames % fps_int
    tot_s = frames // fps_int
    s = tot_s % 60
    m = (tot_s // 60) % 60
    h = tot_s // 3600
    return f"{h:02d}:{m:02d}:{s:02d}:{f:02d}"


def export_edl(cut: dict[str, Any], source: Path, out: Path, name: str = "Vibe Edit") -> dict[str, Any]:
    """Export CMX 3600 EDL for universal NLE interchange (Resolve, Premiere, Avid, Final Cut)."""
    info = probe(source)
    rate = _fps_fraction(info.get("fps") or 30.0, info.get("fpsRational"))
    fps_int = max(1, int(round(float(rate))))
    available = _frames(info.get("videoDuration") or info["durationSec"], rate, "ceil")
    kept = kept_ranges(cut)
    lines = [f"TITLE: {name}", "FCM: NON-DROP FRAME", ""]
    rec_f = 0
    for idx, r in enumerate(kept, 1):
        f0, f1 = _clip_frames(r, rate, available)
        dur_f = f1 - f0
        lines.append(
            f"{idx:03d}  AX       AA/V  C        "
            f"{_tc(f0, fps_int)} {_tc(f1, fps_int)} {_tc(rec_f, fps_int)} {_tc(rec_f + dur_f, fps_int)}"
        )
        lines.append(f"* FROM CLIP NAME: {source.name}")
        rec_f += dur_f
    out.write_text("\n".join(lines) + "\n")
    return {"outputPath": str(out), "format": "edl", "clips": len(kept)}


def export_wav_stem(source: Path, out: Path, channels: str | None = None) -> dict[str, Any]:
    """Keep the source channel layout unless the caller requests a conversion."""
    override = ["-ac", "2" if channels == "stereo" else "1"] if channels else []
    out.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg(["-i", str(source), "-vn", *override, "-ar", "48000", "-c:a", "pcm_s24le", str(out)])
    return {"outputPath": str(out), "format": "wav_stem", "sampleRate": 48000, "channels": probe(out)["channels"]}


def export_alpha_plates(scenes_doc: dict[str, Any], out_dir: Path) -> dict[str, Any]:
    w, h, fps = int(scenes_doc.get("width", 1920)), int(scenes_doc.get("height", 1080)), float(scenes_doc.get("fps", 30))
    style = scenes_doc.get("style") or DEFAULT_STYLE
    out_dir.mkdir(parents=True, exist_ok=True)
    plates = []
    for sc in scenes_doc.get("scenes", []):
        if sc.get("kind", "graphic") == "a_roll":
            continue
        frames = max(1, int(round((float(sc["end"]) - float(sc["start"])) * fps)))
        path = out_dir / f"{sc['id']}.mov"
        engine = sc.get("engine", "canvas")
        done = False
        if engine == "hyperframes" and sc.get("project") and (which("hyperframes") or which("npx")):
            exe = [which("hyperframes")] if which("hyperframes") else [which("npx"), "--no-install", "hyperframes"]
            proc = run([str(c) for c in exe] + ["render", str(sc["project"]), "-o", str(path), "--format", "mov",
                                                 "--prores-profile", "4444", "--fps", str(fps), "--quiet"], check=False)
            done = proc.returncode == 0 and path.exists()
        if not done:
            canvas_card(sc, style, w, h, fps, frames, path, alpha=True)
        empty = qa_checks.blank_problems(path, expect_audio=False)
        if empty:
            raise EngineError(f"Plate {sc['id']} came out fully transparent, so it would show nothing. "
                              "Check the beat text and run `vibe-edit setup`.")
        plates.append({"id": sc["id"], "path": str(path), "startSec": float(sc["start"]), "frames": frames})
    return {"outputPath": str(out_dir), "format": "prores_alpha_plates", "plates": plates}


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render")
    r.add_argument("scenes")
    r.add_argument("--out", required=True)
    e = sub.add_parser("export")
    e.add_argument("--format", required=True, choices=["fcpxml", "otio", "edl", "srt", "vtt", "wav_stem", "prores_alpha_plates"])
    e.add_argument("--cut", help="cut_result.json (fcpxml, otio, edl, srt, vtt)")
    e.add_argument("--source", help="source video (fcpxml, otio, edl, wav_stem)")
    e.add_argument("--scenes", help="scenes.json (cutaways for fcpxml; plates)")
    e.add_argument("--fps", type=float, default=30.0)
    e.add_argument("--channels", choices=["mono", "stereo"], help="WAV channels (default: keep source layout)")
    e.add_argument("--out", required=True)

    hg = sub.add_parser("html-graphic")
    hg.add_argument("html")
    hg.add_argument("--out", required=True)
    hg.add_argument("--width", type=int, default=1920)
    hg.add_argument("--height", type=int, default=1080)
    hg.add_argument("--fps", type=float, default=30.0)
    hg.add_argument("--duration", type=float, default=3.0)
    hg.add_argument("--opaque", action="store_true")
    hg.add_argument("--preview-only", action="store_true")
    hg.add_argument("--check-times", help="Comma-separated sample timestamps in seconds for --preview-only")
    hg.add_argument("--over-video", help="Optional footage file to composite preview samples over")
    hg.add_argument("--over-sec", type=float, help="Timestamp in --over-video where graphic starts")

    bl = sub.add_parser("blender")
    bl.add_argument("--blend")
    bl.add_argument("--script")
    bl.add_argument("--out", required=True)
    bl.add_argument("--start-frame", type=int, default=1)
    bl.add_argument("--end-frame", type=int, default=90)
    bl.add_argument("--fps", type=float, default=30.0)
    bl.add_argument("--alpha", action="store_true")

    args = ap.parse_args()
    try:
        if args.cmd == "render":
            emit(render(json.loads(Path(args.scenes).read_text()), Path(args.out)))
            return
        if args.cmd == "html-graphic":
            if args.preview_only:
                times = [float(x) for x in args.check_times.split(",") if x.strip()] if args.check_times else None
                emit(preview_html_graphic(
                    Path(args.html), Path(args.out), width=args.width, height=args.height,
                    fps=args.fps, duration_sec=args.duration, alpha=not args.opaque,
                    check_times=times, over_video=Path(args.over_video) if args.over_video else None,
                    over_sec=args.over_sec,
                ))
                return
            emit(render_html_graphic(Path(args.html), Path(args.out), width=args.width, height=args.height,
                                     fps=args.fps, duration_sec=args.duration, alpha=not args.opaque))
            return
        if args.cmd == "blender":
            emit(render_blender_scene(Path(args.out),
                                      blend_file=Path(args.blend) if args.blend else None,
                                      script_file=Path(args.script) if args.script else None,
                                      start_frame=args.start_frame, end_frame=args.end_frame,
                                      fps=args.fps, alpha=args.alpha))
            return
        scenes = json.loads(Path(args.scenes).read_text()) if args.scenes else {}
        cut = json.loads(Path(args.cut).read_text()) if args.cut else None
        out = Path(args.out)
        if args.format == "prores_alpha_plates":
            emit(export_alpha_plates(scenes, out))
        elif args.format == "wav_stem":
            if not args.source:
                raise EngineError("--source is required for wav_stem")
            emit(export_wav_stem(Path(args.source), out, args.channels))
        elif cut is None:
            raise EngineError(f"--cut is required for {args.format}")
        elif args.format == "srt":
            emit(export_srt(cut, out, args.fps))
        elif args.format == "vtt":
            emit(export_vtt(cut, out, args.fps))
        elif not args.source:
            raise EngineError(f"--source is required for {args.format}")
        elif args.format == "fcpxml":
            cutaways = [{"path": s["path"], "start": s["start"], "end": s["end"]}
                        for s in scenes.get("scenes", []) if s.get("path")]
            emit(export_fcpxml(cut, Path(args.source), out, cutaways))
        elif args.format == "edl":
            emit(export_edl(cut, Path(args.source), out))
        else:
            emit(export_otio(cut, Path(args.source), out))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
    except Exception as exc:
        cause = " ".join(str(exc).split()) or type(exc).__name__
        raise SystemExit(f"ERROR Could not process the motion project. Check the inputs and try again. {cause}") from None


if __name__ == "__main__":
    main()
