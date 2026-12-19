"""Visual and audio perception tools for AI-assisted editing and review.

Capabilities
  - contact_sheet: timestamp-labeled JPEG contact sheets (uniform, scene, or motion activity modes)
  - extract_frame: single full-res or percentage-cropped frame with auto Log/HDR preview
  - sound_picture: paired frame strip + 20 ms RMS dBFS audio strip around a join or moment
  - detect_faces: normalized face bounding boxes + eye-line anchor (OpenCV when installed, safe fallback)
  - detect_screen_activity: find active screen-recording change timestamps & bounding regions
  - check_lip_sync: measure A/V container offset & drift in frames

Usage
  python3 -m engine.inspect_media sheet INPUT --out sheet.jpg [--start 0 --end 30 --count 9 --mode uniform]
  python3 -m engine.inspect_media frame INPUT --at 4.2 --out frame.jpg [--crop 10,10,90,90]
  python3 -m engine.inspect_media sound-picture INPUT --at 4.2 --out sp.jpg
  python3 -m engine.inspect_media faces INPUT [--at 2.0]
  python3 -m engine.inspect_media screen-activity INPUT [--start 0 --end 30]
  python3 -m engine.inspect_media lip-sync INPUT
"""

from __future__ import annotations

import argparse
import base64
import math
import re
import tempfile
from pathlib import Path
from typing import Any

from engine import color_grade, motion_render, qa_checks, sounddet
from engine.common import EngineError, emit, ffmpeg, filters, log, probe

_PTS_RE = re.compile(r"pts_time:([-+.\deE]+)")
_BBOX_RE = re.compile(r"lavfi\.bbox\.x1=(\d+)\s+lavfi\.bbox\.x2=(\d+)\s+lavfi\.bbox\.y1=(\d+)\s+lavfi\.bbox\.y2=(\d+)")


def _preview_color_filters(info: dict[str, Any], tmp: Path) -> list[str]:
    hdr = color_grade.detect_hdr(info)
    if hdr and {"zscale", "tonemap"} <= filters():
        return [color_grade.HDR_TO_709]
    curve = color_grade.detect_log_curve(info)
    if curve:
        lut_p = color_grade.compile_look_lut({}, tmp / "preview-log.cube", from_log=curve, size=17)
        return [f"lut3d=file={color_grade.filter_path(lut_p)}:interp=tetrahedral"]
    return []


def _sample_times(start: float, end: float, count: int, events: list[float], focus: float | None = None) -> list[float]:
    safe_end = max(start, end - 0.06)
    dur = max(0.01, safe_end - start)
    count = max(1, min(36, count))
    if not events and focus is None:
        if count == 1:
            return [round(start + dur / 2.0, 3)]
        return [round(start + (dur * i) / (count - 1), 3) for i in range(count)]
    # Reserve the limited slots for actual changes before adding the endpoints.
    pts = {round(ev, 3) for ev in events if start <= ev <= safe_end}
    if len(pts) > count:
        ordered = sorted(pts)
        pts = {ordered[int((i + 0.5) * len(ordered) / count)] for i in range(count)}
    if focus is not None and len(pts) < count:
        pts.add(round(max(start, min(safe_end, focus)), 3))
    for t in (start, safe_end):
        if len(pts) < count:
            pts.add(round(t, 3))
    while len(pts) < count:
        ordered = sorted(pts)
        best_gap, best_mid = 0.0, None
        for a, b in zip(ordered, ordered[1:]):
            if b - a > best_gap:
                best_gap = b - a
                best_mid = (a + b) / 2.0
        if best_mid is None or best_gap < 0.04:
            break
        pts.add(round(best_mid, 3))
    return sorted(pts)[:count]


SHEET_CELL_LONG = 320  # pixels on the long side of each contact sheet cell
SHEET_CELL_SHORT = 96  # the fewest pixels on the short side, so a tall frame has room for its time label


def _video_stream(info: dict[str, Any]) -> dict[str, Any]:
    return next((x for x in (info.get("raw") or {}).get("streams", []) if x.get("codec_type") == "video"), {})


