"""Pro video editing operations: smart punch-ins & reframing, PiP & split-screen compositing,
transitions, speed ramps, J/L split edits, multi-cam angle switching, burned safe-zone captions,
and standalone short-form clip extraction.

Usage
  python3 -m engine.video_ops punch-in INPUT --out OUT.mp4 [--zoom 1.12 --aspect 9:16 --start 2 --end 8]
  python3 -m engine.video_ops pip MAIN OVERLAY --out OUT.mp4 [--layout corner_br --scale 0.28]
  python3 -m engine.video_ops transition A B --out OUT.mp4 [--kind dissolve|dip|slide|push|wipe|whip|blur|zoom]
  python3 -m engine.video_ops speed-ramp INPUT --start 5 --end 15 --speed 5 --out OUT.mp4
  python3 -m engine.video_ops split-edit A B --mode j_cut|l_cut --offset 0.6 --out OUT.mp4
  python3 -m engine.video_ops multicam CAM1 CAM2 [CAM3...] --out OUT.mp4
  python3 -m engine.video_ops captions INPUT --srt subs.srt --out OUT.mp4 [--style clean|bold_pop|minimal]
  python3 -m engine.video_ops clips INPUT --out-dir DIR [--count 3 --aspect 9:16 --cut cut.json]
"""

from __future__ import annotations

import argparse
import json
import math
import re
import tempfile
from pathlib import Path
from typing import Any

from engine import audio_tools, inspect_media, motion_render, sounddet
from engine.common import (EngineError, audio_encoder_args, emit, ffmpeg, filter_message, filters, log, probe,
                           progress, video_encoder_args)

ASPECT_DIMS: dict[str, tuple[int, int]] = {
    "16:9": (1920, 1080),
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "4:5": (1080, 1350),
}


