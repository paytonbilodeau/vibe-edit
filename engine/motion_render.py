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
from fractions import Fraction
from pathlib import Path
from typing import Any

from engine.common import (EngineError, audio_encoder_args, emit, ffmpeg, filters, log, probe, progress, run,
                           video_encoder_args, which)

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
    return (f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},setsar=1,"
            f"fps={fps},format=yuv420p")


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
    if "drawtext" in filters():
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
    with tempfile.TemporaryDirectory(prefix="vibe-html-gfx-") as tmpd:
        tmp = Path(tmpd)
        frames_dir = tmp / "frames"
        frames_dir.mkdir()
        driver = tmp / "capture.mjs"
        driver.write_text(
            "import { pathToFileURL } from 'node:url';\n"
            "import { createRequire } from 'node:module';\n"
            "let pw;\n"
            "try { pw = await import('playwright'); } catch {\n"
            "  // Fall back to CommonJS resolution, which honors NODE_PATH (Vibe Edit node tools, global npm root).\n"
            "  const req = createRequire(import.meta.url);\n"
            "  try { pw = req('playwright'); } catch { pw = req('playwright-core'); }\n"
            "}\n"
            "const [htmlFile, outDir, wStr, hStr, fpsStr, nStr, alphaStr] = process.argv.slice(2);\n"
            "const w = Number(wStr), h = Number(hStr), fps = Number(fpsStr), n = Number(nStr), alpha = alphaStr === '1';\n"
            "const opts = { headless: true, args: ['--use-gl=angle', '--enable-webgl', '--allow-file-access-from-files'] };\n"
            "let browser;\n"
            "try { browser = await pw.chromium.launch(opts); } catch (err) {\n"
            "  // No bundled Chromium: use the installed Chrome or Chromium the setup check found.\n"
            "  if (!process.env.VIBE_EDIT_CHROME) throw err;\n"
            "  browser = await pw.chromium.launch({ ...opts, executablePath: process.env.VIBE_EDIT_CHROME });\n"
            "}\n"
            "const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });\n"
            "await page.goto(pathToFileURL(htmlFile).href, { waitUntil: 'networkidle' });\n"
            "for (let i = 0; i < n; i++) {\n"
            "  const t = i / fps;\n"
            "  await page.evaluate(async (sec) => {\n"
            "    const fn = window.vibeSeek || window.seek;\n"
            "    if (typeof fn === 'function') await fn(sec);\n"
            "    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));\n"
            "  }, t);\n"
            "  const file = `${outDir}/frame_${String(i).padStart(6, '0')}.png`;\n"
            "  await page.screenshot({ path: file, omitBackground: alpha });\n"
            "}\n"
            "await browser.close();\n"
        )
        # Let the driver find Playwright in the Vibe Edit node tools folder and the global npm root.
        from engine.setup_tools import node_module_paths, system_chrome
        os.environ["NODE_PATH"] = os.pathsep.join(
            [*node_module_paths(), *[p for p in os.environ.get("NODE_PATH", "").split(os.pathsep) if p]])
        chrome = os.environ.get("VIBE_EDIT_CHROME") or system_chrome()
        if chrome:
            os.environ["VIBE_EDIT_CHROME"] = chrome
        proc = run([node, str(driver), str(html_path.resolve()), str(frames_dir),
                    str(width), str(height), str(fps), str(frames), "1" if alpha else "0"], check=False)
        if proc.returncode != 0:
            raise EngineError(
                "HTML and Three.js renders need Playwright and a Chromium or Chrome browser. "
                "Install them with `vibe-edit setup playwright --confirm`: "
                + (proc.stderr or "")[-400:]
            )
        if alpha and out.suffix.lower() == ".mov":
            ffmpeg(["-framerate", str(fps), "-i", str(frames_dir / "frame_%06d.png"),
                    "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
                    "-vendor", "apl0", str(out)])
        else:
            ffmpeg(["-framerate", str(fps), "-i", str(frames_dir / "frame_%06d.png"),
                    *video_encoder_args(width, height, fps), "-movflags", "+faststart", str(out)])
    return {"outputPath": str(out), "width": width, "height": height, "fps": fps, "frames": frames, "alpha": alpha}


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
        exe = [which("hyperframes")] if which("hyperframes") else ([npx, "--yes", "hyperframes"] if npx else None)
        cmd = exe and [*exe, "render", str(scene["project"]), "-o", str(raw), "--fps", str(fps), "--quiet"]
    elif engine == "remotion" and scene.get("entry") and scene.get("composition"):
        exe = [which("remotion")] if which("remotion") else ([npx, "--yes", "remotion"] if npx else None)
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
        for i, sl in enumerate(slices):
            frames = sl["f1"] - sl["f0"]
            part = tmp / f"slice_{i:04d}.mp4"
            progress(5 + 80 * i / max(1, len(slices)), f"Slice {i + 1}/{len(slices)} ({sl['kind']})")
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
            parts.append(part)
            report.append({"index": i, "kind": sl["kind"], "engine": used, "startSec": round(sl["f0"] / fps, 6),
                           "endSec": round(sl["f1"] / fps, 6), "frames": frames,
                           "sceneId": sl.get("scene", {}).get("id")})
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


def output_words(cut: dict[str, Any]) -> list[dict[str, Any]]:
    """Map source word timings onto the cut's output timeline (kept words only)."""
    out = []
    kept = kept_ranges(cut)
    if not kept:
        return out
    starts = [r["srcStart"] for r in kept]
    disjoint = all(a["srcEnd"] <= b["srcStart"] for a, b in zip(kept, kept[1:]))
    for w in cut.get("words", []):
        mid = (w["start"] + w["end"]) / 2
        if disjoint:
            i = bisect.bisect_right(starts, mid) - 1
            r = kept[i] if i >= 0 and mid < kept[i]["srcEnd"] else None
        else:  # Preserve first-match semantics for imported, overlapping ranges.
            r = next((r for r in kept if r["srcStart"] <= mid < r["srcEnd"]), None)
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


def export_wav_stem(source: Path, out: Path) -> dict[str, Any]:
    out.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg(["-i", str(source), "-vn", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s24le", str(out)])
    return {"outputPath": str(out), "format": "wav_stem", "sampleRate": 48000, "channels": 1}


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
            exe = [which("hyperframes")] if which("hyperframes") else [which("npx"), "--yes", "hyperframes"]
            proc = run([str(c) for c in exe] + ["render", str(sc["project"]), "-o", str(path), "--format", "mov",
                                                 "--prores-profile", "4444", "--fps", str(fps), "--quiet"], check=False)
            done = proc.returncode == 0 and path.exists()
        if not done:
            canvas_card(sc, style, w, h, fps, frames, path, alpha=True)
        plates.append({"id": sc["id"], "path": str(path), "startSec": float(sc["start"]), "frames": frames})
    return {"outputPath": str(out_dir), "format": "prores_alpha_plates", "plates": plates}


def main() -> None:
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
    e.add_argument("--out", required=True)

    hg = sub.add_parser("html-graphic")
    hg.add_argument("html")
    hg.add_argument("--out", required=True)
    hg.add_argument("--width", type=int, default=1920)
    hg.add_argument("--height", type=int, default=1080)
    hg.add_argument("--fps", type=float, default=30.0)
    hg.add_argument("--duration", type=float, default=3.0)
    hg.add_argument("--opaque", action="store_true")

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
            emit(export_wav_stem(Path(args.source), out))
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


if __name__ == "__main__":
    main()