def _pixel_aspect(info: dict[str, Any]) -> float:
    """Width over height of one stored pixel (1.0 for square pixels or when the file does not say)."""
    try:
        n, d = (int(x) for x in str(_video_stream(info).get("sample_aspect_ratio") or "1:1").split(":"))
        return n / d if n > 0 and d > 0 else 1.0
    except ValueError:
        return 1.0


def _display_aspect(info: dict[str, Any]) -> float:
    """Width over height as the video plays: pixel aspect and rotation applied."""
    w, h = int(info.get("width") or 0), int(info.get("height") or 0)
    if not w or not h:
        return 16 / 9
    video = _video_stream(info)
    sar = _pixel_aspect(info)
    rot = next((float(x["rotation"]) for x in video.get("side_data_list") or [] if "rotation" in x), None)
    if rot is None:
        try:
            rot = float((video.get("tags") or {}).get("rotate") or 0)
        except ValueError:
            rot = 0.0
    aspect = w * sar / h
    return 1 / aspect if round(abs(rot)) % 180 == 90 else aspect


def sheet_cell(aspect: float) -> tuple[int, int]:
    """Cell size for a contact sheet in the video's own shape: SHEET_CELL_LONG on its long side.

    A very wide or tall video grows the long side (up to twice) to keep SHEET_CELL_SHORT on the short side,
    so the cell keeps the video's shape instead of adding bars.
    """
    even = lambda v: max(2, int(round(v / 2)) * 2)  # noqa: E731
    ratio = max(aspect, 1.0 / aspect)
    long_side = min(2.0 * SHEET_CELL_LONG, max(float(SHEET_CELL_LONG), SHEET_CELL_SHORT * ratio))
    long_px, short_px = even(long_side), even(long_side / ratio)
    return (long_px, short_px) if aspect >= 1 else (short_px, long_px)


def _fill_description(times: list[float], scene: set[float], start: float, safe_end: float,
                      focus: float | None) -> str:
    """Says which frames fill a scene sheet: the focus time, the range's ends, then middles of the widest gaps."""
    fill = [t for t in times if t not in scene]
    ends = {round(start, 3): "start", round(safe_end, 3): "end"}
    sides = [ends[t] for t in fill if t in ends]
    at = round(max(start, min(safe_end, focus)), 3) if focus is not None else None
    has_focus = at is not None and at in fill and at not in ends
    middles = len(fill) - len(sides) - int(has_focus)
    parts = ["the focus time"] if has_focus else []
    if sides:
        parts.append(f"the {' and '.join(sorted(set(sides), reverse=True))} of the range")
    if middles:
        parts.append(f"{middles} frame{'s' if middles != 1 else ''} in the middle of the widest "
                     f"gap{'s' if middles != 1 else ''}")
    return parts[0] if len(parts) == 1 else f"{', '.join(parts[:-1])} and {parts[-1]}"