def _target_dims(info: dict[str, Any], aspect: str | None) -> tuple[int, int]:
    sw, sh = int(info.get("width") or 1920), int(info.get("height") or 1080)
    if not aspect:
        return sw, sh
    if aspect in ASPECT_DIMS:
        tw, th = ASPECT_DIMS[aspect]
        # Avoid pointless upscaling on small test/proxy clips
        if max(sw, sh) < 720:
            scale = max(sw, sh) / float(max(tw, th))
            return max(2, int(round(tw * scale)) // 2 * 2), max(2, int(round(th * scale)) // 2 * 2)
        return tw, th
    m = re.fullmatch(r"(\d+)[x:](\d+)", aspect)
    if m:
        return int(m.group(1)) // 2 * 2, int(m.group(2)) // 2 * 2
    raise EngineError(f"unknown aspect ratio {aspect!r}; use 16:9, 9:16, 1:1, 4:5 or WxH")


# Punch-in strength: a small push on a close frame, a clear one on a wide frame.
PUNCH_TIGHT_ZOOM = 1.05        # 1.04x to 1.06x when the face already fills the frame
PUNCH_WIDE_ZOOM = 1.12         # about 1.10x to 1.14x on a wider frame
TIGHT_FACE_SHARE = 0.30        # a face this tall (share of frame height) or more is a close frame
PUNCH_MIN_HOLD_SEC = 1.0       # a punch-in holds at least this long
PUNCH_SNAP_TO_CUT_SEC = 0.6    # a start or end this close to a cut moves onto the cut


def punch_zoom_for(face_height: float | None) -> tuple[float, str]:
    """Default punch-in zoom for a frame: (zoom, "tight" or "wide")."""
    if face_height is not None and face_height >= TIGHT_FACE_SHARE:
        return PUNCH_TIGHT_ZOOM, "tight"
    return PUNCH_WIDE_ZOOM, "wide"


def snap_punch_window(start: float, end: float, joins: list[float], words: list[dict[str, Any]],
                      duration: float, min_hold: float = PUNCH_MIN_HOLD_SEC) -> tuple[float, float, list[str]]:
    """Place a punch-in on cuts or phrase edges so it never pushes in or eases out mid-phrase.

    Times are seconds of the video being reframed. A start or end near a cut moves onto the cut.
    Otherwise the start moves back to the start of its phrase and the end on to the end of its phrase
    (a phrase ends at a full stop, a comma or a pause of 0.15 s or more). Returns (start, end, notes).
    """
    notes: list[str] = []
    joins = sorted(j for j in joins if 0.0 < j < duration)
    ws = sorted((w for w in words if w.get("end", 0) > w.get("start", 0)), key=lambda w: w["start"])

    def phrase_end(i: int) -> bool:
        w = ws[i]
        return i + 1 >= len(ws) or ws[i + 1]["start"] - w["end"] >= 0.15 or w["word"].rstrip()[-1:] in ".?!,;:"

    def near_join(t: float) -> float | None:
        best = min(joins, key=lambda j: abs(j - t), default=None)
        return best if best is not None and abs(best - t) <= PUNCH_SNAP_TO_CUT_SEC else None

    j = near_join(start)
    if j is not None:
        start = j
        notes.append("starts on a cut")
    elif ws:
        inside = [i for i, w in enumerate(ws) if w["start"] <= start < w["end"] + 0.15]
        if inside:
            i = inside[0]
            while i > 0 and not phrase_end(i - 1) and start - ws[i - 1]["start"] <= 1.5:
                i -= 1
            start = max(0.0, ws[i]["start"] - 0.02)
            notes.append("starts with a phrase")
    j = near_join(end)
    if j is not None and j - start >= min_hold:
        end = j
        notes.append("ends on a cut")
    elif ws:
        inside = [i for i, w in enumerate(ws) if w["end"] >= end - 0.05 and w["start"] - 0.15 < end]
        if inside:
            i = inside[0]
            while not phrase_end(i) and i + 1 < len(ws) and ws[i + 1]["end"] - end <= 2.5:
                i += 1
            end = min(duration, ws[i]["end"] + 0.05)
            notes.append("ends with a phrase")
    if end - start < min_hold:
        later = [x for x in joins if x - start >= min_hold] + \
            [ws[i]["end"] + 0.05 for i in range(len(ws)) if phrase_end(i) and ws[i]["end"] + 0.05 - start >= min_hold]
        end = min(later) if later else min(duration, start + min_hold)
        notes.append(f"held for at least {min_hold:.1f} s")
    return round(start, 3), round(min(end, duration), 3), notes


def reframe_punch_in(src: Path, out: Path, *, aspect: str | None = None, zoom: float | None = None,
                     start_sec: float | None = None, end_sec: float | None = None,
                     anchor_x: float | None = None, anchor_y: float | None = None,
                     auto_face: bool = True, snap: dict[str, Any] | None = None) -> dict[str, Any]:
    """Reframe aspect ratio and/or apply a presenter punch-in zoom anchored to the speaker's eye midpoint.

    Without `zoom`, the strength follows the frame: 1.05x when the face already fills it, 1.12x on a
    wider one. `snap` ({"joins": [...], "words": [...]}, in this video's seconds) moves a timed
    punch-in onto cuts or phrase edges.
    """
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    tw, th = _target_dims(info, aspect)
    fps = float(info.get("fps") or 30.0)
    dur = float(info["durationSec"])

    ax, ay = anchor_x, anchor_y
    face_method = "manual"
    face_h: float | None = None
    if ((ax is None or ay is None) or zoom is None) and auto_face:
        fdet = inspect_media.detect_faces(src, start_sec if start_sec is not None else min(1.0, dur * 0.25))
        if ax is None or ay is None:
            ax = ax if ax is not None else fdet["recommendedAnchor"]["x"]
            ay = ay if ay is not None else fdet["recommendedAnchor"]["eyeLineY"]
            face_method = fdet["method"]
        if fdet.get("facesDetected"):
            face_h = float(fdet["faces"][0]["h"])
    frame = "manual"
    if zoom is None:
        zoom, frame = punch_zoom_for(face_h)
    z = max(1.0, min(2.5, zoom))
    snap_notes: list[str] = []
    if snap and z > 1.001 and (start_sec is not None or end_sec is not None):
        start_sec, end_sec, snap_notes = snap_punch_window(
            0.0 if start_sec is None else start_sec, dur if end_sec is None else end_sec,
            [float(x) for x in snap.get("joins", [])], snap.get("words", []), dur)
    ax = 0.5 if ax is None else max(0.05, min(0.95, ax))
    ay = 0.33 if ay is None else max(0.05, min(0.95, ay))

    # Base crop to target aspect ratio centered on anchor (keeping eye line near upper third)
    base_vf = (
        f"scale={tw}:{th}:force_original_aspect_ratio=increase,"
        f"crop={tw}:{th}:'(iw-{tw})*{ax:.4f}':'(ih-{th})*{max(0.0, min(1.0, ay - 0.12)):.4f}',setsar=1"
    )
    if z > 1.001:
        s0 = 0.0 if start_sec is None else max(0.0, start_sec)
        s1 = dur if end_sec is None else min(dur, end_sec)
        if s0 >= dur - 0.01:
            raise EngineError(f"the punch-in starts at {s0:.2f} s, after the end of this {dur:.2f} s video")
        zw = max(2, int(round(tw / z)) // 2 * 2)
        zh = max(2, int(round(th / z)) // 2 * 2)
        # Pivot on the eye point: where the eyes sit in the reframed picture stays put while scaling.
        sw, sh = int(info["width"]), int(info["height"])
        k = max(tw / sw, th / sh)
        x0 = (sw * k - tw) * ax
        y0 = (sh * k - th) * max(0.0, min(1.0, ay - 0.12))
        ex = min(max((ax * sw * k - x0) / tw, 0.0), 1.0)
        ey = min(max((ay * sh * k - y0) / th, 0.0), 1.0)
        cx = int(round((tw - zw) * ex))
        cy = int(round((th - zh) * ey))
        if s0 <= 0.01 and s1 >= dur - 0.05:
            vf = f"{base_vf},crop={zw}:{zh}:{cx}:{cy},scale={tw}:{th}:flags=lanczos,format=yuv420p"
            graph_args = ["-vf", vf]
        else:
            # Punch in only during [s0, s1], staying clean wide outside
            graph = (
                f"[0:v:0]{base_vf},split=2[wide][zsrc];"
                f"[zsrc]crop={zw}:{zh}:{cx}:{cy},scale={tw}:{th}:flags=lanczos[zoomed];"
                f"[wide][zoomed]overlay=0:0:enable='between(t,{s0:.3f},{s1:.3f})',format=yuv420p[vout]"
            )
            graph_args = ["-filter_complex", graph, "-map", "[vout]"]
    else:
        graph_args = ["-vf", f"{base_vf},format=yuv420p"]

    out.parent.mkdir(parents=True, exist_ok=True)
    args = ["-i", str(src), *graph_args]
    if "-map" not in graph_args:
        args += ["-map", "0:v:0"]
    if info["hasAudio"]:
        args += ["-map", "0:a:0", "-c:a", "copy"]
    args += [*video_encoder_args(tw, th, fps, src=src, info=info), "-r", info.get("fpsRational", "30/1"),
             "-movflags", "+faststart", str(out)]
    progress(45, "Reframing & applying punch-in")
    ffmpeg(args)
    progress(100, "Reframe ready")
    return {
        "outputPath": str(out), "width": tw, "height": th, "zoom": z, "frame": frame,
        "anchor": {"x": round(ax, 3), "y": round(ay, 3), "method": face_method},
        "window": {"startSec": start_sec, "endSec": end_sec, "placed": snap_notes},
    }


def compose_pip(main_src: Path, overlay_src: Path, out: Path, *, layout: str = "corner_br",
                scale_pct: float = 0.28, margin_pct: float = 0.04, start_sec: float = 0.0,
                end_sec: float | None = None, mix_audio: str = "main") -> dict[str, Any]:
    """Composite Picture-in-Picture or split-screen layout (speaker inset over screen demo or B-roll)."""
    m_info = probe(main_src)
    o_info = probe(overlay_src)
    if not (m_info["hasVideo"] and o_info["hasVideo"]):
        raise EngineError("both main and overlay sources need video streams")
    W, H = int(m_info["width"]), int(m_info["height"])
    fps = float(m_info.get("fps") or 30.0)
    dur = float(m_info["durationSec"])
    e_sec = dur if end_sec is None else min(dur, end_sec)
    enable = f":enable='between(t,{start_sec:.3f},{e_sec:.3f})'" if (start_sec > 0.01 or e_sec < dur - 0.05) else ""

    if layout == "split_lr":
        hw = W // 2 // 2 * 2
        graph = (
            f"[0:v:0]scale={hw}:{H}:force_original_aspect_ratio=increase,crop={hw}:{H},setsar=1[left];"
            f"[1:v:0]scale={W - hw}:{H}:force_original_aspect_ratio=increase,crop={W - hw}:{H},setsar=1[right];"
            f"[left][right]hstack=inputs=2,format=yuv420p[vout]"
        )
    elif layout == "split_tb":
        hh = H // 2 // 2 * 2
        graph = (
            f"[0:v:0]scale={W}:{hh}:force_original_aspect_ratio=increase,crop={W}:{hh},setsar=1[top];"
            f"[1:v:0]scale={W}:{H - hh}:force_original_aspect_ratio=increase,crop={W}:{H - hh},setsar=1[bot];"
            f"[top][bot]vstack=inputs=2,format=yuv420p[vout]"
        )
    else:
        ow = max(64, int(round(W * max(0.12, min(0.55, scale_pct)))) // 2 * 2)
        oh = max(64, int(round(ow * (o_info["height"] / max(1, o_info["width"])))) // 2 * 2)
        mx = int(round(W * margin_pct))
        my = int(round(H * margin_pct))
        pos = {
            "corner_br": (f"{W - ow - mx}", f"{H - oh - my}"),
            "corner_bl": (f"{mx}", f"{H - oh - my}"),
            "corner_tr": (f"{W - ow - mx}", f"{my}"),
            "corner_tl": (f"{mx}", f"{my}"),
        }.get(layout)
        if not pos:
            raise EngineError(f"unknown layout {layout!r}")
        ox, oy = pos
        graph = (
            f"[0:v:0]scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,setsar=1[base];"
            f"[1:v:0]scale={ow}:{oh}:force_original_aspect_ratio=increase,crop={ow}:{oh},setsar=1[pip];"
            f"[base][pip]overlay={ox}:{oy}:shortest=0{enable},format=yuv420p[vout]"
        )

    args = ["-i", str(main_src), "-i", str(overlay_src)]
    if mix_audio == "both" and m_info["hasAudio"] and o_info["hasAudio"]:
        lay = _layout(m_info, o_info)
        graph += (f";[0:a:0]aresample=48000,aformat=channel_layouts={lay}[ma];"
                  f"[1:a:0]aresample=48000,aformat=channel_layouts={lay}[oa];"
                  "[ma][oa]amix=inputs=2:duration=first:normalize=0[aout]")
        audio_map = ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", "48000"]
    elif mix_audio == "overlay" and o_info["hasAudio"]:
        audio_map = ["-map", "1:a:0", "-c:a", "copy"]
    elif m_info["hasAudio"]:
        audio_map = ["-map", "0:a:0", "-c:a", "copy"]
    else:
        audio_map = []

    out.parent.mkdir(parents=True, exist_ok=True)
    progress(40, f"Compositing {layout}")
    ffmpeg([*args, "-filter_complex", graph, "-map", "[vout]", *audio_map,
            *video_encoder_args(W, H, fps), "-t", f"{dur:.3f}", "-movflags", "+faststart", str(out)])
    progress(100, "Composite ready")
    return {"outputPath": str(out), "layout": layout, "width": W, "height": H}


def _conform(fps: float, geometry: str) -> str:
    """Frame rate, then geometry.

    FFmpeg 7.1's scale ends the stream where the last frame starts, so an fps
    filter after scale drops that frame. Callers that use setpts put this after
    it: setpts clears the rate on that build, and xfade refuses the stream.
    """
    return f"fps={fps},{geometry}"


_XFADE_MAP = {
    ("dissolve", "left"): "fade", ("dissolve", "right"): "fade", ("dissolve", "up"): "fade", ("dissolve", "down"): "fade",
    ("dip", "left"): "fadeblack", ("dip", "right"): "fadeblack", ("dip", "up"): "fadeblack", ("dip", "down"): "fadeblack",
    ("slide", "left"): "slideleft", ("slide", "right"): "slideright", ("slide", "up"): "slideup", ("slide", "down"): "slidedown",
    ("push", "left"): "smoothleft", ("push", "right"): "smoothright", ("push", "up"): "smoothup", ("push", "down"): "smoothdown",
    ("wipe", "left"): "wipeleft", ("wipe", "right"): "wiperight", ("wipe", "up"): "wipeup", ("wipe", "down"): "wipedown",
    ("whip", "left"): "horzopen", ("whip", "right"): "horzclose", ("whip", "up"): "vertopen", ("whip", "down"): "vertclose",
    ("blur", "left"): "hblur", ("blur", "right"): "hblur", ("blur", "up"): "hblur", ("blur", "down"): "hblur",
    ("zoom", "left"): "zoomin", ("zoom", "right"): "zoomin", ("zoom", "up"): "zoomin", ("zoom", "down"): "zoomin",
}


def _layout(*infos: dict[str, Any]) -> str:
    """Keep dialogue mono when every input is mono; otherwise mix in stereo."""
    return "mono" if all(int(i.get("channels") or 0) == 1 for i in infos) else "stereo"


def apply_transition(clip_a: Path, clip_b: Path, out: Path, *, kind: str = "dissolve",
                     duration_sec: float = 0.45, direction: str = "left") -> dict[str, Any]:
    """Join two clips with a smooth video transition and matched audio crossfade."""
    ia, ib = probe(clip_a), probe(clip_b)
    if not (ia["hasVideo"] and ib["hasVideo"]):
        raise EngineError("both clips must have video")
    W, H = int(ia["width"]), int(ia["height"])
    fps = float(ia.get("fps") or 30.0)
    da, db = float(ia["durationSec"]), float(ib["durationSec"])
    tdur = max(0.1, min(duration_sec, da * 0.45, db * 0.45))
    offset = max(0.05, da - tdur)
    xfade_type = _XFADE_MAP.get((kind, direction), "fade")
    if "xfade" not in filters():
        raise EngineError("this FFmpeg build lacks the xfade filter")

    fitted = _conform(fps, f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},format=yuv420p,settb=AVTB")
    v_graph = (
        f"[0:v:0]{fitted}[va];"
        f"[1:v:0]{fitted}[vb];"
        f"[va][vb]xfade=transition={xfade_type}:duration={tdur:.3f}:offset={offset:.3f},format=yuv420p[vout]"
    )
    has_a = ia["hasAudio"] and ib["hasAudio"]
    lay = _layout(ia, ib)
    if has_a:
        graph = (
            f"{v_graph};"
            f"[0:a:0]aresample=48000,aformat=channel_layouts={lay}[aa];"
            f"[1:a:0]aresample=48000,aformat=channel_layouts={lay}[ab];"
            f"[aa][ab]acrossfade=d={tdur:.3f}:c1=tri:c2=tri[aout]"
        )
    else:
        graph = v_graph

    out.parent.mkdir(parents=True, exist_ok=True)
    args = ["-i", str(clip_a), "-i", str(clip_b), "-filter_complex", graph, "-map", "[vout]"]
    if has_a:
        args += ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", "48000"]
    args += [*video_encoder_args(W, H, fps), "-movflags", "+faststart", str(out)]
    progress(45, f"Applying {kind} transition")
    ffmpeg(args)
    progress(100, "Transition ready")
    return {"outputPath": str(out), "kind": kind, "direction": direction, "durationSec": round(tdur, 3),
            "outputDurationSec": probe(out)["durationSec"]}


def _atempo_chain(speed: float) -> str:
    """FFmpeg atempo accepts 0.5..2.0 per stage; chain cleanly for any speed factor."""
    stages = []
    rem = speed
    while rem > 2.0:
        stages.append("atempo=2.0")
        rem /= 2.0
    while rem < 0.5:
        stages.append("atempo=0.5")
        rem /= 0.5
    stages.append(f"atempo={rem:.4f}")
    return ",".join(stages)


def speed_ramp(src: Path, out: Path, *, start_sec: float, end_sec: float, speed: float = 4.0,
               mute_fast: bool = True) -> dict[str, Any]:
    """Speed up a slow wait/install interval [start_sec, end_sec] while keeping surrounding speech at 1.0x."""
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    dur = float(info["durationSec"])
    s0 = max(0.0, min(start_sec, dur - 0.1))
    s1 = max(s0 + 0.1, min(end_sec, dur))
    sp = max(0.25, min(20.0, speed))
    has_a = info["hasAudio"]
    fps = float(info.get("fps") or 30.0)
    W, H = int(info["width"]), int(info["height"])

    segments: list[tuple[float, float, float]] = []
    if s0 > 0.04:
        segments.append((0.0, s0, 1.0))
    segments.append((s0, s1, sp))
    if dur - s1 > 0.04:
        segments.append((s1, dur, 1.0))

    n = len(segments)
    parts = [f"[0:v:0]split={n}" + "".join(f"[vs{i}]" for i in range(n)) if n > 1 else "[0:v:0]null[vs0]"]
    if has_a:
        parts.append(f"[0:a:0]asplit={n}" + "".join(f"[as{i}]" for i in range(n)) if n > 1 else "[0:a:0]anull[as0]")
    concat_in = ""
    for i, (a, b, spd) in enumerate(segments):
        pts_expr = f"(PTS-STARTPTS)/{spd:.6f}" if abs(spd - 1.0) > 1e-4 else "PTS-STARTPTS"
        parts.append(f"[vs{i}]trim=start={a:.4f}:end={b:.4f},setpts={pts_expr},fps={fps}[v{i}]")
        concat_in += f"[v{i}]"
        if has_a:
            af = f"atrim=start={a:.4f}:end={b:.4f},asetpts=PTS-STARTPTS"
            if abs(spd - 1.0) > 1e-4:
                af += "," + _atempo_chain(spd)
                if mute_fast:
                    af += ",volume=0"
            parts.append(f"[as{i}]{af}[a{i}]")
            concat_in += f"[a{i}]"
    parts.append(f"{concat_in}concat=n={n}:v=1:a={int(has_a)}[vout]" + ("[aout]" if has_a else ""))

    out.parent.mkdir(parents=True, exist_ok=True)
    args = ["-i", str(src), "-filter_complex", ";\n".join(parts), "-map", "[vout]"]
    if has_a:
        args += ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", "48000"]
    args += [*video_encoder_args(W, H, fps), "-movflags", "+faststart", str(out)]
    progress(45, f"Speeding {s0:.1f}s-{s1:.1f}s at {sp:g}x")
    ffmpeg(args)
    progress(100, "Speed ramp ready")
    return {"outputPath": str(out), "startSec": round(s0, 3), "endSec": round(s1, 3),
            "speed": sp, "outputDurationSec": probe(out)["durationSec"]}


def split_edit(clip_a: Path, clip_b: Path, out: Path, *, mode: str = "j_cut",
               offset_sec: float = 0.6) -> dict[str, Any]:
    """Create a J-cut (incoming audio leads visual cut) or L-cut (outgoing audio carries over incoming picture)."""
    ia, ib = probe(clip_a), probe(clip_b)
    if not (ia["hasVideo"] and ib["hasVideo"] and ia["hasAudio"] and ib["hasAudio"]):
        raise EngineError("split edits require both video and audio on both clips")
    W, H = int(ia["width"]), int(ia["height"])
    fps = float(ia.get("fps") or 30.0)
    da, db = float(ia["durationSec"]), float(ib["durationSec"])
    off = max(0.08, min(offset_sec, da * 0.4, db * 0.4))
    delay_ms = int(round((da - off) * 1000.0))
    lay = _layout(ia, ib)
    # Rounding during a portrait crop can leave different pixel shapes on the two inputs.
    fitted = _conform(fps, f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1,format=yuv420p")

    if mode == "j_cut":
        # Visual cuts at da; B's audio starts `off` seconds BEFORE visual cut (A's audio fades out at da - off)
        graph = (
            f"[0:v:0]{fitted}[va];"
            f"[1:v:0]{fitted}[vb];"
            f"[va][vb]concat=n=2:v=1:a=0[vout];"
            f"[0:a:0]atrim=0:{da - off:.4f},asetpts=PTS-STARTPTS,afade=t=out:st={max(0.0, da - off - 0.08):.4f}:d=0.08,aresample=48000,aformat=channel_layouts={lay}[aa];"
            f"[1:a:0]aresample=48000,aformat=channel_layouts={lay},afade=t=in:d=0.08,adelay={delay_ms}|{delay_ms}[ab];"
            f"[aa][ab]amix=inputs=2:duration=longest:normalize=0[aout]"
        )
    elif mode == "l_cut":
        # Visual cuts early at da - off; A's audio continues to da while B's picture is already on screen
        v_cut = max(0.1, da - off)
        delay_b_ms = int(round(da * 1000.0))
        graph = (
            f"[0:v:0]trim=0:{v_cut:.4f},setpts=PTS-STARTPTS,{fitted}[va];"
            f"[1:v:0]{fitted}[vb];"
            f"[va][vb]concat=n=2:v=1:a=0[vout];"
            f"[0:a:0]aresample=48000,aformat=channel_layouts={lay},afade=t=out:st={max(0.0, da - 0.08):.4f}:d=0.08[aa];"
            f"[1:a:0]atrim={off:.4f},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts={lay},afade=t=in:d=0.08,adelay={delay_b_ms}|{delay_b_ms}[ab];"
            f"[aa][ab]amix=inputs=2:duration=longest:normalize=0[aout]"
        )
    else:
        raise EngineError(f"unknown split edit mode {mode!r}; use j_cut or l_cut")

    out.parent.mkdir(parents=True, exist_ok=True)
    progress(45, f"Rendering {mode}")
    ffmpeg([
        "-i", str(clip_a), "-i", str(clip_b), "-filter_complex", graph,
        "-map", "[vout]", "-map", "[aout]", *video_encoder_args(W, H, fps),
        *audio_encoder_args("320k"), "-ar", "48000", "-shortest", "-movflags", "+faststart", str(out),
    ])
    progress(100, f"{mode} ready")
    return {"outputPath": str(out), "mode": mode, "offsetSec": round(off, 3),
            "outputDurationSec": probe(out)["durationSec"]}


def multicam_switch(cameras: list[Path], out: Path, *, switch_min_sec: float = 3.0,
                    audio_master_idx: int = 0, auto_sync: bool = True) -> dict[str, Any]:
    """Sync 2+ camera angles by audio, pick active speaker per window, and render an angle-switched cut."""
    if len(cameras) < 2:
        raise EngineError("multicam requires at least 2 camera files")
    infos = [probe(c) for c in cameras]
    ref_idx = max(0, min(audio_master_idx, len(cameras) - 1))
    W, H = int(infos[ref_idx]["width"]), int(infos[ref_idx]["height"])
    fps = float(infos[ref_idx].get("fps") or 30.0)
    dur = float(infos[ref_idx]["durationSec"])

    offsets = [0.0] * len(cameras)
    if auto_sync:
        for i, cam in enumerate(cameras):
            if i == ref_idx:
                continue
            sync = audio_tools.sync_audio(cameras[ref_idx], cam)
            offsets[i] = float(sync["offsetSec"]) if sync.get("synced") else 0.0

    # Measure per-window RMS energy on each camera's audio track to choose active speaker
    envs = [audio_tools._envelope(c, rate=10) for c in cameras]  # 100 ms buckets
    win_sec = max(1.0, switch_min_sec)
    decisions: list[dict[str, Any]] = []
    t = 0.0
    while t < dur - 0.05:
        t_end = min(dur, t + win_sec)
        best_cam, best_e = ref_idx, -1.0
        for i, env in enumerate(envs):
            local_t = t - offsets[i]
            if local_t < 0 or local_t + 0.2 > infos[i]["durationSec"]:
                continue
            a = max(0, int(local_t * 10))
            b = min(len(env), max(a + 1, int((t_end - offsets[i]) * 10)))
            chunk = env[a:b]
            e = sum(chunk) / len(chunk) if chunk else 0.0
            if e > best_e:
                best_e = e
                best_cam = i
        if decisions and decisions[-1]["cameraIndex"] == best_cam:
            decisions[-1]["endSec"] = round(t_end, 3)
        else:
            decisions.append({"cameraIndex": best_cam, "startSec": round(t, 3), "endSec": round(t_end, 3)})
        t = t_end

    # Render video slices from chosen cameras and mux over continuous master audio stem
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="vibe-mcam-") as tmpd:
        tmp = Path(tmpd)
        parts = []
        for idx, dec in enumerate(decisions):
            cam_i = dec["cameraIndex"]
            part = tmp / f"seg_{idx:03d}.mp4"
            src_start = max(0.0, dec["startSec"] - offsets[cam_i])
            seg_dur = dec["endSec"] - dec["startSec"]
            ffmpeg([
                "-ss", f"{src_start:.3f}", "-t", f"{seg_dur:.3f}", "-i", str(cameras[cam_i]), "-an",
                "-vf", _conform(fps, f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},format=yuv420p"),
                *video_encoder_args(W, H, fps), str(part),
            ])
            parts.append(part)
        listing = tmp / "concat.txt"
        listing.write_text("".join(f"file '{p.as_posix()}'\n" for p in parts))
        ffmpeg([
            "-f", "concat", "-safe", "0", "-i", str(listing), "-i", str(cameras[ref_idx]),
            "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", *audio_encoder_args("320k"),
            "-ar", "48000", "-shortest", "-movflags", "+faststart", str(out),
        ])
    return {"outputPath": str(out), "offsetsSec": [round(o, 3) for o in offsets], "switches": decisions}


def _hex_to_ass_bgr(color: str) -> str:
    c = color.strip().lstrip("#")
    if len(c) != 6:
        return "&H00FFFFFF"
    r, g, b = c[0:2], c[2:4], c[4:6]
    return f"&H00{b}{g}{r}".upper()


def _srt_to_ass(srt_path: Path, ass_path: Path, width: int, height: int, *,
                style: str = "clean", safe_zone: bool = True, font_size: int | None = None,
                primary_color: str = "#FFFFFF", accent_color: str = "#72DFA5") -> int:
    """Convert SubRip (.srt) to a styled ASS file respecting 9:16 and 16:9 safe zones."""
    portrait = height > width
    # Portrait: about 54 px on a 1080-wide frame, centered in the all-apps safe zone (bottom 26.4%,
    # 19.8% each side), so the text stays centered and clear of every app's controls.
    # An explicit font_size is pixels of a 1080p frame (the short side counts as 1080), as plan captions use.
    fs = int(round(font_size * min(width, height) / 1080)) if font_size else \
        (int(round(width * 0.05)) if portrait else int(round(height * 0.052)))
    margin_v = int(round(height * (0.264 if safe_zone and portrait else 0.09)))
    margin_l = margin_r = int(round(width * (0.198 if safe_zone and portrait else 0.06)))
    bold = -1 if style in ("bold_pop", "highlight") or (portrait and style == "clean") else 0
    outline = 4 if style == "bold_pop" else (max(2, round(fs * 0.045)) if style == "clean" else 1)
    shadow = max(1, round(fs * 0.04)) if style in ("clean", "bold_pop") else 0
    soft = "{\\blur2}" if style == "clean" else ""
    prim = _hex_to_ass_bgr(accent_color if style == "highlight" else primary_color)

    header = (
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {width}\nPlayResY: {height}\nWrapStyle: 0\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        f"Style: Default,Arial,{fs},{prim},&H000000FF,&H00000000,&H80000000,"
        f"{bold},0,0,0,100,100,0,0,1,{outline},{shadow},2,{margin_l},{margin_r},{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )

    def to_ass_time(srt_t: str) -> str:
        h, m, rest = srt_t.strip().split(":")
        s, ms = rest.replace(".", ",").split(",")
        return f"{int(h)}:{int(m):02d}:{int(s):02d}.{int(ms) // 10:02d}"

    blocks = re.split(r"\r?\n\r?\n+", srt_path.read_text(encoding="utf-8", errors="ignore").strip())
    events = []
    for blk in blocks:
        lines = [ln.strip() for ln in blk.splitlines() if ln.strip()]
        time_idx = next((i for i, ln in enumerate(lines) if "-->" in ln), -1)
        if time_idx < 0 or time_idx + 1 >= len(lines):
            continue
        t0, t1 = lines[time_idx].split("-->")
        text = "\\N".join(lines[time_idx + 1:]).replace("{", "(").replace("}", ")")
        events.append(f"Dialogue: 0,{to_ass_time(t0)},{to_ass_time(t1)},Default,,0,0,0,,{soft}{text}")

    ass_path.write_text(header + "\n".join(events) + "\n", encoding="utf-8")
    return len(events)


def set_channels(src: Path, out: Path, channels: str) -> dict[str, Any]:
    """Copy a video with its audio as mono or stereo. The picture is never re-encoded."""
    if channels not in ("mono", "stereo"):
        raise EngineError("channels must be mono or stereo")
    info = probe(src)
    want = 1 if channels == "mono" else 2
    out.parent.mkdir(parents=True, exist_ok=True)
    args = ["-i", str(src), "-map", "0:v:0?", "-map", "0:a:0?", "-c:v", "copy"]
    if not info["hasAudio"] or int(info.get("channels") or 0) == want:
        args += ["-c:a", "copy"]
    else:
        args += ["-ac", str(want), "-ar", str(info.get("sampleRate") or 48000), *audio_encoder_args("320k")]
    ffmpeg([*args, "-movflags", "+faststart", str(out)])
    return {"outputPath": str(out), "channels": channels}


def burn_captions(src: Path, srt_path: Path, out: Path, *, style: str = "clean",
                  safe_zone: bool = True, font_size: int | None = None,
                  primary_color: str = "#FFFFFF", accent_color: str = "#72DFA5") -> dict[str, Any]:
    """Burn safe-zone-verified styled captions from an SRT file onto video."""
    info = probe(src)
    if not info["hasVideo"]:
        raise EngineError("source has no video stream")
    if not srt_path.is_file():
        raise EngineError(f"SRT file not found: {srt_path}")
    avail = filters()
    if avail and "ass" not in avail and "subtitles" not in avail:
        raise EngineError(filter_message("ass", "Burned captions"))
    W, H = int(info["width"]), int(info["height"])
    fps = float(info.get("fps") or 30.0)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="vibe-cap-") as tmpd:
        ass_path = Path(tmpd) / "captions.ass"
        cues = _srt_to_ass(srt_path, ass_path, W, H, style=style, safe_zone=safe_zone,
                           font_size=font_size, primary_color=primary_color, accent_color=accent_color)
        if cues == 0:
            raise EngineError("SRT contained zero caption cues")
        esc = str(ass_path).replace("\\", "/").replace(":", "\\:").replace("'", "\\'")
        vf = f"ass='{esc}',format=yuv420p" if "ass" in avail else f"subtitles='{esc}',format=yuv420p"
        progress(45, f"Burning {cues} caption cues")
        args = ["-i", str(src), "-vf", vf, "-map", "0:v:0"]
        if info["hasAudio"]:
            args += ["-map", "0:a:0", "-c:a", "copy"]
        args += [*video_encoder_args(W, H, fps), "-movflags", "+faststart", str(out)]
        ffmpeg(args)
    progress(100, "Captioned video ready")
    return {"outputPath": str(out), "cues": cues, "style": style, "safeZone": safe_zone}


def extract_clips(src: Path, out_dir: Path, *, cut_data: dict[str, Any] | None = None,
                  count: int = 3, min_sec: float = 15.0, max_sec: float = 60.0,
                  aspect: str = "9:16", burn_subs: bool = False) -> dict[str, Any]:
    """Select top standalone short-form clips from a longer video and render each reframed to aspect."""
    info = probe(src)
    dur = float(info["durationSec"])
    if dur < 1.0:
        raise EngineError("source video is too short to extract clips")
    out_dir.mkdir(parents=True, exist_ok=True)

    # Build candidate windows from transcript sentences (or evenly spaced speech-active windows)
    words = (cut_data or {}).get("words") or []
    candidates: list[dict[str, Any]] = []
    if words:
        sents: list[list[dict[str, Any]]] = []
        for w in words:
            if not sents or sents[-1][-1]["word"].rstrip()[-1:] in ".?!" or w["start"] - sents[-1][-1]["end"] > 0.8:
                sents.append([w])
            else:
                sents[-1].append(w)
        hook_re = re.compile(r"\b(secret|mistake|never|always|why|how|stop|truth|better|faster|free|\d+)\b", re.I)
        for i in range(len(sents)):
            s0 = float(sents[i][0]["start"])
            text_parts = []
            for j in range(i, len(sents)):
                s1 = float(sents[j][-1]["end"])
                text_parts.append(" ".join(w["word"] for w in sents[j]))
                span = s1 - s0
                if span >= min_sec:
                    if span <= max_sec:
                        txt = " ".join(text_parts)
                        hooks = len(hook_re.findall(txt[:160]))
                        score = round(50.0 + hooks * 12.0 + min(20.0, len(txt.split()) / max(1.0, span) * 6.0), 1)
                        candidates.append({"start": round(s0, 3), "end": round(s1, 3), "score": score, "text": txt[:240]})
                    break
    if not candidates:
        # Acoustic / uniform fallback for short or un-transcribed videos
        target_len = min(max_sec, max(min(min_sec, dur), dur / max(1, count)))
        step = max(1.0, (dur - target_len) / max(1, count - 1)) if count > 1 else dur
        for i in range(count):
            s0 = min(max(0.0, dur - target_len), i * step)
            s1 = min(dur, s0 + target_len)
            if s1 - s0 >= 0.5:
                candidates.append({"start": round(s0, 3), "end": round(s1, 3), "score": 60.0 - i, "text": f"Clip {i + 1}"})

    # Greedy non-overlapping top-N selection
    candidates.sort(key=lambda c: c["score"], reverse=True)
    picked: list[dict[str, Any]] = []
    for c in candidates:
        if any(min(c["end"], p["end"]) - max(c["start"], p["start"]) > 2.0 for p in picked):
            continue
        picked.append(c)
        if len(picked) >= count:
            break
    picked.sort(key=lambda c: c["start"])

    clips_out = []
    for idx, c in enumerate(picked, 1):
        with tempfile.TemporaryDirectory(prefix=f"vibe-clip-{idx}-") as tmpd:
            tmp = Path(tmpd)
            raw_slice = tmp / "slice.mp4"
            ffmpeg(["-ss", f"{c['start']:.3f}", "-t", f"{c['end'] - c['start']:.3f}", "-i", str(src),
                    *video_encoder_args(info["width"], info["height"], info["fps"], src=src, info=info),
                    *(audio_encoder_args("320k") if info["hasAudio"] else ["-an"]), str(raw_slice)])
            reframed = out_dir / f"clip_{idx:02d}.mp4"
            reframe_punch_in(raw_slice, reframed, aspect=aspect, zoom=1.0, auto_face=True)
            srt_out = None
            if words:
                clip_words = [
                    {"word": w["word"], "start": round(w["start"] - c["start"], 3), "end": round(w["end"] - c["start"], 3)}
                    for w in words if c["start"] <= (w["start"] + w["end"]) / 2 <= c["end"]
                ]
                if clip_words:
                    srt_path = out_dir / f"clip_{idx:02d}.srt"
                    motion_render.export_srt(
                        {"cutRanges": [{"srcStart": 0.0, "srcEnd": c["end"] - c["start"], "recStart": 0.0,
                                        "duration": c["end"] - c["start"], "kept": True}], "words": clip_words},
                        srt_path, float(info.get("fps") or 30.0),
                    )
                    srt_out = str(srt_path)
                    if burn_subs:
                        captioned = out_dir / f"clip_{idx:02d}_captioned.mp4"
                        burn_captions(reframed, srt_path, captioned)
                        reframed = captioned
            clips_out.append({
                "index": idx, "outputPath": str(reframed), "srtPath": srt_out,
                "startSec": c["start"], "endSec": c["end"], "durationSec": round(c["end"] - c["start"], 3),
                "score": c["score"], "excerpt": c["text"],
            })
    return {"clips": clips_out, "aspect": aspect, "count": len(clips_out)}


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    pi = sub.add_parser("punch-in")
    pi.add_argument("input")
    pi.add_argument("--out", required=True)
    pi.add_argument("--aspect")
    pi.add_argument("--zoom", type=float, default=None,
                    help="leave out for 1.05 on a close frame and 1.12 on a wider one")
    pi.add_argument("--start", type=float)
    pi.add_argument("--end", type=float)
    pi.add_argument("--anchor-x", type=float)
    pi.add_argument("--anchor-y", type=float)
    pi.add_argument("--no-face", action="store_true")
    pi.add_argument("--snap-json", help="JSON file with joins and words in this video's seconds; a timed "
                                       "punch-in then starts and ends on cuts or phrase edges")

    ch = sub.add_parser("channels")
    ch.add_argument("input")
    ch.add_argument("--out", required=True)
    ch.add_argument("--channels", required=True, choices=["mono", "stereo"])

    pp = sub.add_parser("pip")
    pp.add_argument("main")
    pp.add_argument("overlay")
    pp.add_argument("--out", required=True)
    pp.add_argument("--layout", default="corner_br", choices=["corner_br", "corner_bl", "corner_tr", "corner_tl", "split_lr", "split_tb"])
    pp.add_argument("--scale", type=float, default=0.28)
    pp.add_argument("--margin", type=float, default=0.04)
    pp.add_argument("--start", type=float, default=0.0)
    pp.add_argument("--end", type=float)
    pp.add_argument("--audio", default="main", choices=["main", "overlay", "both"])

    tr = sub.add_parser("transition")
    tr.add_argument("clip_a")
    tr.add_argument("clip_b")
    tr.add_argument("--out", required=True)
    tr.add_argument("--kind", default="dissolve", choices=["dissolve", "dip", "slide", "push", "wipe", "whip", "blur", "zoom"])
    tr.add_argument("--duration", type=float, default=0.45)
    tr.add_argument("--direction", default="left", choices=["left", "right", "up", "down"])

    sr = sub.add_parser("speed-ramp")
    sr.add_argument("input")
    sr.add_argument("--start", type=float, required=True)
    sr.add_argument("--end", type=float, required=True)
    sr.add_argument("--speed", type=float, default=4.0)
    sr.add_argument("--out", required=True)
    sr.add_argument("--keep-audio", action="store_true")

    se = sub.add_parser("split-edit")
    se.add_argument("clip_a")
    se.add_argument("clip_b")
    se.add_argument("--mode", default="j_cut", choices=["j_cut", "l_cut"])
    se.add_argument("--offset", type=float, default=0.6)
    se.add_argument("--out", required=True)

    mc = sub.add_parser("multicam")
    mc.add_argument("cameras", nargs="+")
    mc.add_argument("--out", required=True)
    mc.add_argument("--switch-min", type=float, default=3.0)
    mc.add_argument("--master-idx", type=int, default=0)
    mc.add_argument("--no-sync", action="store_true")

    cp = sub.add_parser("captions")
    cp.add_argument("input")
    cp.add_argument("--srt", required=True)
    cp.add_argument("--out", required=True)
    cp.add_argument("--style", default="clean", choices=["clean", "bold_pop", "minimal", "highlight"])
    cp.add_argument("--no-safe-zone", action="store_true")
    cp.add_argument("--font-size", type=int)
    cp.add_argument("--color", default="#FFFFFF")
    cp.add_argument("--accent", default="#72DFA5")

    cl = sub.add_parser("clips")
    cl.add_argument("input")
    cl.add_argument("--out-dir", required=True)
    cl.add_argument("--cut", help="Optional cut_result.json with word timings")
    cl.add_argument("--count", type=int, default=3)
    cl.add_argument("--min-sec", type=float, default=15.0)
    cl.add_argument("--max-sec", type=float, default=60.0)
    cl.add_argument("--aspect", default="9:16")
    cl.add_argument("--burn-subs", action="store_true")

    args = ap.parse_args()
    try:
        if args.cmd == "channels":
            emit(set_channels(Path(args.input), Path(args.out), args.channels))
        elif args.cmd == "punch-in":
            snap = json.loads(Path(args.snap_json).read_text()) if args.snap_json else None
            emit(reframe_punch_in(Path(args.input), Path(args.out), aspect=args.aspect, zoom=args.zoom,
                                  start_sec=args.start, end_sec=args.end, anchor_x=args.anchor_x,
                                  anchor_y=args.anchor_y, auto_face=not args.no_face, snap=snap))
        elif args.cmd == "pip":
            emit(compose_pip(Path(args.main), Path(args.overlay), Path(args.out), layout=args.layout,
                             scale_pct=args.scale, margin_pct=args.margin, start_sec=args.start,
                             end_sec=args.end, mix_audio=args.audio))
        elif args.cmd == "transition":
            emit(apply_transition(Path(args.clip_a), Path(args.clip_b), Path(args.out),
                                  kind=args.kind, duration_sec=args.duration, direction=args.direction))
        elif args.cmd == "speed-ramp":
            emit(speed_ramp(Path(args.input), Path(args.out), start_sec=args.start, end_sec=args.end,
                            speed=args.speed, mute_fast=not args.keep_audio))
        elif args.cmd == "split-edit":
            emit(split_edit(Path(args.clip_a), Path(args.clip_b), Path(args.out), mode=args.mode, offset_sec=args.offset))
        elif args.cmd == "multicam":
            emit(multicam_switch([Path(c) for c in args.cameras], Path(args.out),
                                 switch_min_sec=args.switch_min, audio_master_idx=args.master_idx,
                                 auto_sync=not args.no_sync))
        elif args.cmd == "captions":
            emit(burn_captions(Path(args.input), Path(args.srt), Path(args.out), style=args.style,
                               safe_zone=not args.no_safe_zone, font_size=args.font_size,
                               primary_color=args.color, accent_color=args.accent))
        else:
            cut_data = json.loads(Path(args.cut).read_text()) if args.cut else None
            emit(extract_clips(Path(args.input), Path(args.out_dir), cut_data=cut_data, count=args.count,
                               min_sec=args.min_sec, max_sec=args.max_sec, aspect=args.aspect,
                               burn_subs=args.burn_subs))
    except EngineError as exc:
        log(f"ERROR {exc}")
        raise SystemExit(1)


if __name__ == "__main__":
    main()