def contact_sheet(src: Path, out: Path, *, start: float = 0.0, end: float | None = None,
                  count: int = 9, mode: str = "uniform", focus: float | None = None,
                  columns: int = 3, include_base64: bool = False) -> dict[str, Any]:
    """Build a labeled JPEG contact sheet over [start, end] using uniform, scene, or motion-activity sampling."""
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    dur = float(info["durationSec"])
    t0 = max(0.0, min(start, max(0.0, dur - 0.05)))
    t1 = min(dur, end) if end is not None else dur
    if t1 <= t0:
        t1 = min(dur, t0 + 0.1)

    events: list[float] = []
    if mode == "scene":
        proc = ffmpeg([
            "-ss", f"{t0:.3f}", "-t", f"{t1 - t0:.3f}", "-i", str(src), "-an",
            "-vf", "scale=160:-2,select='gt(scene,0.22)',metadata=print:file=-", "-f", "null", "-",
        ])
        events = [t0 + float(m) for m in _PTS_RE.findall(proc.stdout or "") if t0 + float(m) <= t1 - 0.06]
    elif mode == "activity":
        proc = ffmpeg([
            "-ss", f"{t0:.3f}", "-t", f"{t1 - t0:.3f}", "-i", str(src), "-an",
            "-vf", "scale=192:108,format=gray,tblend=all_mode=difference,bbox=min_val=24,metadata=print:key=lavfi.bbox.w:file=-",
            "-f", "null", "-",
        ])
        events = [t0 + float(m) for m in _PTS_RE.findall(proc.stdout or "")]

    fallback = mode == "scene" and not events
    times = _sample_times(t0, t1, count, events, focus=None if fallback else focus)
    scene_hits = len({round(e, 3) for e in events} & set(times)) if mode == "scene" else 0
    cw, ch = sheet_cell(_display_aspect(info))
    cols = max(1, min(columns, len(times)))
    rows = math.ceil(len(times) / cols)
    has_drawtext = "drawtext" in filters() and bool(motion_render._font())
    font_path = motion_render._font()
    out.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="vibe-sheet-") as tmpd:
        tmp = Path(tmpd)
        color_vf = _preview_color_filters(info, tmp)
        tiles: list[Path] = []
        for idx, ts in enumerate(times):
            tile = tmp / f"tile_{idx:03d}.jpg"
            # Square the pixels first, so a non-square-pixel video fills the cell at its true shape.
            square = ["scale=trunc(iw*sar/2)*2:ih", "setsar=1"] if abs(_pixel_aspect(info) - 1.0) > 1e-3 else []
            vf = [*square, f"scale={cw}:{ch}:force_original_aspect_ratio=decrease", *color_vf,
                  f"pad={cw}:{ch + 24}:(ow-iw)/2:({ch}-ih)/2:color=black"]
            if has_drawtext and font_path:
                label = f"{ts:.2f}s".replace(":", "\\:")
                vf.append(f"drawtext=fontfile='{motion_render._esc(font_path)}':text='{label}':fontcolor=white:fontsize=15:x=8:y={ch + 4}")
            vf.append("format=yuvj420p")
            ffmpeg(["-ss", f"{ts:.3f}", "-i", str(src), "-an", "-vf", ",".join(vf),
                    "-frames:v", "1", "-strict", "unofficial", "-q:v", "3", str(tile)])
            tiles.append(tile)
        if len(tiles) == 1:
            out.write_bytes(tiles[0].read_bytes())
        else:
            ffmpeg([
                "-framerate", "1", "-i", str(tmp / "tile_%03d.jpg"),
                "-vf", f"tile={cols}x{rows}:nb_frames={len(tiles)}:padding=2:color=black,format=yuvj420p",
                "-frames:v", "1", "-strict", "unofficial", "-q:v", "3", str(out),
            ])

    res: dict[str, Any] = {
        "outputPath": str(out),
        "timestamps": times,
        "columns": cols,
        "rows": rows,
        "mode": "uniform" if fallback else mode,
        "labeled": has_drawtext,
        "cell": {"width": cw, "height": ch},
    }
    if mode == "scene":
        res["sceneChanges"] = scene_hits
        res["fillFrames"] = len(times) - scene_hits
    if fallback:
        res["note"] = "No scene changes detected in this range. Frames are spaced evenly."
    elif mode == "scene" and scene_hits < len(times):
        rest = len(times) - scene_hits
        how = _fill_description(times, {round(e, 3) for e in events}, t0, max(t0, t1 - 0.06), focus)
        res["note"] = (f"{scene_hits} of the {len(times)} frames {'is a scene change' if scene_hits == 1 else 'are scene changes'}; "
                       f"the other {rest} {'is' if rest == 1 else 'are'} {how}.")
    if include_base64 and out.exists():
        res["jpegBase64"] = base64.b64encode(out.read_bytes()).decode("ascii")
    return res


def extract_frame(src: Path, at_sec: float, out: Path, *, crop: tuple[float, float, float, float] | None = None,
                  max_width: int = 1280, include_base64: bool = False) -> dict[str, Any]:
    """Extract a single frame (optionally cropped to [left, top, right, bottom] %) with Log/HDR conversion."""
    if src.resolve() == out.resolve() or (out.exists() and src.samefile(out)):
        raise EngineError("Choose a different file for the frame. The output points to the recording.")
    if not math.isfinite(at_sec) or max_width <= 0:
        raise EngineError("Use a finite frame time and a positive width.")
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    dur = float(info["videoDuration"])
    ts = max(0.0, at_sec)
    note = None
    with tempfile.TemporaryDirectory(prefix="vibe-frame-") as tmpd:
        vf = _preview_color_filters(info, Path(tmpd))
        if crop is not None:
            l, t, r, b = crop
            if not (0 <= l < r <= 100 and 0 <= t < b <= 100):
                raise EngineError("crop must be [left, top, right, bottom] in 0..100 with left<right and top<bottom")
            vf.append(f"crop=iw*{(r - l) / 100.0:.4f}:ih*{(b - t) / 100.0:.4f}:iw*{l / 100.0:.4f}:ih*{t / 100.0:.4f}")
        vf.append(f"scale='min({max_width},iw)':-2,format=yuvj420p")
        out.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=out.parent, suffix=out.suffix, delete=False) as temp:
            still = Path(temp.name)
        try:
            output = ["-strict", "unofficial", "-q:v", "2", "-update", "1", str(still)]
            if ts < dur or not dur:
                ffmpeg(["-ss", f"{ts:.6f}", "-i", str(src), "-map", "0:v:0", "-vf", ",".join(vf),
                        "-frames:v", "1", *output])
            if not still.stat().st_size:
                # Keep the last decoded frame and its presentation time, even with trailing audio.
                tail = [*vf, "metadata=mode=add:key=frame:value=1", "metadata=print:key=frame:file=-"]
                for start in dict.fromkeys([max(0.0, dur - 1.0), 0.0]):
                    proc = ffmpeg(["-copyts", "-start_at_zero", "-ss", f"{start:.6f}", "-i", str(src),
                                   "-map", "0:v:0", "-vf", ",".join(tail), "-fps_mode", "passthrough", *output])
                    times = _PTS_RE.findall(proc.stdout)
                    if times and still.stat().st_size:
                        ts = float(times[-1])
                        break
                else:
                    raise EngineError("No frame could be read. Check the video file.")
                if at_sec >= dur:
                    note = f"{at_sec:.2f} s is past the end of this {dur:.2f} s video, so this is its last frame."
            finfo = probe(still)
            if not finfo.get("width") or not finfo.get("height"):
                raise EngineError("The frame could not be verified. Try a different time.")
            ffmpeg(["-v", "error", "-xerror", "-i", str(still), "-frames:v", "1", "-f", "null", "-"])
            still.replace(out)
        finally:
            still.unlink(missing_ok=True)
    res: dict[str, Any] = {
        "outputPath": str(out),
        "timestampSec": round(ts, 3),
        "width": finfo.get("width"),
        "height": finfo.get("height"),
        "crop": list(crop) if crop else None,
    }
    if note:
        res["note"] = note
        res["requestedSec"] = round(at_sec, 3)
    if include_base64 and out.exists():
        res["base64"] = base64.b64encode(out.read_bytes()).decode("ascii")
    return res


def sound_picture(src: Path, at_sec: float, out: Path, *, window_sec: float = 2.0, count: int = 6) -> dict[str, Any]:
    """Paired visual frame strip + RMS dBFS audio level strip around `at_sec`."""
    info = probe(src)
    dur = float(info["durationSec"])
    half = max(0.25, window_sec / 2.0)
    t0 = max(0.0, at_sec - half)
    t1 = min(dur, at_sec + half)
    sheet = contact_sheet(src, out, start=t0, end=t1, count=count, mode="uniform", focus=at_sec, columns=min(3, count))

    strip = ""
    peak_db = sounddet.FLOOR_DB
    if info["hasAudio"]:
        with tempfile.TemporaryDirectory(prefix="vibe-sp-") as tmpd:
            # Keep a guard on both sides and align the excerpt to the original RMS windows.
            win = sounddet.WINDOW_MS / 1000.0
            origin = max(0.0, math.floor((t0 - 0.08) / win) * win)
            wav = Path(tmpd) / "seg.wav"
            ffmpeg(["-ss", f"{origin:.6f}", "-t", f"{max(0.1, t1 - origin + 0.08):.6f}", "-i", str(src),
                    "-vn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(wav)])
            raw, sr = sounddet.read_wav_int16(wav)
            dbs = sounddet.window_db(raw, sr)
            center = at_sec - origin
            step = 0.04
            left, right = [], []
            n_steps = max(2, int(round(min(0.6, half) / step)))
            for k in range(n_steps, 0, -1):
                v = sounddet.level_between(dbs, win, max(0.0, center - k * step), max(0.01, center - (k - 1) * step), "mean")
                left.append(str(int(round(v))))
            for k in range(n_steps):
                v = sounddet.level_between(dbs, win, center + k * step, center + (k + 1) * step, "mean")
                right.append(str(int(round(v))))
            strip = " ".join(left) + " | " + " ".join(right)
            peak_db = round(sounddet.level_between(dbs, win, t0 - origin, t1 - origin, "max"), 1)

    return {
        "atSec": round(at_sec, 3),
        "windowStart": round(t0, 3),
        "windowEnd": round(t1, 3),
        "sheetPath": sheet["outputPath"],
        "timestamps": sheet["timestamps"],
        "audioStripDbfs": strip,
        "windowPeakDbfs": peak_db,
    }


FACE_FIX = "vibe-edit setup opencv --confirm"
_FACE_MODEL: dict[str, Any] = {}


def face_detector() -> tuple[Any, str | None]:
    """The OpenCV face classifier, or None and the reason face detection is unavailable (checked once)."""
    if "clf" in _FACE_MODEL:
        return _FACE_MODEL["clf"], _FACE_MODEL["why"]
    clf, why, version = None, None, ""
    try:
        import cv2  # type: ignore
    except ImportError:
        why = "OpenCV is not installed"
    except Exception as exc:  # a broken install can fail with any error on import
        why = f"OpenCV did not load ({type(exc).__name__}: {exc})"
    else:
        version = getattr(cv2, "__version__", "")
        try:
            if not hasattr(cv2, "CascadeClassifier"):
                raise RuntimeError("this build has no CascadeClassifier")
            model = cv2.CascadeClassifier(str(Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"))
            if model.empty():
                raise RuntimeError("the bundled face model did not load")
            clf = model
        except Exception as exc:
            why = f"OpenCV {version} is installed but face detection is unavailable ({exc})"
    _FACE_MODEL.update(clf=clf, why=why, version=version)
    return clf, why


def face_detector_tag() -> str | None:
    """Names the working face detector, so answers stored by another one (or by none) are not reused."""
    clf, _ = face_detector()
    return None if clf is None else f"opencv-{_FACE_MODEL.get('version') or 'unknown'}-haar-frontalface"


def face_frames(src: Path, times: list[float], info: dict[str, Any], tmp: Path) -> dict[float, Path]:
    """Seek directly to sparse samples, up to eight stills per FFmpeg process."""
    vf = ",".join([*_preview_color_filters(info, tmp), "scale='min(640,iw)':-2,format=yuvj420p"])
    found = {}
    for offset in range(0, len(times), 8):
        batch = times[offset:offset + 8]
        files = [tmp / f"face-{offset+i}.jpg" for i in range(len(batch))]
        args = []
        for ts in batch:
            args += ["-threads", "1", "-ss", f"{ts:.6f}", "-i", str(src)]
        for i, file in enumerate(files):
            args += ["-map", f"{i}:v:0", "-vf", vf, "-frames:v", "1", "-threads", "1",
                     "-strict", "unofficial", "-q:v", "2", "-update", "1", str(file)]
        if not ffmpeg(args, check=False).returncode:
            found.update((ts, file) for ts, file in zip(batch, files) if file.is_file() and file.stat().st_size)
    return found


def detect_faces(src: Path, at_sec: float | None = None) -> dict[str, Any]:
    """Detect face boxes and speaker eye-line anchor in normalized 0..1 coordinates."""
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    ts = at_sec if at_sec is not None else min(1.0, info["durationSec"] * 0.25)
    with tempfile.TemporaryDirectory(prefix="vibe-face-") as tmpd:
        frame_path = Path(tmpd) / "frame.jpg"
        shot = extract_frame(src, ts, frame_path, max_width=640)
        return detect_frame_faces(frame_path, float(shot["timestampSec"]), info, shot.get("note"))


def detect_frame_faces(frame_path: Path, ts: float, info: dict[str, Any], note: str | None = None) -> dict[str, Any]:
    faces: list[dict[str, float]] = []
    method = "fallback"
    error = None
    clf, why = face_detector()
    try:
        if clf is None:
            raise _NoDetector()
        import cv2  # type: ignore
        img = cv2.imread(str(frame_path))
        if img is None:
            why = "The frame could not be read for face detection"
        else:
            ih, iw = img.shape[:2]
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            rects = clf.detectMultiScale(gray, scaleFactor=1.1, minNeighbors=5, minSize=(36, 36))
            method = "opencv_haar"
            for (x, y, w, h) in rects:
                faces.append({
                    "x": round(x / iw, 4),
                    "y": round(y / ih, 4),
                    "w": round(w / iw, 4),
                    "h": round(h / ih, 4),
                    "centerX": round((x + w / 2.0) / iw, 4),
                    "eyeLineY": round((y + h * 0.38) / ih, 4),
                })
            faces.sort(key=lambda f: f["w"] * f["h"], reverse=True)
    except _NoDetector:
        pass
    except Exception as exc:
        # Keep the center fallback, but say why detection did not run.
        method, faces = "fallback", []
        error = f"{type(exc).__name__}: {exc}"
        why = f"Face detection failed on this frame ({error})"
    primary = faces[0] if faces else {"x": 0.35, "y": 0.16, "w": 0.30, "h": 0.38, "centerX": 0.5, "eyeLineY": 0.32}
    res: dict[str, Any] = {
        "timestampSec": round(ts, 3),
        "method": method,
        "facesDetected": len(faces),
        "faces": faces,
        "recommendedAnchor": {"x": primary["centerX"], "eyeLineY": primary["eyeLineY"]},
    }
    window = vertical_window(int(info.get("width") or 0), int(info.get("height") or 0), primary["centerX"])
    if window:
        res["crop916"] = window
    if method == "opencv_haar" and not faces:
        found = "Face detection ran and found no face in this frame. Try another atSec where the speaker faces the camera."
        note = f"{note} {found}" if note else found
    if method == "fallback" and why:
        res["detectorProblem"] = why
        if error:
            res["detectorError"] = error
        fallback = f"{why}, so the anchor is a fixed center. Fix: {FACE_FIX}."
        note = f"{note} {fallback}" if note else fallback
    if note:
        res["note"] = note
    return res


class _NoDetector(Exception):
    """Face detection is unavailable; the reason comes from face_detector()."""


def vertical_window(width: int, height: int, center_x: float) -> dict[str, float] | None:
    """Where a full-height 9:16 crop of a wide frame sits, centered on the face (normalized 0..1)."""
    if not width or not height or width / height <= 9 / 16 + 0.01:
        return None
    w = (height * 9 / 16) / width
    x = min(max(center_x - w / 2, 0.0), 1.0 - w)
    return {"x": round(x, 4), "y": 0.0, "w": round(w, 4), "h": 1.0}


def detect_screen_activity(src: Path, start: float = 0.0, end: float | None = None,
                           threshold: int = 24) -> dict[str, Any]:
    """Detect screen-recording motion events and active regions (useful for screen zooms & wait speedups)."""
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    dur = float(info["durationSec"])
    t0 = max(0.0, start)
    t1 = min(dur, end) if end is not None else dur
    proc = ffmpeg([
        "-ss", f"{t0:.3f}", "-t", f"{max(0.1, t1 - t0):.3f}", "-i", str(src), "-an",
        "-vf", f"fps=2,scale=320:180,format=gray,tblend=all_mode=difference,bbox=min_val={threshold},metadata=print:file=-",
        "-f", "null", "-",
    ])
    stdout = proc.stdout or ""
    active_times: list[float] = []
    boxes: list[tuple[int, int, int, int]] = []
    cur_t = t0
    for line in stdout.splitlines():
        m_pts = _PTS_RE.search(line)
        if m_pts:
            cur_t = round(t0 + float(m_pts.group(1)), 3)
        if "lavfi.bbox.w=" in line:
            try:
                bw = int(line.split("lavfi.bbox.w=")[1].split()[0])
                if bw > 4:
                    active_times.append(cur_t)
            except ValueError:
                pass
    for x1, x2, y1, y2 in _BBOX_RE.findall(stdout):
        boxes.append((int(x1), int(x2), int(y1), int(y2)))

    # Identify static wait spans (>= 2.5 s with no screen changes)
    static_spans = []
    marks = [t0, *sorted(set(active_times)), t1]
    for a, b in zip(marks, marks[1:]):
        if b - a >= 2.5:
            static_spans.append({"start": round(a, 3), "end": round(b, 3), "durationSec": round(b - a, 3)})

    region = None
    if boxes:
        min_x = min(b[0] for b in boxes) / 320.0
        max_x = max(b[1] for b in boxes) / 320.0
        min_y = min(b[2] for b in boxes) / 180.0
        max_y = max(b[3] for b in boxes) / 180.0
        region = {"left": round(min_x, 3), "top": round(min_y, 3), "right": round(max_x, 3), "bottom": round(max_y, 3)}

    return {
        "startSec": round(t0, 3),
        "endSec": round(t1, 3),
        "changeCount": len(active_times),
        "changeTimes": sorted(set(active_times))[:120],
        "staticWaitSpans": static_spans,
        "activeRegion": region,
    }


def check_lip_sync(src: Path) -> dict[str, Any]:
    info = probe(src)
    drift = qa_checks.av_drift_frames(info)
    return {
        "source": str(src),
        "hasVideo": info["hasVideo"],
        "hasAudio": info["hasAudio"],
        "fps": info.get("fps", 0.0),
        "videoStartSec": info.get("videoStart", 0.0),
        "audioStartSec": info.get("audioStart", 0.0),
        "videoDurationSec": info.get("videoDuration", 0.0),
        "audioDurationSec": info.get("audioDuration", 0.0),
        "driftFrames": drift,
        "inSync": drift <= 1.0,
    }


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    sh = sub.add_parser("sheet")
    sh.add_argument("input")
    sh.add_argument("--out", required=True)
    sh.add_argument("--start", type=float, default=0.0)
    sh.add_argument("--end", type=float)
    sh.add_argument("--count", type=int, default=9)
    sh.add_argument("--mode", default="uniform", choices=["uniform", "scene", "activity"])
    sh.add_argument("--focus", type=float)
    sh.add_argument("--columns", type=int, default=3)
    sh.add_argument("--base64", action="store_true")

    fr = sub.add_parser("frame")
    fr.add_argument("input")
    fr.add_argument("--at", type=float, required=True)
    fr.add_argument("--out", required=True)
    fr.add_argument("--crop", help="left,top,right,bottom in percent (0..100)")
    fr.add_argument("--max-width", type=int, default=1280)
    fr.add_argument("--base64", action="store_true")

    sp = sub.add_parser("sound-picture")
    sp.add_argument("input")
    sp.add_argument("--at", type=float, required=True)
    sp.add_argument("--out", required=True)
    sp.add_argument("--window", type=float, default=2.0)
    sp.add_argument("--count", type=int, default=6)

    fc = sub.add_parser("faces")
    fc.add_argument("input")
    fc.add_argument("--at", type=float)

    sa = sub.add_parser("screen-activity")
    sa.add_argument("input")
    sa.add_argument("--start", type=float, default=0.0)
    sa.add_argument("--end", type=float)
    sa.add_argument("--threshold", type=int, default=24)

    ls = sub.add_parser("lip-sync")
    ls.add_argument("input")

    args = ap.parse_args()
    try:
        if args.cmd == "sheet":
            emit(contact_sheet(Path(args.input), Path(args.out), start=args.start, end=args.end,
                               count=args.count, mode=args.mode, focus=args.focus, columns=args.columns,
                               include_base64=args.base64))
        elif args.cmd == "frame":
            crop = tuple(float(x) for x in args.crop.split(",")) if args.crop else None
            emit(extract_frame(Path(args.input), args.at, Path(args.out), crop=crop,
                               max_width=args.max_width, include_base64=args.base64))
        elif args.cmd == "sound-picture":
            emit(sound_picture(Path(args.input), args.at, Path(args.out), window_sec=args.window, count=args.count))
        elif args.cmd == "faces":
            emit(detect_faces(Path(args.input), args.at))
        elif args.cmd == "screen-activity":
            emit(detect_screen_activity(Path(args.input), args.start, args.end, args.threshold))
        else:
            emit(check_lip_sync(Path(args.input)))
    except EngineError as exc:
        log(f"ERROR {exc}")
        raise SystemExit(1)
    except Exception as exc:
        cause = " ".join(str(exc).split()) or type(exc).__name__
        raise SystemExit(f"ERROR Could not inspect the media. Check the inputs and try again. {cause}") from None


if __name__ == "__main__":
    main()
