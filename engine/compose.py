"""One timeline of reviewable edits, rendered in one pass.

An edit plan lists changes anchored to SOURCE time of the main recording: zooms,
B-roll and picture-in-picture overlays, alpha graphics, titles, captions,
transitions at joins, speed changes, music beds with ducking, one-shot sound
effects, reordered spans, grades and per-range gain. compose maps every anchor
through the kept cut ranges (then moves, speed changes and transitions) to output
time and builds ONE ffmpeg filter graph that writes the finished MP4 and a WAV
mix. Picture and sound are cut on the same frame grid, so they end together.

Plan document (plan.json)
  {"source": "talk.mp4",             optional; --source overrides it
   "media": "source" | "master",     master = the locked render of the kept ranges
   "cutRanges": [...],               CutRange[] in source time; absent keeps everything
   "words": [...],                   source-time words for captions and ducking
   "mix": {"width": 1080, "height": 1920, "reframe": "face", "platform": "shorts"},
   "fps": 30,                        optional; defaults to the media rate
   "edits": [PlanEdit, ...]}         kept edits render; add --include-proposed for proposed ones

Usage
  python3 -m engine.compose render plan.json --out final.mp4 [--source talk.mp4] [--wav mix.wav]
         [--range 12.0-18.5] [--preview 540] [--include-proposed] [--cache DIR]
  python3 -m engine.compose preview-edit plan.json --edit e123 --before b.mp4 --after a.mp4 [--pad 1.0]
  python3 -m engine.compose timeline plan.json [--source talk.mp4] [--include-proposed]
  python3 -m engine.compose captions plan.json --format srt|vtt --out captions.srt
  python3 -m engine.compose export plan.json --format fcpxml|otio --out timeline.otio [--source talk.mp4]
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import re
import struct
import subprocess
import sys
import tempfile
import wave
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field, replace
from fractions import Fraction
from pathlib import Path
from typing import Any

from engine import captions, color_grade, common, inspect_media, motion_render
from engine.common import (EngineError, audio_encoder_args, emit, ffmpeg, filter_message, filters, log,
                           measure_loudness, missing_filter, probe, progress, require_filter, video_encoder_args)
from engine.cut_engine import _ffmpeg_major, drop_subframe_keeps

SR = 48000
KINDS = ("zoom", "overlay", "graphic", "captions", "title", "transition", "speed", "freeze", "music", "sfx", "move",
         "grade", "audio_fx")
STRUCTURAL = ("move", "speed", "transition")
EPS = 1e-6
MIN_WORD_OVERLAP = motion_render.MIN_WORD_OVERLAP_SEC  # of a word kept in a piece when its midpoint was cut

# Caption and title safe zones as fractions of the frame: top, bottom, left, right. The vertical
# zones come from the measured platform controls and are symmetric, so centered text stays centered.
# "all" covers one file posted to every vertical app and is the 9:16 default.
SAFE_ZONES: dict[str, tuple[float, float, float, float]] = {
    "youtube": (0.05, 0.08, 0.05, 0.05),
    "generic": (0.06, 0.10, 0.06, 0.06),
    "all": (0.135, 0.264, 0.198, 0.198),
    "shorts": (0.126, 0.102, 0.165, 0.165),
    "tiktok": (0.135, 0.143, 0.177, 0.177),
    "reels": (0.115, 0.264, 0.197, 0.197),
}
VERTICAL_ZONES = ("all", "shorts", "tiktok", "reels")

XFADE = {
    ("dissolve", None): "fade",
    ("dip_black", None): "fadeblack",
    ("dip_white", None): "fadewhite",
    ("zoom", None): "zoomin",
    ("whip", "left"): "hblur", ("whip", "right"): "hblur", ("whip", "up"): "vuwind", ("whip", "down"): "vdwind",
    ("push", "left"): "slideleft", ("push", "right"): "slideright", ("push", "up"): "slideup",
    ("push", "down"): "slidedown",
    ("slide", "left"): "coverleft", ("slide", "right"): "coverright", ("slide", "up"): "coverup",
    ("slide", "down"): "coverdown",
    ("wipe", "left"): "wipeleft", ("wipe", "right"): "wiperight", ("wipe", "up"): "wipeup",
    ("wipe", "down"): "wipedown",
}
TRANSITION_KINDS = ("dissolve", "dip_black", "dip_white", "push", "slide", "wipe", "zoom", "whip")


# --------------------------------------------------------------------------- small helpers

def _num(value: Any, default: float) -> float:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) else default


def _even(x: float) -> int:
    return max(2, int(round(x / 2.0)) * 2)


def _rate_str(rate: Fraction) -> str:
    return f"{rate.numerator}/{rate.denominator}"


def _db(gain_db: float) -> float:
    return 10.0 ** (gain_db / 20.0)


# Music beds and effects sit this many LU under the voice unless an edit sets gainDb.
LU_UNDER_VOICE = 27.0
FINAL_TP_LIMIT = "alimiter=limit=-2dB:attack=5:release=50:level=disabled:latency=true"


# Loudness needs at least one 400 ms block. A shorter sound (a click, a whoosh) is measured as one
# block with silence after it: its energy over the window, so a short event reads quieter than a
# held tone of the same peak, as it sounds.
EVENT_WINDOW_SEC = 0.4
# A sound effect never peaks more than this far above its loudness target, so a sharp click that
# reads quiet over the window is not raised into a spike.
SFX_PEAK_ABOVE_TARGET_DB = 15.0
_EBU_I = re.compile(r"I:\s+(-?[\d.]+|-?inf|nan) LUFS")
_EBU_PEAK = re.compile(r"Peak:\s+(-?[\d.]+|-?inf) dBFS")


def _level(path: Path) -> dict[str, Any]:
    """Loudness (LUFS over at least one 400 ms block) and sample peak (dBFS) of a file's sound.

    Values are None when there is nothing to measure, with the reason: no audio or silence.
    """
    if not probe(path).get("hasAudio"):
        return {"lufs": None, "peakDb": None, "reason": "no audio track"}
    proc = ffmpeg(["-i", str(path), "-vn", "-af",
                   f"apad=whole_dur={EVENT_WINDOW_SEC},ebur128=peak=sample:framelog=quiet", "-f", "null", "-"])
    text = proc.stderr or ""
    summary = text[text.rfind("Summary:"):] if "Summary:" in text else text
    lm, pm = _EBU_I.search(summary), _EBU_PEAK.search(summary)

    def value(m: re.Match[str] | None) -> float | None:
        try:
            v = float(m.group(1)) if m else math.nan
        except ValueError:
            return None
        return v if math.isfinite(v) else None

    lufs, peak = value(lm), value(pm)
    if lufs is not None and lufs <= -69.0:  # under the absolute gate: no sound to place
        lufs = None
    return {"lufs": lufs, "peakDb": peak, "reason": None if lufs is not None else "silent"}


def _analysis_dir(ctx: "Ctx") -> Path:
    return getattr(ctx, "analysis_cache", None) or ctx.cache


def _cached_level(path: Path, cache: Path) -> dict[str, Any]:
    """_level of a file, cached by path, size and modified time."""
    st = path.stat()
    key = hashlib.sha1(f"{path.resolve()}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:16]
    spot = cache / f"level-{key}.json"
    if spot.is_file():
        try:
            data = json.loads(spot.read_text())
            if "lufs" in data and "peakDb" in data:
                return data
        except (OSError, ValueError):
            pass
    data = _level(path)
    try:
        spot.write_text(json.dumps(data))
    except OSError:
        pass
    return data


def _target(ctx: "Ctx") -> float:
    return _num((ctx.doc.get("audio") or {}).get("targetLufs"), -16.0)


def voice_lufs(ctx: "Ctx") -> float:
    """Loudness of the dialogue the mix is built around.

    The plan's measured voiceLufs wins. Otherwise the media itself is measured (a locked master
    included). Footage with no measurable voice (no audio, or silence) uses the loudness target,
    where the final lands.
    """
    audio = ctx.doc.get("audio") or {}
    if isinstance(audio.get("voiceLufs"), (int, float)) and math.isfinite(float(audio["voiceLufs"])):
        return float(audio["voiceLufs"])
    measured = _cached_level(ctx.media, _analysis_dir(ctx))["lufs"] if ctx.info.get("hasAudio") else None
    return float(measured) if measured is not None else _target(ctx)


def relative_gain_db(ctx: "Ctx", path: Path, lu_under: float, peak_ceiling: bool = False) -> float:
    """File gain that puts a music or effect file lu_under LU below the voice.

    With peak_ceiling (sound effects), the gain also keeps the file's peak within
    SFX_PEAK_ABOVE_TARGET_DB of its loudness target. A silent file gets no gain.
    """
    level = _cached_level(path, _analysis_dir(ctx))
    if level["lufs"] is None:
        return 0.0
    target = voice_lufs(ctx) - lu_under
    gain = target - float(level["lufs"])
    if peak_ceiling and level["peakDb"] is not None:
        gain = min(gain, target + SFX_PEAK_ABOVE_TARGET_DB - float(level["peakDb"]))
    return max(-60.0, min(24.0, gain))


def _layer_gain(ctx: "Ctx", params: dict[str, Any], path: Path, default_db: float,
                peak_ceiling: bool = False) -> tuple[float, bool]:
    """(gain in dB, relative) for a music or sfx edit: luUnderVoice or gainDb (not both), else 27 LU under the voice."""
    if params.get("gainDb") is not None and params.get("luUnderVoice") is not None:
        raise EngineError("Set either luUnderVoice or gainDb, not both.")
    if params.get("gainDb") is not None:
        return _num(params.get("gainDb"), default_db), False
    lu = max(6.0, min(40.0, _num(params.get("luUnderVoice"), LU_UNDER_VOICE)))
    return relative_gain_db(ctx, path, lu, peak_ceiling), True


def _hex(color: Any, default: str) -> str:
    text = str(color or default).strip().lstrip("#")
    return text.upper() if re.fullmatch(r"[0-9a-fA-F]{6}", text) else default.lstrip("#").upper()


def _esc(path: Path | str) -> str:
    """Path inside a single-quoted filter argument."""
    text = str(path).replace("\\", "/")
    if "'" in text or any(ord(c) < 32 for c in text):
        raise EngineError("asset path cannot be placed in a filter graph")
    return text.replace(":", "\\:")


def _edit_end(edit: dict[str, Any]) -> float | None:
    end = edit.get("srcEnd")
    return None if end is None else _num(end, 0.0)


def active_edits(doc: dict[str, Any], include_proposed: bool = False, force: tuple[str, ...] = (),
                 exclude: tuple[str, ...] = ()) -> list[dict[str, Any]]:
    """Kept edits (and proposed ones on request), in a stable order."""
    allowed = {"kept", "proposed"} if include_proposed else {"kept"}
    out = []
    for e in doc.get("edits") or []:
        if not isinstance(e, dict) or e.get("kind") not in KINDS:
            continue
        eid = str(e.get("id") or "")
        if eid in exclude:
            continue
        if eid in force or e.get("status", "kept") in allowed:
            out.append(e)
    return sorted(out, key=lambda e: (_num(e.get("srcStart"), 0.0), str(e.get("createdAt") or ""), str(e.get("id"))))


# --------------------------------------------------------------------------- timeline

@dataclass
class Piece:
    src0: float
    src1: float
    speed: float = 1.0
    mute: bool = False
    moved: str | None = None
    copy: bool = False
    speed_edit: str | None = None
    frames: int = 0
    out0: int = 0
    media0: float = 0.0
    media1: float = 0.0
    ramp: float = 0.0

    def elapsed(self, t: float) -> float:
        """Map local source seconds to output seconds. Integrate smoothstep on each edge."""
        if not self.ramp:
            return t / self.speed
        length = self.src1 - self.src0
        u = min(1.0, max(0.0, min(t, length - t) / self.ramp))
        edge = self.ramp * (u - u ** 3 * (1 - u / 2))
        return t / self.speed + (1 - 1 / self.speed) * (edge if t <= length / 2 else self.ramp - edge)

    def source_elapsed(self, t: float) -> float:
        """Inverse for caption onset measurement on the original sound."""
        if not self.ramp:
            return t * self.speed
        lo, hi = 0.0, self.src1 - self.src0
        for _ in range(40):
            mid = (lo + hi) / 2
            if self.elapsed(mid) < t:
                lo = mid
            else:
                hi = mid
        return (lo + hi) / 2


@dataclass
class Join:
    index: int
    frames: int = 0
    kind: str = "cut"
    direction: str = "left"
    edit: str | None = None
    seamless: bool = False
    audio_offset: int = 0  # signed frames relative to the picture cut


@dataclass
class Timeline:
    rate: Fraction
    pieces: list[Piece]
    joins: list[Join]
    total: int
    skipped: list[dict[str, Any]] = field(default_factory=list)
    notes: list[dict[str, Any]] = field(default_factory=list)
    audio: Timeline | None = None  # only split edits need a second map

    @property
    def fps(self) -> float:
        return float(self.rate)

    def sec(self, frames: float) -> float:
        return frames / self.fps

    def out_frames(self, piece: Piece, t: float) -> float:
        return piece.out0 + piece.elapsed(t - piece.src0) * self.fps

    def locate(self, t: float, side: str = "start") -> tuple[float | None, bool]:
        """Output seconds for a source time and whether it had to snap past removed material."""
        for p in self.pieces:
            if p.copy:
                continue
            if p.src0 - EPS <= t < p.src1 - EPS or (side == "end" and abs(t - p.src1) <= EPS):
                return self.sec(self.out_frames(p, t)), False
        originals = [p for p in self.pieces if not p.copy]
        if side == "start":
            later = [p for p in originals if p.src0 > t]
            if later:
                first = min(later, key=lambda p: p.src0)
                return self.sec(first.out0), True
        else:
            earlier = [p for p in originals if p.src1 < t]
            if earlier:
                last = max(earlier, key=lambda p: p.src1)
                return self.sec(last.out0 + last.frames), True
        return None, True

    def span(self, s: float, e: float) -> list[tuple[float, float]]:
        """Output intervals that play source [s, e], merged where they touch."""
        ivs = []
        for p in self.pieces:
            if p.copy:
                continue
            a, b = max(s, p.src0), min(e, p.src1)
            if b - a > EPS:
                ivs.append((self.sec(self.out_frames(p, a)), self.sec(self.out_frames(p, b))))
        ivs.sort()
        merged: list[list[float]] = []
        for a, b in ivs:
            if merged and a <= merged[-1][1] + 1.0 / self.fps:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        return [(a, b) for a, b in merged]

    def words(self, words: list[dict[str, Any]], s: float = 0.0, e: float = math.inf) -> list[dict[str, Any]]:
        """Words on output time, including repeated (copied) spans.

        A word belongs to the piece holding its midpoint. When a cut removed the midpoint, it stays
        in the piece that keeps the most of it, if at least MIN_WORD_OVERLAP of it is kept (the same
        rule as delivery, the server and the Studio). A word a piece edge cuts into is marked clipped.
        """
        if getattr(self, "audio", None):
            return self.audio.words(words, s, e)
        out = []
        for w in words:
            try:
                ws, we = float(w["start"]), float(w["end"])
            except (KeyError, TypeError, ValueError):
                continue
            text = str(w.get("word", "")).replace("\u200b", "").strip()
            mid = (ws + we) / 2.0
            if not text or not (s - EPS <= mid <= e + EPS):
                continue
            hits = [p for p in self.pieces if p.src0 - EPS <= mid < p.src1]
            if not hits:
                # Whisper starts absorb leading silence: keep a word whose midpoint sits just
                # outside a trimmed piece if enough of it is still kept (largest overlap wins).
                best, best_ov = None, MIN_WORD_OVERLAP
                for p in self.pieces:
                    ov = min(we, p.src1) - max(ws, p.src0)
                    if motion_render.meets_word_overlap(ov, best_ov):
                        best, best_ov = p, ov
                hits = [best] if best else []
            for p in hits:
                a = self.sec(self.out_frames(p, max(ws, p.src0)))
                b = self.sec(self.out_frames(p, min(we, p.src1)))
                item = {"word": text, "start": a, "end": max(a + 0.04, b)}
                if ws < p.src0 - EPS or we > p.src1 + EPS:
                    item["clipped"] = True
                out.append(item)
        out.sort(key=lambda w: w["start"])
        return out

    def describe(self) -> dict[str, Any]:
        return {
            "fps": round(self.fps, 6), "fpsRational": _rate_str(self.rate), "frames": self.total,
            "durationSec": round(self.sec(self.total), 6),
            "pieces": [{"srcStart": round(p.src0, 6), "srcEnd": round(p.src1, 6), "speed": p.speed,
                        "outStart": round(self.sec(p.out0), 6), "outEnd": round(self.sec(p.out0 + p.frames), 6),
                        "frames": p.frames, "moved": p.moved, "copy": p.copy, "muted": p.mute,
                        **({"rampSec": p.ramp} if p.ramp else {})}
                       for p in self.pieces],
            "joins": [{"index": j.index, "outSec": round(self.sec(self.pieces[j.index + 1].out0), 6),
                       "frames": j.frames, "kind": j.kind, "editId": j.edit,
                       **({"audioOutSec": round(self.sec(self.pieces[j.index + 1].out0 + j.audio_offset), 6)}
                          if j.audio_offset else {})}
                      for j in self.joins if j.frames > 0 or j.audio_offset],
        }


def _split(p: Piece, a: float, b: float) -> tuple[Piece | None, Piece, Piece | None]:
    before = replace(p, src1=a) if a - p.src0 > EPS else None
    mid = replace(p, src0=a, src1=b)
    after = replace(p, src0=b) if p.src1 - b > EPS else None
    return before, mid, after


def _apply_move(pieces: list[Piece], edit: dict[str, Any]) -> tuple[list[Piece], str | None]:
    s, e = _num(edit.get("srcStart"), 0.0), _edit_end(edit)
    if e is None or e - s <= EPS:
        return pieces, "A move needs an end time after its start."
    params = edit.get("params") or {}
    mode = "copy" if params.get("mode") == "copy" else "move"
    to = str(params.get("to") or ("before" if params.get("toSrc") is not None else "start"))
    to_src = params.get("toSrc")
    if to == "before" and to_src is not None and s - EPS <= _num(to_src, -1) <= e + EPS:
        return pieces, "The destination is inside the span being moved."
    taken: list[Piece] = []
    rest: list[Piece] = []
    for p in pieces:
        a, b = max(p.src0, s), min(p.src1, e)
        if p.copy or b - a <= EPS:
            rest.append(p)
            continue
        before, mid, after = _split(p, a, b)
        taken.append(replace(mid, moved=str(edit.get("id")), copy=(mode == "copy")))
        if mode == "copy":
            rest.append(p)
            continue
        if before:
            rest.append(before)
        if after:
            rest.append(after)
    if not taken:
        return pieces, "The span to move is no longer in the cut."
    if to == "end":
        return rest + taken, None
    if to != "before" or to_src is None:
        return taken + rest, None
    t = _num(to_src, 0.0)
    for i, p in enumerate(rest):
        if p.copy:
            continue
        if p.src0 + EPS < t < p.src1 - EPS:
            head, tail = replace(p, src1=t), replace(p, src0=t)
            return rest[:i] + [head] + taken + [tail] + rest[i + 1:], None
        if p.src0 >= t - EPS:
            return rest[:i] + taken + rest[i:], None
    return rest + taken, None


def _apply_speed(pieces: list[Piece], edit: dict[str, Any]) -> tuple[list[Piece], str | None]:
    s, e = _num(edit.get("srcStart"), 0.0), _edit_end(edit)
    if e is None or e - s <= EPS:
        return pieces, "A speed change needs an end time after its start."
    params = edit.get("params") or {}
    factor = max(0.1, min(16.0, _num(params.get("speed"), 2.0)))
    ramp = min(60.0, max(0.0, _num(params.get("rampSec"), 0.0))) if factor != 1 else 0.0
    mute = params.get("audio") == "mute"
    out: list[Piece] = []
    hit = False
    for p in pieces:
        a, b = max(p.src0, s), min(p.src1, e)
        if b - a <= EPS:
            out.append(p)
            continue
        if p.ramp or (ramp and p.speed_edit):
            return pieces, "A speed ramp cannot overlap another speed change. Use adjacent ranges."
        hit = True
        before, mid, after = _split(p, a, b)
        mid = replace(mid, speed=factor, mute=mute, speed_edit=str(edit.get("id")), ramp=min(ramp, (b - a) / 2))
        out += [x for x in (before, mid, after) if x]
    return (out, None) if hit else (pieces, "The span to retime is no longer in the cut.")


def kept_spans(doc: dict[str, Any], media_fps: float, limit: float) -> list[tuple[float, float]]:
    ranges = doc.get("cutRanges") or []
    if not ranges:
        return [(0.0, limit)]
    cleaned, _ = drop_subframe_keeps([r for r in ranges if isinstance(r, dict)], media_fps)
    out = []
    for r in cleaned:
        if not r.get("kept"):
            continue
        a, b = max(0.0, _num(r.get("srcStart"), 0.0)), min(limit, _num(r.get("srcEnd"), 0.0))
        if out and abs(a - out[-1][1]) <= 1e-4:  # kept ranges that touch play as one piece
            out[-1] = (out[-1][0], max(out[-1][1], b))
        elif b - a > EPS:
            out.append((a, b))
    if not out:
        raise EngineError("no kept ranges to render")
    return out


def build_timeline(doc: dict[str, Any], edits: list[dict[str, Any]], rate: Fraction,
                   kept: list[tuple[float, float]], audio_end: float = math.inf, audio_start: float = 0.0) -> Timeline:
    fps = float(rate)
    pieces = [Piece(a, b) for a, b in kept]
    skipped: list[dict[str, Any]] = []
    notes: list[dict[str, Any]] = []
    for kind, fn in (("move", _apply_move), ("speed", _apply_speed)):
        for e in (x for x in edits if x.get("kind") == kind):
            pieces, err = fn(pieces, e)
            if err:
                skipped.append({"id": e.get("id"), "kind": kind, "reason": err})
    # Carry rounding across a ramp sequence. Leave the legacy per-piece grid untouched otherwise.
    carry = 0.0
    eased = any(p.ramp for p in pieces)
    for p in pieces:
        exact = p.elapsed(p.src1 - p.src0) * fps + carry
        p.frames = round(exact)
        if eased:
            carry = exact - p.frames
    pieces = [p for p in pieces if p.frames >= 1]
    if not pieces:
        raise EngineError("the plan leaves nothing to render")
    joins = [Join(i) for i in range(len(pieces) - 1)]
    for j in joins:
        a, b = pieces[j.index], pieces[j.index + 1]
        j.seamless = (abs(a.src1 - b.src0) <= EPS and a.speed == b.speed and a.mute == b.mute
                      and a.copy == b.copy and a.moved == b.moved)
    for e in (x for x in edits if x.get("kind") == "transition"):
        params = e.get("params") or {}
        t = _num(e.get("srcStart"), 0.0)
        tolerance = max(0.05, _num(params.get("toleranceSec"), 0.75))
        best, dist = None, math.inf
        for j in joins:
            if j.seamless:
                continue
            a, b = pieces[j.index], pieces[j.index + 1]
            d = min(abs(a.src1 - t), abs(b.src0 - t))
            if d < dist:
                best, dist = j, d
        if best is None or dist > tolerance:
            skipped.append({"id": e.get("id"), "kind": "transition", "reason": "No cut join near this time."})
            continue
        if best.frames > 0 or best.audio_offset:
            skipped.append({"id": e.get("id"), "kind": "transition", "reason": "Another transition already uses this join."})
            continue
        want = max(1, int(round(max(0.04, _num(params.get("durationSec"), 0.5)) * fps)))
        left = pieces[best.index]
        right = pieces[best.index + 1]
        prev = joins[best.index - 1] if best.index > 0 else None
        following = joins[best.index + 1] if best.index + 1 < len(joins) else None
        used_left = max(prev.frames, prev.audio_offset) if prev else 0
        used_right = max(following.frames, -following.audio_offset) if following else 0
        kind = str(params.get("type") or params.get("transition") or "dissolve")
        if kind in ("j_cut", "l_cut"):
            # Replace part of one side with unused sound from the gap. Never slide a whole track.
            offset = round(_num(params.get("offsetSec"), 0.5) * fps)
            reason = None
            if doc.get("media") == "master":
                reason = "The locked master has no spare source audio. Apply the split on the original before locking."
            elif left.speed_edit or right.speed_edit or left.moved or right.moved:
                reason = "A split needs a normal-speed cut between two original shots."
            elif offset < 1 or offset >= (left.frames - used_left if kind == "j_cut" else right.frames - used_right):
                reason = "The split offset must leave at least one frame of sound on each side."
            elif (right.src0 - left.src1 + EPS < offset / fps or audio_end + EPS < right.src0
                  or audio_start > left.src1 + EPS
                  or any(p.src0 < right.src0 - EPS and p.src1 > left.src1 + EPS for p in pieces)):
                reason = "Not enough unused source audio between the shots. Shorten offsetSec or choose a wider cut."
            if reason:
                skipped.append({"id": e.get("id"), "kind": "transition", "reason": reason})
            else:
                best.audio_offset = -offset if kind == "j_cut" else offset
                best.kind, best.edit = kind, str(e.get("id"))
            continue
        cap = min(int(0.45 * left.frames), left.frames - used_left - 1,
                  int(0.45 * right.frames), right.frames - used_right - 1)
        frames = min(want, cap)
        if frames < 2:
            skipped.append({"id": e.get("id"), "kind": "transition", "reason": "The clips on either side are too short."})
            continue
        if frames < want:
            notes.append({"id": e.get("id"), "note": f"Transition shortened to {frames} frames to fit the clips."})
        if kind not in TRANSITION_KINDS:
            kind = "dissolve"
        best.frames, best.kind, best.edit = frames, kind, str(e.get("id"))
        best.direction = str(params.get("direction") or "left")
    pos = 0
    for i, p in enumerate(pieces):
        p.out0 = pos
        pos += p.frames - (joins[i].frames if i < len(joins) else 0)
    tl = Timeline(rate, pieces, joins, pos, skipped, notes)
    if any(j.audio_offset for j in joins):
        sound = [replace(p) for p in pieces]
        for j in joins:
            if j.audio_offset:
                left, right = sound[j.index:j.index + 2]
                left.frames += j.audio_offset
                left.src1 += tl.sec(j.audio_offset)
                right.frames -= j.audio_offset
                right.src0 += tl.sec(j.audio_offset)
                right.out0 += j.audio_offset
        tl.audio = replace(tl, pieces=sound)
    return tl


# --------------------------------------------------------------------------- context

@dataclass
class Ctx:
    doc: dict[str, Any]
    media: Path
    info: dict[str, Any]
    rate: Fraction
    width: int
    height: int
    reframe: str
    platform: str
    cache: Path
    tmp: Path
    kept: list[tuple[float, float]]
    master_map: list[tuple[float, float, float]] | None
    words: list[dict[str, Any]]
    analysis_cache: Path | None = None
    px: float = 1.0  # output pixels per plan pixel (below 1 for preview renders)

    @property
    def fps(self) -> float:
        return float(self.rate)

    @property
    def layout(self) -> str:
        """Output channel layout: the plan's audio.channels, else mono for a mono (single mic) source."""
        want = str((self.doc.get("audio") or {}).get("channels") or "")
        if want in ("mono", "stereo"):
            return want
        return "mono" if int(self.info.get("channels") or 0) <= 1 else "stereo"

    def media_time(self, t: float) -> float:
        if not self.master_map:
            return t
        for s, e, rec in self.master_map:
            if s - EPS <= t <= e + EPS:
                return rec + (t - s)
        raise EngineError("a piece falls outside the locked master")


def _platform(doc_mix: dict[str, Any], width: int, height: int) -> str:
    name = str(doc_mix.get("platform") or "")
    if name in SAFE_ZONES:
        return name
    return "all" if height > width * 1.2 else "youtube" if width > height * 1.2 else "generic"


def make_ctx(doc: dict[str, Any], source: Path | None, cache: Path | None, tmp: Path,
             preview_height: int | None = None) -> Ctx:
    media = Path(source or doc.get("source") or "")
    if not str(media) or not media.is_file():
        raise EngineError(f"source media not found: {media}")
    info = probe(media)
    if not info["hasVideo"]:
        raise EngineError("the plan renderer needs a video source")
    sw, sh = int(info["width"]), int(info["height"])
    mix = doc.get("mix") or {}
    width = int(_num(mix.get("width"), sw)) or sw
    height = int(_num(mix.get("height"), sh)) or sh
    px = 1.0
    if preview_height and preview_height < height:
        px = preview_height / height
        width, height = _even(width * preview_height / height), _even(preview_height)
    width, height = _even(width), _even(height)
    if doc.get("fps"):
        rate = motion_render._fps_fraction(_num(doc.get("fps"), 30.0))
    else:
        rate = motion_render._fps_fraction(float(info.get("fps") or 30.0), info.get("fpsRational"))
    if rate <= 0:
        rate = Fraction(30)
    media_fps = float(info.get("fps") or rate)
    master = doc.get("media") == "master"
    limit = _num(doc.get("sourceDurationSec"), 0.0) if master else float(info["durationSec"])
    if master and limit <= 0:
        limit = max([_num(r.get("srcEnd"), 0.0) for r in doc.get("cutRanges") or []] + [float(info["durationSec"])])
    kept = kept_spans(doc, media_fps, limit)
    master_map = None
    if master and doc.get("cutRanges"):
        master_map, rec = [], 0.0
        for a, b in kept:
            master_map.append((a, b, rec))
            rec += b - a
    cache_dir = cache or (tmp / "cache")
    cache_dir.mkdir(parents=True, exist_ok=True)
    return Ctx(doc, media, info, rate, width, height, str(mix.get("reframe") or "face"),
               _platform(mix, width, height), cache_dir, tmp, kept, master_map,
               [w for w in doc.get("words") or [] if isinstance(w, dict)], px=px)


# --------------------------------------------------------------------------- expressions

def _ease(kind: str) -> str:
    return {"linear": "ld(0)", "ease_in": "ld(0)*ld(0)", "ease_out": "ld(0)*(2-ld(0))", "hold": "0"}.get(
        kind, "ld(0)*ld(0)*(3-2*ld(0))")


def _segment(ta: float, tb: float, va: float, vb: float, ease: str) -> str:
    if abs(vb - va) < 1e-9 or tb - ta < 1e-6:
        return f"{va:.6f}"
    return f"({va:.6f}+({vb - va:.6f})*(st(0,clip((t-{ta:.6f})/{tb - ta:.6f},0,1));{_ease(ease)}))"


def _piecewise(keys: list[tuple[float, float, str]]) -> str:
    keys = sorted(keys, key=lambda k: k[0])
    expr = f"{keys[-1][1]:.6f}"
    for i in range(len(keys) - 2, -1, -1):
        ta, va, ease = keys[i]
        tb, vb, _ = keys[i + 1]
        expr = f"if(lt(t,{tb:.6f}),{_segment(ta, tb, va, vb, ease)},{expr})"
    return expr


def _between(ctx: Ctx, f0: int, f1: int) -> str:
    return f"between(t,{(f0 - 0.5) / ctx.fps:.6f},{(f1 - 0.5) / ctx.fps:.6f})"


# --------------------------------------------------------------------------- faces and reframing

def _face_key(ctx: Ctx, tag: str, at: float) -> str:
    return hashlib.sha1(f"{tag}|{ctx.media.resolve()}|{ctx.media.stat().st_mtime_ns}|{round(at, 1)}".encode()).hexdigest()[:16]


def _face_cache(ctx: Ctx) -> dict[str, Any]:
    if "_known_faces" not in ctx.__dict__:
        try:
            data = json.loads((_analysis_dir(ctx) / "faces.json").read_text())
        except (OSError, ValueError):
            data = {}
        ctx.__dict__["_known_faces"] = data if isinstance(data, dict) else {}
    return ctx.__dict__["_known_faces"]


def _save_faces(ctx: Ctx) -> None:
    if not ctx.__dict__.pop("_faces_changed", False):
        return
    store = _analysis_dir(ctx) / "faces.json"
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=store.parent, delete=False) as f:
            json.dump(_face_cache(ctx), f)
        Path(f.name).replace(store)
    except OSError:
        pass


def _faces(ctx: Ctx, at: float) -> tuple[float, float] | None:
    """The face anchor at media time ``at``, or None for a fixed center.

    Answers are stored per detector, so a repaired or upgraded OpenCV looks again. Only a detector that ran
    is stored: no detector, a detection error or an unreadable frame is asked again on the next render.
    """
    tag = inspect_media.face_detector_tag()
    if tag is None:
        return None
    seen = ctx.__dict__.setdefault("_face_looks", {"samples": 0, "failed": 0, "found": 0, "error": None})
    seen["samples"] += 1
    key = _face_key(ctx, tag, at)
    known = _face_cache(ctx)
    cached = known.get(key, "missing")
    # Older caches stored only the anchor. Look again so the crop can keep the face box.
    stale = isinstance(cached, list) and len(cached) == 2
    if cached == "missing" or stale:
        try:
            frame = ctx.__dict__.get("_face_frames", {}).get(at)
            det = (inspect_media.detect_frame_faces(frame, at, ctx.info) if frame else
                   inspect_media.detect_faces(ctx.media, max(0.0, at)))
        except EngineError as exc:
            # The frame itself could not be read: a failed look with its reason, never a face-free answer.
            seen["failed"] += 1
            seen["error"] = seen["error"] or str(exc) or type(exc).__name__
            return None
        if det.get("method") != "opencv_haar":
            seen["failed"] += 1
            seen["error"] = seen["error"] or det.get("detectorError") or det.get("detectorProblem")
            return None
        known[key] = _stored_face(det)
        ctx.__dict__["_faces_changed"] = True
    value = known.get(key)
    anchor = _cached_anchor(value)
    if anchor is None:
        return None
    seen["found"] += 1
    return anchor


def _stored_face(det: dict[str, Any]) -> dict[str, Any] | None:
    """Cache the anchor, and the primary face box when the detector returned one."""
    if not det.get("facesDetected"):
        return None
    anchor = det["recommendedAnchor"]
    stored: dict[str, Any] = {"x": float(anchor["x"]), "eye": float(anchor["eyeLineY"]), "box": None}
    faces = det.get("faces") or []
    primary = faces[0] if faces and isinstance(faces[0], dict) else None
    if primary and all(k in primary for k in ("x", "y", "w", "h")):
        stored["box"] = [float(primary[k]) for k in ("x", "y", "w", "h")]
    return stored


def _cached_anchor(value: Any) -> tuple[float, float] | None:
    if isinstance(value, dict) and "x" in value and "eye" in value:
        return float(value["x"]), float(value["eye"])
    if isinstance(value, list) and len(value) >= 2:
        return float(value[0]), float(value[1])
    return None


def _face_box(ctx: Ctx, at: float) -> tuple[float, float, float, float] | None:
    """Normalized face box at media time ``at``, or None when only an anchor is known."""
    tag = inspect_media.face_detector_tag()
    if tag is None:
        return None
    value = _face_cache(ctx).get(_face_key(ctx, tag, at))
    box = value.get("box") if isinstance(value, dict) else (value[2:6] if isinstance(value, list) and len(value) >= 6 else None)
    if not isinstance(box, list) or len(box) < 4:
        return None
    return float(box[0]), float(box[1]), float(box[2]), float(box[3])


def crop_origin_for_face(face_cx: float, face_eye: float, box: tuple[float, float, float, float] | None,
                         scaled_w: float, scaled_h: float, out_w: float, out_h: float
                         ) -> tuple[float, float, bool]:
    """Crop origin in scaled pixels. ``clipped`` is True when the face box cannot fit in the window."""
    span_x, span_y = max(0.0, scaled_w - out_w), max(0.0, scaled_h - out_h)
    x = min(max(face_cx * scaled_w - out_w / 2.0, 0.0), span_x)
    y = min(max(face_eye * scaled_h - EYE_LINE * out_h, 0.0), span_y)
    if not box:
        return x, y, False
    bx, by, bw, bh = box
    left, right = bx * scaled_w, (bx + bw) * scaled_w
    top, bottom = by * scaled_h, (by + bh) * scaled_h
    clipped = (right - left) > out_w + 0.5 or (bottom - top) > out_h + 0.5
    if not clipped:
        if left < x:
            x = left
        if right > x + out_w:
            x = right - out_w
        if top < y:
            y = top
        if bottom > y + out_h:
            y = bottom - out_h
        x = min(max(x, 0.0), span_x)
        y = min(max(y, 0.0), span_y)
        clipped = left < x - 0.5 or right > x + out_w + 0.5 or top < y - 0.5 or bottom > y + out_h + 0.5
    return x, y, clipped


def face_clip_note(times: list[float]) -> str | None:
    """A render note when a sampled face is larger than the crop window."""
    if not times:
        return None
    shown = ", ".join(f"{t:.3f}s" for t in times[:6])
    extra = f" and {len(times) - 6} more" if len(times) > 6 else ""
    return (f"The face at {shown}{extra} is larger than the crop, so part of it is cut. "
            'Use reframe "fit" on this mix to keep the whole picture.')


def face_problem_note(ctx: Any) -> str | None:
    """A render note when the face model loaded but failed on sampled frames, with the error it gave.

    It says the framing used a fixed center only when no sampled frame gave a face to follow.
    """
    seen = ctx.__dict__.get("_face_looks") or {}
    if not seen.get("failed"):
        return None
    result = ("framing had no face position for those frames" if seen.get("found")
              else "face framing used a fixed center there")
    return (f"Face detection failed on {seen['failed']} of {seen['samples']} sampled frames "
            f"({seen.get('error') or 'unknown error'}), so {result}. "
            "Fix it with: vibe-edit setup opencv --confirm")


def _crop_geometry(ctx: Ctx) -> tuple[int, int] | None:
    sw, sh = int(ctx.info["width"]), int(ctx.info["height"])
    if abs(sw / sh - ctx.width / ctx.height) < 0.01 or ctx.reframe == "fit":
        return None
    k = max(ctx.width / sw, ctx.height / sh)
    return _even(sw * k), _even(sh * k)


def piece_frame_filters(rate: str, frames: int, crop: str) -> list[str]:
    """Lock one piece to ``frames`` and hand the next filter a real frame rate.

    FFmpeg 7.1's ``setpts`` clears the frame rate, and ``xfade`` then refuses the
    stream. The same build's ``scale`` ends the stream where the last frame
    starts, so an ``fps`` after ``scale`` drops that frame. The rate is set
    after the last ``setpts`` and before any scale.
    """
    chain = [
        f"fps={rate}",
        f"tpad=stop_mode=clone:stop={frames}",
        f"trim=end_frame={frames}",
        "setpts=PTS-STARTPTS",
        f"fps={rate}",
    ]
    if crop:
        chain.append(crop)
    chain += ["setsar=1", "format=yuv420p"]
    return chain


EYE_LINE = 0.29  # eyes this far down a reframed picture
REFRAME_TOLERANCE_PX = 60.0  # the window holds while the face stays this close to its center (1080-wide px)
REFRAME_MAX_STEP_PX = 9.0  # most the window moves per frame (1080-wide px)
REFRAME_JUMP = 0.35  # a face this far away (share of the output width) needs a second look before the window follows


def reframe_path(ctx: Ctx, tl: Timeline) -> list[tuple[float, float, float]] | None:
    """One crop path across the whole mix, in output seconds: (t, x, y) of the crop's top-left corner.

    Faces are sampled per piece; the window holds while the face stays within a tolerance of
    its center and otherwise glides at a limited speed, so a cut never makes it jump sideways.
    """
    geo = _crop_geometry(ctx)
    if not geo:
        return None
    cache: dict[int, list[tuple[float, float, float]]] = ctx.__dict__.setdefault("_reframe_paths", {})
    if id(tl) in cache:
        return cache[id(tl)]
    cw, ch = geo
    span_x, span_y = cw - ctx.width, ch - ctx.height
    # (output t, x, y, media t, piece start in output seconds or None when not a piece's first sample)
    targets: list[tuple[float, float, float, float, float | None]] = []
    pieces = sorted((p for p in tl.pieces), key=lambda p: p.out0)
    samples = []
    if ctx.reframe == "face":
        for k, p in enumerate(pieces):
            dur = p.media1 - p.media0
            count = 1 if dur <= 6.0 else min(8, int(dur // 3.0) + 1)
            hard = k > 0 and abs(pieces[k - 1].media1 - p.media0) > 1e-3
            for i in range(count):
                samples.append((p, dur * (i + 0.5) / count, hard and i == 0))
    tag = inspect_media.face_detector_tag() if samples else None
    if tag:
        missing = list(dict.fromkeys(p.media0 + local for p, local, _ in samples
                                     if _face_key(ctx, tag, p.media0 + local) not in _face_cache(ctx)))
        if len(missing) > 1:
            ctx.__dict__["_face_frames"] = inspect_media.face_frames(ctx.media, missing, ctx.info, ctx.tmp)
    for p, local, first_after_cut in samples:
        found = _faces(ctx, p.media0 + local)
        if found:
            x, y, clipped = crop_origin_for_face(
                found[0], found[1], _face_box(ctx, p.media0 + local),
                float(cw), float(ch), float(ctx.width), float(ctx.height))
            if clipped:
                clips = ctx.__dict__.setdefault("_face_clips", [])
                clips.append(round(p.media0 + local, 3))
            targets.append((tl.sec(p.out0) + p.elapsed(local), x, y, p.media0 + local,
                            tl.sec(p.out0) if first_after_cut else None))
    if not targets:
        x, y = min(max(0.5 * cw - ctx.width / 2.0, 0.0), float(span_x)), min(max(0.42 * ch - 0.38 * ctx.height, 0.0), float(span_y))
        cache[id(tl)] = [(0.0, x, y)]
        return cache[id(tl)]
    scale = ctx.width / 1080.0
    tol, step = REFRAME_TOLERANCE_PX * scale, REFRAME_MAX_STEP_PX * scale
    jump = REFRAME_JUMP * ctx.width
    # A single far detection is a misread: hold the previous target. A far detection that the next
    # sample repeats is a new position and is followed. At a hard join to a different shot the
    # window moves on the cut itself, where the change is not seen.
    clean: list[tuple[float, float, float, float | None]] = [(targets[0][0], targets[0][1], targets[0][2], None)]
    last_media = targets[0][3]
    for n, (t, x, y, media_t, cut_at) in enumerate(targets[1:], start=1):
        prev_x, prev_y = clean[-1][1], clean[-1][2]
        snap = None
        if abs(x - prev_x) > jump:
            nxt = targets[n + 1] if n + 1 < len(targets) else None
            repeated = nxt is not None and abs(nxt[1] - x) <= jump / 2
            shot = cut_at is not None and _shot_changed(ctx, last_media, media_t)
            if shot:
                snap = cut_at
            elif not repeated:
                x, y = prev_x, prev_y
        clean.append((t, x, y, snap))
        last_media = media_t
    path = [(0.0, clean[0][1], clean[0][2])]
    for t, x, y, snap in clean[1:]:
        _, px, py = path[-1]
        if snap is not None and snap > path[-1][0]:
            # Hold up to the cut, then take the new position on its first frame.
            path.append((max(path[-1][0], snap - 1.0 / ctx.fps), px, py))
            path.append((snap, x, y))
            if t > snap:
                path.append((t, x, y))
            continue
        dt = max(1.0 / ctx.fps, t - path[-1][0])
        reach = step * dt * ctx.fps

        def move(cur: float, want: float) -> float:
            if abs(want - cur) <= tol:
                return cur
            goal = want - math.copysign(tol * 0.5, want - cur)
            return cur + max(-reach, min(reach, goal - cur))

        path.append((t, move(px, x), move(py, y)))
    cache[id(tl)] = path
    return path


SHOT_CHANGE_DIFF = 0.25  # mean absolute difference (0 to 1) of two small gray frames that marks a new shot


def _shot_changed(ctx: Ctx, a: float, b: float) -> bool:
    """True when the pictures at media times a and b look like different shots."""
    frames = []
    for t in (a, b):
        try:
            data = subprocess.run([common.FFMPEG, "-v", "error", "-nostdin", "-ss", f"{max(0.0, t):.3f}",
                                   "-i", str(ctx.media), "-frames:v", "1", "-vf", "scale=32:18,format=gray",
                                   "-f", "rawvideo", "-"], capture_output=True, timeout=60).stdout
        except (OSError, subprocess.SubprocessError):
            return False
        if len(data) < 32 * 18:
            return False
        frames.append(data[:32 * 18])
    diff = sum(abs(p - q) for p, q in zip(frames[0], frames[1])) / (255.0 * 32 * 18)
    return diff >= SHOT_CHANGE_DIFF


def _path_at(path: list[tuple[float, float, float]], t: float) -> tuple[float, float]:
    if t <= path[0][0]:
        return path[0][1], path[0][2]
    for (t0, x0, y0), (t1, x1, y1) in zip(path, path[1:]):
        if t <= t1:
            k = (t - t0) / max(1e-9, t1 - t0)
            return x0 + (x1 - x0) * k, y0 + (y1 - y0) * k
    return path[-1][1], path[-1][2]


def _piece_reframe(ctx: Ctx, piece: Piece, tl: Timeline | None = None) -> str:
    """Crop for a different aspect: this piece's stretch of the mix's one reframe path."""
    geo = _crop_geometry(ctx)
    if not geo:
        return ""
    cw, ch = geo
    path = reframe_path(ctx, tl) if tl else None
    if not path:
        path = [(0.0, (cw - ctx.width) / 2.0, min(max(0.42 * ch - 0.38 * ctx.height, 0.0), float(ch - ctx.height)))]
    t0 = tl.sec(piece.out0) if tl else 0.0
    t1 = tl.sec(piece.out0 + piece.frames) if tl else 0.0
    keys = [(t0, *_path_at(path, t0))] + [k for k in path if t0 < k[0] < t1] + [(t1, *_path_at(path, t1))]
    local = [(t - t0, x, y) for t, x, y in keys]
    if all(abs(x - local[0][1]) < 0.5 and abs(y - local[0][2]) < 0.5 for _, x, y in local):
        x_expr, y_expr = f"{local[0][1]:.1f}", f"{local[0][2]:.1f}"
    else:
        x_expr = _piecewise([(t, x, "ease_in_out") for t, x, _ in local])
        y_expr = _piecewise([(t, y, "ease_in_out") for t, _, y in local])
    return (f"scale={cw}:{ch}:flags=bicubic,crop=w={ctx.width}:h={ctx.height}:"
            f"x='floor({x_expr})':y='floor({y_expr})'")


def _global_fit(ctx: Ctx, src: str, out: str) -> list[str]:
    sw, sh = int(ctx.info["width"]), int(ctx.info["height"])
    w, h = ctx.width, ctx.height
    if abs(sw / sh - w / h) < 0.01:
        return [f"[{src}]scale={w}:{h}:flags=bicubic,setsar=1[{out}]"]
    if ctx.reframe != "fit":
        return [f"[{src}]setsar=1[{out}]"]
    blur = max(4, min(w, h) // 24)
    return [
        f"[{src}]split=2[{out}_a][{out}_b]",
        f"[{out}_a]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},"
        f"boxblur=luma_radius={blur}:luma_power=2:chroma_radius={blur // 2}[{out}_bg]",
        f"[{out}_b]scale={w}:{h}:force_original_aspect_ratio=decrease[{out}_fg]",
        f"[{out}_bg][{out}_fg]overlay=x=(W-w)/2:y=(H-h)/2,setsar=1[{out}]",
    ]


# --------------------------------------------------------------------------- graph builder

class Graph:
    def __init__(self) -> None:
        self.inputs: list[list[str]] = []
        self.chains: list[str] = []
        self.audio: list[str] = []
        self.n = 0

    def add_input(self, args: list[str]) -> int:
        self.inputs.append(args)
        return len(self.inputs) - 1

    def label(self, prefix: str) -> str:
        self.n += 1
        return f"{prefix}{self.n}"

    def add(self, chain: str) -> None:
        self.chains.append(chain)

    def sound(self, chain: str) -> None:
        self.audio.append(chain)

    def text(self, copy_picture: bool = False) -> str:
        return ";\n".join(self.audio if copy_picture else self.chains + self.audio)


@dataclass
class Window:
    f0: int
    f1: int


def _window(ctx: Ctx, tl: Timeline, edit: dict[str, Any], default_len: float | None = None,
            whole: bool = False) -> tuple[list[Window], str | None, str | None]:
    """Frame windows for a layered edit, plus a skip reason and an informational note."""
    s = _num(edit.get("srcStart"), 0.0)
    e = _edit_end(edit)
    fps = tl.fps
    if e is None and whole:
        e = math.inf
    if e is None:
        start, snapped = tl.locate(s, "start")
        if start is None or snapped:
            return [], "Its moment was removed by the cut.", None
        length = default_len if default_len is not None else 3.0
        f0 = int(round(start * fps))
        f1 = min(tl.total, f0 + max(1, int(round(length * fps))))
        return ([Window(f0, f1)] if f1 > f0 else []), (None if f1 > f0 else "It starts after the end."), None
    if e - s <= EPS:
        return [], "The end time must be after the start time.", None
    ivs = tl.span(s, e)
    if not ivs:
        return [], "Its moment was removed by the cut.", None
    wins = [Window(int(round(a * fps)), int(round(b * fps))) for a, b in ivs]
    wins = [w for w in wins if w.f1 > w.f0]
    if not wins:
        return [], "It is shorter than one frame after the cut.", None
    note = None
    if e != math.inf:
        kept_src = sum(max(0.0, min(e, p.src1) - max(s, p.src0)) for p in tl.pieces if not p.copy)
        if kept_src < (e - s) - 0.05:
            # An edit placed on the output timeline spans joins on purpose: both ends land on kept
            # material (or exactly on a join). Only warn when an end itself was cut away.
            src = [p for p in tl.pieces if not p.copy]
            start_kept = any(p.src0 - EPS <= s <= p.src1 + EPS for p in src)
            end_kept = any(p.src0 - EPS <= e <= p.src1 + EPS for p in src)
            if not (start_kept and end_kept):
                note = "Part of its range was removed by the cut."
    return wins, None, note


def _single(wins: list[Window]) -> Window:
    return Window(wins[0].f0, wins[0].f1)


@dataclass
class Plan:
    ctx: Ctx
    tl: Timeline
    edits: list[dict[str, Any]]
    resolved: list[dict[str, Any]] = field(default_factory=list)
    skipped: list[dict[str, Any]] = field(default_factory=list)
    notes: list[dict[str, Any]] = field(default_factory=list)


def face_fallback_note(reframe: str, crops: bool, edits: list[dict[str, Any]],
                       has_detector: bool | None = None) -> str | None:
    """A plan note when the plan asks for face framing but face detection does not work here."""
    why = None
    if has_detector is None:
        clf, why = inspect_media.face_detector()
        has_detector = clf is not None
    if has_detector:
        return None
    cause = ("OpenCV is installed but face detection is unavailable" if why and "installed but" in why
             else "face detection (OpenCV) is not installed")
    zooms = 0
    for e in edits:
        params = e.get("params") or {}
        anchor = params.get("anchor") if isinstance(params.get("anchor"), dict) else {}
        if e.get("kind") == "zoom" and params.get("face", not anchor):
            zooms += 1
    parts = (["the crop"] if reframe == "face" and crops else []) + \
        ([f"{zooms} punch-in{'s' if zooms != 1 else ''}"] if zooms else [])
    if not parts:
        return None
    verb = "uses" if len(parts) == 1 and zooms <= 1 else "use"
    return (f"Face framing is center only: {cause}, so {' and '.join(parts)} "
            f"{verb} a fixed center instead of the face. Fix it with: vibe-edit setup opencv --confirm")


def resolve(ctx: Ctx, edits: list[dict[str, Any]]) -> Plan:
    audio_start = float(ctx.info.get("audioStart") or 0)
    tl = build_timeline(ctx.doc, edits, ctx.rate, ctx.kept,
                        audio_start + float(ctx.info.get("audioDuration") or 0), audio_start)
    for track in (tl, tl.audio):
        if track:
            for p in track.pieces:
                p.media0, p.media1 = ctx.media_time(p.src0), ctx.media_time(p.src1)
    plan = Plan(ctx, tl, edits, skipped=list(tl.skipped), notes=list(tl.notes))
    src_fps = float(ctx.info.get("fps") or 0.0)
    if ctx.doc.get("fps") and src_fps and abs(src_fps - ctx.fps) > 0.01:
        plan.notes.append({"id": None, "note": (
            f"The plan renders at {ctx.fps:.3f} fps but the source is {src_fps:.3f} fps; "
            "frames will be repeated or dropped. Leave fps out to keep the source rate.")})
    face_note = face_fallback_note(ctx.reframe, _crop_geometry(ctx) is not None, edits)
    if face_note:
        plan.notes.append({"id": None, "note": face_note})
    skipped_ids = {s["id"] for s in plan.skipped}
    for e in edits:
        eid = e.get("id")
        if eid in skipped_ids:
            continue
        kind = e["kind"]
        if kind in ("move", "speed"):
            ivs = tl.span(_num(e.get("srcStart"), 0.0), _edit_end(e) or 0.0)
            if kind == "move":
                ivs = [(tl.sec(p.out0), tl.sec(p.out0 + p.frames)) for p in tl.pieces if p.moved == eid]
            plan.resolved.append({"id": eid, "kind": kind, "windows": [[round(a, 4), round(b, 4)] for a, b in ivs]})
            continue
        if kind == "transition":
            j = next((j for j in tl.joins if j.edit == eid), None)
            if j:
                at = tl.sec(tl.pieces[j.index + 1].out0)
                other = at + tl.sec(j.audio_offset or j.frames)
                plan.resolved.append({"id": eid, "kind": kind, "windows": [sorted([round(at, 4), round(other, 4)])]})
            continue
        if kind == "freeze" and (_edit_end(e) is not None or _default_length(ctx, e) <= 0):
            plan.skipped.append({"id": eid, "kind": kind, "reason": "Give a positive durationSec and omit srcEnd."})
            continue
        whole = kind in ("grade", "captions", "music", "audio_fx")
        track = tl.audio if tl.audio and kind in ("sfx", "audio_fx", "captions") else tl
        wins, reason, note = _window(ctx, track, e, _default_length(ctx, e), whole=whole)
        if kind == "freeze" and wins:
            w = wins[0]
            if any(r["kind"] == "freeze" and round(r["windows"][0][0] * tl.fps) < w.f1
                   and round(r["windows"][0][1] * tl.fps) > w.f0 for r in plan.resolved):
                reason = "Another freeze already covers part of this hold."
            if w.f0 + round(_default_length(ctx, e) * tl.fps) > tl.total:
                note = "The freeze stops at the end of the timeline."
        if reason:
            plan.skipped.append({"id": eid, "kind": kind, "reason": reason})
            continue
        if note:
            plan.notes.append({"id": eid, "note": note})
        plan.resolved.append({"id": eid, "kind": kind,
                              "windows": [[round(tl.sec(w.f0), 4), round(tl.sec(w.f1), 4)] for w in wins]})
    return plan


def _default_length(ctx: Ctx, edit: dict[str, Any]) -> float:
    params = edit.get("params") or {}
    if edit["kind"] == "freeze":
        return _num(params.get("durationSec"), 0.0)
    if params.get("durationSec") is not None:
        return max(0.1, _num(params.get("durationSec"), 3.0))
    kind = edit["kind"]
    path = params.get("path")
    if kind in ("overlay", "graphic", "sfx") and path and Path(str(path)).is_file():
        try:
            info = probe(Path(str(path)))
            dur = float(info.get("durationSec") or 0.0)
            if dur > 0.05 and not str(path).lower().endswith((".png", ".jpg", ".jpeg", ".webp", ".gif")):
                return max(0.1, dur - _num(params.get("inSec"), 0.0))
        except EngineError:
            pass
    return {"title": 3.0, "overlay": 4.0, "graphic": 3.0, "sfx": 1.0, "zoom": 2.0}.get(kind, 3.0)


# --------------------------------------------------------------------------- layers

def _grade_filter(ctx: Ctx, params: dict[str, Any]) -> str:
    parts: list[str] = []
    preset = params.get("preset")
    look = params.get("look") if isinstance(params.get("look"), dict) else {}
    if preset and preset not in color_grade.LOOK_PRESETS:
        raise EngineError(f"unknown grade preset {preset!r}")
    level = str(params.get("level") or "")
    if level and level not in color_grade.TIERS:
        raise EngineError(f"unknown grade level {level!r}")
    if level and color_grade.TIERS[level]:
        parts += _split_filters(color_grade.TIERS[level])
    merged: dict[str, Any] = {}
    if preset:
        merged.update(color_grade.LOOK_PRESETS[preset])
    merged.update(look or {})
    merged = color_grade.normalize_look(merged)
    if merged:
        digest = hashlib.sha256(json.dumps(merged, sort_keys=True).encode()).hexdigest()[:12]
        lut = ctx.cache / f"look-{digest}.cube"
        if not lut.is_file():
            color_grade.compile_look_lut(merged, lut, name=str(preset or "Vibe Edit Look"))
        parts.append(f"lut3d=file={color_grade.filter_path(lut)}:interp=tetrahedral")
    if params.get("lutPath"):
        staged = color_grade.prepare_lut(str(params["lutPath"]), ctx.cache / f"lut-{hashlib.sha1(str(params['lutPath']).encode()).hexdigest()[:10]}")
        parts.append(f"lut3d=file={color_grade.filter_path(staged)}:interp=tetrahedral")
    if not parts:
        raise EngineError("a grade needs a preset, look, LUT or level")
    return ",".join(parts)


def _split_filters(chain: str) -> list[str]:
    """Split a simple comma filter chain while keeping quoted arguments intact."""
    out, cur, quoted, escaped = [], "", False, False
    for ch in chain:
        if escaped:
            cur += ch
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            cur += ch
            continue
        if ch == "'":
            quoted = not quoted
        if ch == "," and not quoted:
            out.append(cur)
            cur = ""
        else:
            cur += ch
    if cur:
        out.append(cur)
    return out


def _with_enable(chain: str, enable: str | None) -> str:
    if not enable:
        return chain
    return ",".join(f"{f}:enable='{enable}'" if "=" in f else f"{f}=enable='{enable}'" for f in _split_filters(chain))


def _rounded_mask(ctx: Ctx, w: int, h: int, radius: float) -> Path:
    r = max(1, int(round(radius)))
    path = ctx.cache / f"mask-{w}x{h}-r{r}.png"
    if not path.is_file():
        expr = (f"255*clip({r}+0.5-hypot(max(max({r}-X\\,X-({w - 1}-{r}))\\,0)\\,"
                f"max(max({r}-Y\\,Y-({h - 1}-{r}))\\,0))\\,0\\,1)")
        ffmpeg(["-f", "lavfi", "-i", f"color=c=black:s={w}x{h}:d=0.04", "-vf", f"format=gray,geq=lum='{expr}'",
                "-frames:v", "1", str(path)])
    return path


IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff")


def _fit_panel(w: int, h: int, fit: str) -> str:
    if fit == "contain":
        return f"scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black"
    return f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}"


def _overlay_box(ctx: Ctx, params: dict[str, Any], src_w: int, src_h: int, default_mode: str) -> tuple[int, int, int, int, str]:
    W, H = ctx.width, ctx.height
    mode = str(params.get("mode") or default_mode)
    if mode == "full":
        return W, H, 0, 0, str(params.get("fit") or "cover")
    if mode in ("split_lr", "split_tb"):
        # Keep both panels even, also on canvases whose size is 2 mod 4.
        x, y = (W // 4 * 2, 0) if mode == "split_lr" else (0, H // 4 * 2)
        return W - x, H - y, x, y, str(params.get("fit") or "cover")
    scale = max(0.05, min(1.0, _num(params.get("scale"), 0.3)))
    ow = _even(W * scale)
    oh = _even(ow * src_h / max(1, src_w))
    if oh > H:
        oh = _even(H * 0.9)
        ow = _even(oh * src_w / max(1, src_h))
    margin = max(0.0, min(0.3, _num(params.get("margin"), 0.04)))
    mx, my = int(round(W * margin)), int(round(H * margin))
    pos = str(params.get("position") or "corner_br")
    if params.get("x") is not None or params.get("y") is not None or pos == "custom":
        x = int(round(_num(params.get("x"), 0.5) * W - (ow / 2 if params.get("centered") else 0)))
        y = int(round(_num(params.get("y"), 0.5) * H - (oh / 2 if params.get("centered") else 0)))
    else:
        x, y = {
            "corner_br": (W - ow - mx, H - oh - my), "corner_bl": (mx, H - oh - my),
            "corner_tr": (W - ow - mx, my), "corner_tl": (mx, my),
            "center": ((W - ow) // 2, (H - oh) // 2),
            "left": (mx, (H - oh) // 2), "right": (W - ow - mx, (H - oh) // 2),
        }.get(pos, (W - ow - mx, H - oh - my))
    return ow, oh, x, y, "cover"


INSET_CORNERS = ("corner_br", "corner_bl", "corner_tr", "corner_tl")


INSET_MIN_SCALE = 0.1


def inset_max_scale(ctx: Ctx, margin: float) -> float:
    """Largest inset scale whose box and margin fit inside the platform's safe rectangle."""
    W, H = ctx.width, ctx.height
    top, bottom, left, right = SAFE_ZONES[ctx.platform]
    extra = min(W, H) * max(0.0, min(0.3, margin))
    room_w = W - math.ceil(W * left) - math.ceil(W * right) - 2 * extra
    room_h = H - math.ceil(H * top) - math.ceil(H * bottom) - 2 * extra
    return max(0.0, min(room_w / W, room_h / H))


def _speaker_inset(ctx: Ctx, params: dict[str, Any]) -> tuple[int, int, int, int, float, str | None] | None:
    """Box for the speaker inset an overlay asks for: (w, h, x, y, corner radius px, note), or None.

    The whole speaker frame is scaled down, never cropped. The box and its margin sit inside the
    platform's safe rectangle together: a scale that does not fit is reduced to the largest that
    does (with a note), and a margin that leaves no room is refused with the largest scale allowed.
    Vertical video defaults to the top right corner so the inset stays clear of captions.
    """
    spec = params.get("speakerInset")
    if spec is None or spec is False:
        return None
    spec = spec if isinstance(spec, dict) else {}
    W, H = ctx.width, ctx.height
    margin = _num(spec.get("margin"), 0.0)
    scale = max(INSET_MIN_SCALE, min(0.6, _num(spec.get("scale"), 0.3)))
    most = inset_max_scale(ctx, margin)
    note = None
    if most < INSET_MIN_SCALE:
        raise EngineError(f"The speaker inset margin {margin:g} leaves no room inside the {ctx.platform} safe zone. "
                          "Use a smaller margin.")
    if scale > most + 1e-9:
        note = (f"Speaker inset scale {scale:g} does not fit inside the {ctx.platform} safe zone with margin "
                f"{margin:g}; used {math.floor(most * 100) / 100:g}, the largest that fits.")
        scale = most
    top, bottom, left, right = SAFE_ZONES[ctx.platform]
    extra = int(math.ceil(min(W, H) * max(0.0, min(0.3, margin))))
    iw, ih = int(W * scale) // 2 * 2, int(H * scale) // 2 * 2
    x0, x1 = math.ceil(W * left) + extra, W - math.ceil(W * right) - extra - iw
    y0, y1 = math.ceil(H * top) + extra, H - math.ceil(H * bottom) - extra - ih
    default = "corner_tr" if ctx.platform in VERTICAL_ZONES else "corner_br"
    pos = str(spec.get("position") or default)
    if pos not in INSET_CORNERS:
        pos = default
    x = x1 if pos.endswith("r") else x0
    y = y0 if pos in ("corner_tr", "corner_tl") else y1
    x, y = max(x0, min(max(x0, x1), x)), max(y0, min(max(y0, y1), y))
    radius = max(0.0, _num(spec.get("radius"), 0.08))
    r_px = radius * ih if radius <= 0.5 else radius
    return iw, ih, x, y, min(r_px, min(iw, ih) / 2), note


# Animated GIF and WebP open in their own demuxers: no -loop or -framerate, and they loop on request.
ANIMATED_FORMATS = {"gif", "webp_anim"}


def _animated_webp(path: Path) -> bool:
    """A WebP whose extended header sets the animation flag."""
    try:
        with open(path, "rb") as f:
            head = f.read(21)
    except OSError:
        return False
    return len(head) == 21 and head[:4] == b"RIFF" and head[8:16] == b"WEBPVP8X" and bool(head[20] & 0x02)


def _asset_dims(path: Path) -> tuple[int, int, bool, float, str]:
    info = probe(path)
    if not info["hasVideo"]:
        raise EngineError("the overlay file has no picture")
    fmt = str(((info.get("raw") or {}).get("format") or {}).get("format_name") or "")
    return int(info["width"]), int(info["height"]), bool(info["hasAudio"]), float(info.get("durationSec") or 0.0), fmt


def _graphic_asset(ctx: Ctx, params: dict[str, Any], frames: int) -> Path:
    path = params.get("path")
    if path:
        p = Path(str(path))
        if not p.is_file():
            raise EngineError(f"graphic file not found: {p.name}")
        return p
    dur = frames / ctx.fps
    if params.get("htmlPath"):
        html = Path(str(params["htmlPath"]))
        if not html.is_file():
            raise EngineError(f"graphic page not found: {html.name}")
        key = hashlib.sha1(f"{html.resolve()}|{html.stat().st_mtime_ns}|{ctx.width}x{ctx.height}|{dur:.3f}".encode()).hexdigest()[:14]
        out = ctx.cache / f"html-{key}.mov"
        if not out.is_file():
            motion_render.render_html_graphic(html, out, width=ctx.width, height=ctx.height, fps=ctx.fps,
                                              duration_sec=dur, alpha=True)
        return out
    text = str(params.get("text") or "").strip()
    if not text:
        raise EngineError("a graphic needs a plate file, an HTML page or text")
    scene = {"id": "g", "text": text, "subtext": str(params.get("subtext") or "")}
    style = params.get("style") if isinstance(params.get("style"), dict) else {}
    key = hashlib.sha1(json.dumps([scene, style, ctx.width, ctx.height, frames], sort_keys=True).encode()).hexdigest()[:14]
    out = ctx.cache / f"card-{key}.mov"
    if not out.is_file():
        motion_render.canvas_card(scene, style, ctx.width, ctx.height, ctx.fps, frames, out, alpha=True)
    return out


def _text_rect(x: float, y: float, text: str, size: float, pad: float) -> tuple[float, float, float, float]:
    """Estimated box of one drawtext line at (x, y), with its padding: (x, y, w, h) in pixels."""
    w, h = len(text) * size * CHAR_WIDTH, size * 1.2
    return x - pad, y - pad, w + 2 * pad, h + 2 * pad


def _title_chain(ctx: Ctx, params: dict[str, Any], frames: int, label: str,
                 rects: list[tuple[str, tuple[float, float, float, float]]] | None = None) -> str:
    """Filter chain for a title. ``rects`` collects the box of each drawn line (title, subtitle) for QA."""
    W, H = ctx.width, ctx.height
    rects = rects if rects is not None else []
    style = str(params.get("style") or "lower_third")
    top, bottom, left, right = SAFE_ZONES[ctx.platform]
    font = motion_render._font()
    fontpart = f"fontfile='{_esc(font)}':" if font else ""
    ink = _hex(params.get("color"), "#F4F1EA")
    accent = _hex(params.get("accent"), "#7CE0B5")
    bg = _hex(params.get("bg"), "#0E1116")
    dur = frames / ctx.fps
    fade = max(0.0, min(dur / 3.0, _num(params.get("fadeSec"), 0.25)))
    text = str(params.get("text") or "").strip()
    sub = str(params.get("subtext") or "").strip()
    if not text:
        raise EngineError("a title needs text")
    files = []
    for key, value in (("t", text), ("s", sub)):
        f = ctx.tmp / f"{label}_{key}.txt"
        f.write_text(value)
        files.append(f)
    parts = [f"color=c=black@0.0:s={W}x{H}:r={_rate_str(ctx.rate)}:d={dur + 1.0 / ctx.fps:.6f}",
             f"trim=end_frame={frames}", "format=rgba"]
    portrait = H > W
    if style == "card":
        size = int(_num(params.get("fontSize"), (W * 0.085) if portrait else (H * 0.10)))
        parts.append(f"drawbox=x=0:y=0:w={W}:h={H}:color=0x{bg}@1.0:t=fill:replace=1")
        parts.append(f"drawtext={fontpart}textfile='{_esc(files[0])}':fontcolor=0x{accent}:fontsize={size}:"
                     f"x=(w-text_w)/2:y=(h-text_h)/2-{size * 0.35:.0f}")
        tw = len(text) * size * CHAR_WIDTH
        rects.append(("title", _text_rect((W - tw) / 2, (H - size * 1.2) / 2 - size * 0.35, text, size, 0)))
        if sub:
            parts.append(f"drawtext={fontpart}textfile='{_esc(files[1])}':fontcolor=0x{ink}:fontsize={int(size * 0.42)}:"
                         f"x=(w-text_w)/2:y=(h/2)+{size * 0.55:.0f}")
            ss = int(size * 0.42)
            rects.append(("subtitle", _text_rect((W - len(sub) * ss * CHAR_WIDTH) / 2, H / 2 + size * 0.55, sub, ss, 0)))
    else:
        size = int(_num(params.get("fontSize"), (W * 0.055) if portrait else (H * 0.05)))
        pad = max(6, int(size * 0.35))
        x = int(W * left) + pad
        # The padded box of the last line ends on the safe zone's bottom edge.
        sub_pad = max(4, pad // 2)
        depth = (size * 1.45 + int(size * 0.62) * 1.2 + sub_pad) if sub else (size * 1.2 + pad)
        base_y = int(H * (1.0 - bottom)) - int(math.ceil(depth))
        anchor = str(params.get("position") or "left")
        x_expr = str(x) if anchor == "left" else "(w-text_w)/2" if anchor == "center" else f"w-text_w-{int(W * right) + pad}"
        parts.append(f"drawtext={fontpart}textfile='{_esc(files[0])}':fontcolor=0x{ink}:fontsize={size}:"
                     f"x={x_expr}:y={base_y}:box=1:boxcolor=0x{bg}@0.86:boxborderw={pad}")
        bar = max(4, size // 6) if anchor == "left" else 0
        if anchor == "left":
            parts.append(f"drawbox=x={max(0, x - pad - max(4, size // 6))}:y={base_y - pad}:w={max(4, size // 6)}:"
                         f"h={size + 2 * pad}:color=0x{accent}@1.0:t=fill:replace=1")

        def line_x(text_px: float, line_pad: float) -> float:
            if anchor == "left":
                return x
            if anchor == "center":
                return (W - text_px) / 2
            return W - text_px - (int(W * right) + pad)

        tx, ty, tw, th = _text_rect(line_x(len(text) * size * CHAR_WIDTH, pad), base_y, text, size, pad)
        rects.append(("title", (tx - bar, ty, tw + bar, th)))
        if sub:
            parts.append(f"drawtext={fontpart}textfile='{_esc(files[1])}':fontcolor=0x{accent}:fontsize={int(size * 0.62)}:"
                         f"x={x_expr}:y={base_y + int(size * 1.45)}:box=1:boxcolor=0x{bg}@0.86:boxborderw={max(4, pad // 2)}")
            ss, sp = int(size * 0.62), max(4, pad // 2)
            rects.append(("subtitle", _text_rect(line_x(len(sub) * ss * CHAR_WIDTH, sp), base_y + int(size * 1.45),
                                                 sub, ss, sp)))
    if fade > 0:
        parts.append(f"fade=t=in:st=0:d={fade:.3f}:alpha=1,fade=t=out:st={max(0.0, dur - fade):.3f}:d={fade:.3f}:alpha=1")
    return ",".join(parts)


CAPTION_REF_PX = 1080.0  # caption sizes are given for a frame whose short side is this many pixels


def caption_px_scale(width: int, height: int) -> float:
    """Output pixels per caption-size pixel: the frame's short side over 1080."""
    short = min(int(width or 0), int(height or 0))
    return short / CAPTION_REF_PX if short > 0 else 1.0


def _caption_style(ctx: Ctx, params: dict[str, Any]) -> dict[str, Any]:
    """Caption look and layout. Portrait defaults: one centered line of 1 to 4 words, about 18
    characters, 5% of the frame width tall, white with a subtle stroke and a soft shadow."""
    style = dict(params.get("style") or {}) if isinstance(params.get("style"), dict) else {}
    style.update({k: v for k, v in params.items() if k != "style"})
    portrait = ctx.height > ctx.width
    # Explicit size, outline and shadow are pixels of a 1080p frame: 1080 wide for vertical, 1080 tall for
    # landscape. One number gives the same look on a 1080 or 4K mix and in previews.
    ref = caption_px_scale(ctx.width, ctx.height)
    size = int(_num(style.get("size"), 0) * ref) or int(ctx.width * 0.05 if portrait else ctx.height * 0.055)
    platform = str(style.get("platform") or style.get("safeZone") or ctx.platform)
    if platform not in SAFE_ZONES:
        platform = ctx.platform
    return {
        "font": str(style.get("font") or "Arial"),
        "size": size,
        "bold": str(style.get("weight") or ("bold" if portrait else "regular")) == "bold",
        "color": _hex(style.get("color"), "#FFFFFF"),
        "highlight": _hex(style.get("highlightColor"), "#72DFA5"),
        "outlineColor": _hex(style.get("outlineColor"), "#000000"),
        "outline": max(0.0, _num(style.get("outline"), 0.0) * ref if style.get("outline") is not None
                       else round(size * 0.045, 1)),
        "shadow": max(0.0, _num(style.get("shadow"), 0.0) * ref if style.get("shadow") is not None
                      else round(size * 0.04, 1)),
        "blur": max(0.0, _num(style.get("blur"), round(size * 0.025, 1))),
        "box": bool(style.get("box", False)),
        "boxColor": _hex(style.get("boxColor"), "#000000"),
        "position": str(style.get("position") or "bottom"),
        "maxChars": int(max(8, _num(style.get("maxChars"), 18 if portrait else 32))),
        "maxLines": int(max(1, min(4, _num(style.get("maxLines"), 1 if portrait else 2)))),
        "maxWords": int(max(1, _num(style.get("maxWords"), 4 if portrait else 12))),
        "wordHighlight": bool(style.get("highlightWords", style.get("wordHighlight", False))),
        "uppercase": bool(style.get("uppercase", False)),
        "platform": platform,
        # Fractions of the frame width: a shift of the caption center, and a side margin that
        # replaces the safe zone's own (both keep lines inside the frame).
        "offsetX": max(-0.3, min(0.3, _num(style.get("offsetX"), 0.0))),
        "offsetY": max(-1.0, min(1.0, _num(style.get("offsetY"), 0.0))),
        "firstCueAtZero": bool(style.get("firstCueAtZero", False)),
        "sideMargin": None if style.get("sideMargin") is None else max(0.0, min(0.4, _num(style.get("sideMargin"), 0.0))),
        # Word starts move onto the spoken onset; offsetSec then shifts every word by hand.
        "snapOnsets": bool(style.get("snapOnsets", True)),
        "offsetSec": max(-0.5, min(0.5, _num(style.get("offsetSec"), 0.0))),
        "holdSec": max(0.0, min(1.0, _num(style.get("holdSec"), 0.25))),
    }


CHAR_WIDTH = 0.56  # average glyph width of a bold sans face, in font sizes


def caption_lane(ctx: Ctx, style: dict[str, Any]) -> tuple[int, int, int]:
    """Left and right margins (px) and the line width in characters that fits between them."""
    W = ctx.width
    _, _, left, right = SAFE_ZONES.get(style["platform"], SAFE_ZONES[ctx.platform])
    side_l = side_r = style["sideMargin"] if style["sideMargin"] is not None else max(left, right)
    shift = style["offsetX"]
    ml = int(round(W * max(0.0, side_l + shift)))
    mr = int(round(W * max(0.0, side_r - shift)))
    lane = max(1, W - ml - mr)
    fits = max(6, int(lane / max(1.0, style["size"] * CHAR_WIDTH)))
    return ml, mr, fits


def offset_words(words: list[dict[str, Any]], offset: float) -> list[dict[str, Any]]:
    """Shift word starts by offset seconds, never past the word end or the next word start."""
    if not offset:
        return words
    out = []
    for i, w in enumerate(words):
        nxt = words[i + 1]["start"] if i + 1 < len(words) else math.inf
        start = min(w["start"] + offset, w["end"] - 0.04, nxt - 0.02) if offset > 0 else max(0.0, w["start"] + offset)
        out.append({**w, "start": max(start, out[-1]["start"] + 0.02 if out else 0.0)})
    return out


def build_cues(words: list[dict[str, Any]], max_chars: int = 32, max_lines: int = 2,
               max_sec: float = 3.0, pause: float = 0.6, *, max_words: int | None = None,
               joins: list[float] | None = None, hold: float = 0.25,
               first_cue_at_zero: bool = False, fps: float = 30.0) -> list[dict[str, Any]]:
    """Group output words into caption cues of at most max_lines lines of max_chars.

    A cue never holds more than max_words words, never leaves one word alone on a line it
    broke for length, never holds words from both sides of a cut join, and never stays on screen
    past the next join. Cues timed to start together take turns, each from its own frame at fps.
    """
    marks = sorted(joins or [])
    cues: list[dict[str, Any]] = []
    cur: list[dict[str, Any]] = []
    lines: list[str] = []
    counts: list[int] = []  # words per line; a word may contain spaces ("New York")
    limit = max_words if max_words and max_words > 0 else math.inf

    def flush(natural: bool) -> None:
        nonlocal cur, lines, counts
        if cur:
            cues.append({"start": cur[0]["start"], "end": cur[-1]["end"], "words": cur, "lines": lines,
                         "counts": counts, "natural": natural})
        cur, lines, counts = [], [], []

    for w in words:
        text = w["word"]
        last = cur[-1]["word"].rstrip()[-1:] if cur else ""
        # A join between the last word and this one ends the cue (a natural break: no widow fix across it).
        crosses = bool(cur) and any(cur[-1]["start"] + 1e-6 < j <= w["start"] + 1e-6 for j in marks)
        if cur and (w["start"] - cur[-1]["end"] > pause or w["end"] - cur[0]["start"] > max_sec
                    or (last and last in ".?!") or crosses):
            flush(True)
        if cur and len(cur) >= limit:
            flush(False)
        if not lines:
            lines, counts = [text], [1]
        elif len(lines[-1]) + 1 + len(text) <= max_chars:
            lines[-1] += " " + text
            counts[-1] += 1
        elif len(lines) < max_lines:
            lines.append(text)
            counts.append(1)
        else:
            flush(False)
            lines, counts = [text], [1]
        cur.append(w)
    flush(True)
    _no_widows(cues, max_chars, limit)
    if cues and first_cue_at_zero:
        cues[0]["start"] = 0.0
    _take_turns(cues, marks, fps, max_chars, max_lines)
    for i, c in enumerate(cues):
        nxt = cues[i + 1]["start"] if i + 1 < len(cues) else math.inf
        cut = next((j for j in marks if j >= c["end"] - 1e-6), math.inf)
        c["end"] = max(c["end"], min(nxt, c["end"] + hold, cut))
        if c["end"] <= c["start"]:
            c["end"] = min(nxt, c["start"] + 1.0 / fps)  # moved past its own words: show it for a frame
        # A next cue whose first word starts before this one's last word ends takes over at its start,
        # so two caption lines never share a frame.
        c["end"] = min(c["end"], nxt)
    return cues


def _take_turns(cues: list[dict[str, Any]], marks: list[float], fps: float, max_chars: int, max_lines: int) -> None:
    """Cues timed to start together show one after another in their order, each from a later frame.

    The first keeps its start. The group is spoken until its last word ends, so no cue in it ends before the
    one shown ahead of it. Each next one starts where the one before it ends, or halfway through its own
    words if that comes first, and never before the frame after the previous start. When the frames before
    the next cue or join are fewer than the cues, the last ones share one cue so none is dropped or overlapped.
    """
    i = 0
    while i < len(cues):
        j = i + 1
        while j < len(cues) and cues[j]["start"] <= cues[i]["start"] + 1e-6:
            j += 1
        if j - i > 1:
            s = cues[i]["start"]
            stop = min([m for m in marks if m > s + 1e-6] + ([cues[j]["start"]] if j < len(cues) else []),
                       default=math.inf)
            f0 = round(s * fps)
            room = round(stop * fps) - f0 if stop < math.inf else j - i
            keep = max(1, min(j - i, room))
            if keep < j - i:
                head = cues[i + keep - 1]
                for extra in cues[i + keep:j]:
                    ws = head["words"] + extra["words"]
                    lined = _relines(ws, max_chars, max_lines)
                    lines, counts = lined if lined else (head["lines"] + extra["lines"], head["counts"] + extra["counts"])
                    head.update(words=ws, lines=lines, counts=counts, end=max(head["end"], extra["end"]))
                del cues[i + keep:j]
                j = i + keep
            last = f0
            for k in range(i + 1, j):
                prev, cue = cues[k - 1], cues[k]
                cue["end"] = max(cue["end"], prev["end"])
                want = min(prev["end"], (prev["start"] + cue["end"]) / 2.0)
                hi = round(stop * fps) - (j - k) if stop < math.inf else math.inf
                f = min(max(round(want * fps), last + 1), hi)
                cue["start"] = want if round(want * fps) == f else f / fps
                last = f
        i = j


def _relines(words: list[dict[str, Any]], max_chars: int, max_lines: int) -> tuple[list[str], list[int]] | None:
    lines: list[str] = []
    counts: list[int] = []
    for w in words:
        if lines and len(lines[-1]) + 1 + len(w["word"]) <= max_chars:
            lines[-1] += " " + w["word"]
            counts[-1] += 1
        elif len(lines) < max_lines:
            lines.append(w["word"])
            counts.append(1)
        else:
            return None
    return lines, counts


def _no_widows(cues: list[dict[str, Any]], max_chars: int, max_words: float) -> None:
    """Join the last two words where a break for length or word count would strand one."""
    for i in range(1, len(cues)):
        prev, cue = cues[i - 1], cues[i]
        if len(cue["words"]) != 1 or prev.get("natural") or len(prev["words"]) < 3:
            continue
        moved = [prev["words"][-1], *cue["words"]]
        kept = prev["words"][:-1]
        a = _relines(kept, max_chars, len(prev["lines"]))
        b = _relines(moved, max_chars, max(1, len(cue["lines"])))
        if a and b and len(moved) <= max_words:
            prev.update(words=kept, lines=a[0], counts=a[1], end=kept[-1]["end"])
            cue.update(words=moved, lines=b[0], counts=b[1], start=moved[0]["start"])
    for cue in cues:
        counts = cue["counts"]
        if len(counts) > 1 and counts[-1] == 1 and counts[-2] > 1:
            # A multi-line cue may not end on a one-word line: move one word down.
            words = cue["words"]
            split = sum(counts[:-2])
            head, tail = words[:split + counts[-2] - 1], words[split + counts[-2] - 1:]
            fixed = _relines(head, max_chars, len(counts) - 1)
            last = " ".join(w["word"] for w in tail)
            if fixed and len(last) <= max_chars:
                cue["lines"], cue["counts"] = [*fixed[0], last], [*fixed[1], len(tail)]


def _ass_time(t: float) -> str:
    cs = max(0, int(round(t * 100)))
    return f"{cs // 360000}:{cs // 6000 % 60:02d}:{cs // 100 % 60:02d}.{cs % 100:02d}"


def _frame_time(t: float, fps: float) -> float:
    """Show an event from the frame nearest t: half a frame early, so rounding never skips that frame."""
    return max(0.0, (round(t * fps) - 0.5) / fps)


def _ass_text(text: str) -> str:
    return text.replace("\\", "/").replace("{", "(").replace("}", ")")


def write_ass(ctx: Ctx, cues: list[dict[str, Any]], style: dict[str, Any], out: Path, shift: float = 0.0,
              limit: float = math.inf, boxes: list[dict[str, Any]] | None = None) -> int:
    """Write the caption track. ``boxes`` collects each cue's text box (normalized) for the QA layout file."""
    W, H = ctx.width, ctx.height
    top, bottom, _, _ = SAFE_ZONES.get(style["platform"], SAFE_ZONES[ctx.platform])
    # Round margins up so the text never sits a pixel past the zone the QA check measures.
    align, margin_v = {"top": (8, math.ceil(H * top)), "middle": (5, 0)}.get(style["position"], (2, math.ceil(H * bottom)))
    ml, mr, _ = caption_lane(ctx, style)
    fps = ctx.fps

    def col(hexv: str, alpha: int = 0) -> str:
        return f"&H{alpha:02X}{hexv[4:6]}{hexv[2:4]}{hexv[0:2]}"

    border = 3 if style["box"] else 1
    back = col(style["boxColor"], 0x40) if style["box"] else col("000000", 0x80)
    header = (
        "[Script Info]\nScriptType: v4.00+\n"
        f"PlayResX: {W}\nPlayResY: {H}\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, "
        "Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, "
        "MarginR, MarginV, Encoding\n"
        f"Style: Cap,{style['font']},{style['size']},{col(style['color'])},{col(style['highlight'])},"
        f"{col(style['outlineColor'])},{back},{-1 if style['bold'] else 0},0,0,0,100,100,0,0,{border},"
        f"{style['outline']:.1f},{style['shadow']:.1f},{align},{ml},{mr},{margin_v},1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    soft = f"{{\\blur{style['blur']:.1f}}}" if style.get("blur") and not style["box"] else ""
    events = []

    def fmt(word: str) -> str:
        return _ass_text(word.upper() if style["uppercase"] else word)

    def position(cue: dict[str, Any], a: float, b: float) -> str:
        size = style["size"]
        n = max(1, len(cue["lines"]))
        widest = max(len(line) for line in cue["lines"]) if cue["lines"] else 0
        w = min(W - ml - mr, widest * size * CHAR_WIDTH) + 2 * style["outline"]
        h = n * size * 1.2 + 2 * style["outline"]
        cx = ml + (W - ml - mr) / 2.0
        y = {8: margin_v, 5: (H - h) / 2.0}.get(align, H - margin_v - h)
        tag = ""
        if style["offsetY"]:
            y = max(math.ceil(H * top), min(H - math.ceil(H * bottom) - h, y + H * style["offsetY"]))
            tag = f"{{\\an5\\pos({cx:.2f},{y + h / 2:.2f})}}"
        if boxes is not None:
            boxes.append({"id": f"caption {len(boxes) + 1}", "kind": "caption", "startSec": round(a, 3),
                          "endSec": round(b, 3), "x": round((cx - w / 2) / W, 4), "y": round(y / H, 4),
                          "w": round(w / W, 4), "h": round(h / H, 4)})
        return tag

    for ci, cue in enumerate(cues):
        end = min(cue["end"], limit)
        if ci + 1 < len(cues) and cue["start"] < cues[ci + 1]["start"] < end:
            end = cues[ci + 1]["start"]  # end exactly where the next cue starts, after the same rounding
        a, b = cue["start"] - shift, end - shift
        if b <= 0 or a >= limit - shift:
            continue
        a, b = _frame_time(a, fps), _frame_time(b, fps)
        if b <= a:
            continue
        prefix = position(cue, a, b) + soft
        words = cue["words"]
        if not style["wordHighlight"] or cue["start"] < words[0]["start"]:
            text = "\\N".join(fmt(line) for line in cue["lines"])
            until = min(b, _frame_time(words[0]["start"] - shift, fps)) if style["wordHighlight"] else b
            if until > a:
                events.append(f"Dialogue: 0,{_ass_time(a)},{_ass_time(until)},Cap,,0,0,0,,{prefix}{text}")
            if not style["wordHighlight"]:
                continue
        per_line: list[list[int]] = []
        idx = 0
        for li, line in enumerate(cue["lines"]):
            counts = cue.get("counts")
            count = counts[li] if counts and li < len(counts) else len(line.split(" "))
            per_line.append(list(range(idx, idx + count)))
            idx += count
        for k, w in enumerate(words):
            ws = max(w["start"], cue["start"]) - shift
            we = (words[k + 1]["start"] if k + 1 < len(words) else end) - shift
            if we <= 0 or ws >= limit - shift:
                continue
            ws, we = _frame_time(ws, fps), _frame_time(we, fps)
            if we <= ws:
                continue
            rendered = []
            for line in per_line:
                parts = []
                for j in line:
                    token = fmt(words[j]["word"]) if j < len(words) else ""
                    parts.append(f"{{\\1c{col(style['highlight'])}&}}{token}{{\\1c{col(style['color'])}&}}" if j == k else token)
                rendered.append(" ".join(parts))
            line_text = "\\N".join(rendered)
            events.append(f"Dialogue: 0,{_ass_time(ws)},{_ass_time(we)},Cap,,0,0,0,,{prefix}{line_text}")
    out.write_text(header + "\n".join(events) + "\n", encoding="utf-8")
    return len(events)


def _hard_joins(tl: Timeline) -> list[float]:
    """Output seconds of every join between pieces that do not continue the same take."""
    return [tl.sec((tl.audio or tl).pieces[j.index + 1].out0) for j in tl.joins if not j.seamless]


def _piece_at(tl: Timeline, t: float) -> Piece | None:
    for p in tl.pieces:
        if tl.sec(p.out0) - EPS <= t < tl.sec(p.out0 + p.frames) - EPS:
            return p
    return None


def caption_words(ctx: Ctx, tl: Timeline, style: dict[str, Any], s: float = 0.0,
                  e: float = math.inf) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Output-time caption words on the spoken onsets, plus a timing report against the sound.

    A word an edit cut into whose kept part holds no sound is left out (it was not heard). Words
    that play whole always stay, and timings stay as transcribed when the sound gives no reliable
    split between speech and quiet.
    """
    tl = getattr(tl, "audio", None) or tl
    words = tl.words(ctx.words, s, e)
    if not words or not ctx.info.get("hasAudio"):
        return offset_words(words, style["offsetSec"]), None
    try:
        env = captions.envelope_for(ctx.media, ctx.cache)
    except (EngineError, OSError, ValueError) as exc:
        log(f"caption timing skipped: {exc}")
        return offset_words(words, style["offsetSec"]), None
    pieces = [_piece_at(tl, w["start"] + 1e-4) for w in words]

    def to_media(p: Piece, t: float) -> float:
        dt = t - tl.sec(p.out0)
        return p.media0 + (p.source_elapsed(dt) if getattr(p, "ramp", 0) else dt * p.speed)

    def to_out(p: Piece, m: float) -> float:
        dt = m - p.media0
        return tl.sec(p.out0) + (p.elapsed(dt) if getattr(p, "ramp", 0) else dt / p.speed)

    media_words = []
    for w, p in zip(words, pieces):
        if p is None:
            media_words.append(None)
            continue
        media_words.append({**w, "start": to_media(p, w["start"]), "end": to_media(p, w["end"])})
    heard: list[dict[str, Any]] = []
    checked: list[dict[str, Any]] = []
    prev: tuple[Piece, float] | None = None
    for w, p, m in zip(words, pieces, media_words):
        if p is None or m is None:
            heard.append(w)
            checked.append({"transcriptStart": w["start"], "onset": None})
            continue
        if (w.get("clipped") and env.reliable and not env.any_sound(m["start"], m["end"])
                and (m["end"] - m["start"]) < 0.25):
            continue
        prev_end = prev[1] if prev and prev[0] is p else p.media0
        lo, hi = max(p.media0, prev_end - 0.03), p.media1
        onset = captions.find_onset(env, m["start"], m["end"], lo, hi)
        start = m["start"] if onset is None or not style["snapOnsets"] else min(onset, m["end"] - captions.MIN_WORD_SEC)
        prev = (p, m["end"])
        heard.append({**w, "start": to_out(p, start)})
        checked.append({"transcriptStart": w["start"], "onset": to_out(p, onset) if onset is not None else None})
    for i in range(1, len(heard)):
        if heard[i]["start"] < heard[i - 1]["start"] + 0.02:
            heard[i]["start"] = min(heard[i]["end"] - 0.01, heard[i - 1]["start"] + 0.02)
    final = offset_words(heard, style["offsetSec"])
    for check, word in zip(checked, final):
        check.update(start=word["start"], end=word["end"])
    timing = captions.timing_report(env, checked) if checked else None
    return final, timing


def _speech_runs(words: list[dict[str, Any]], min_gap: float) -> list[tuple[float, float]]:
    runs: list[list[float]] = []
    for w in sorted(words, key=lambda x: x["start"]):
        if runs and w["start"] - runs[-1][1] < min_gap:
            runs[-1][1] = max(runs[-1][1], w["end"])
        else:
            runs.append([w["start"], w["end"]])
    return [(a, b) for a, b in runs]


def write_envelope(path: Path, duration: float, runs: list[tuple[float, float]], depth_db: float,
                   attack: float, release: float, rate: int = 1000) -> None:
    """Gain envelope for the music bed: 1.0 in gaps, the duck depth under speech, linear ramps."""
    n = max(1, int(math.ceil(duration * rate)) + 1)
    depth = _db(depth_db)
    gain = [1.0] * n
    for s, e in runs:
        a0, a1 = s - attack, s
        r0, r1 = e, e + release
        lo, hi = max(0, int(math.floor(a0 * rate))), min(n, int(math.ceil(r1 * rate)) + 1)
        for i in range(lo, hi):
            t = i / rate
            if t < a1:
                v = 1.0 - (1.0 - depth) * ((t - a0) / max(1e-6, attack))
            elif t <= r0:
                v = depth
            else:
                v = depth + (1.0 - depth) * ((t - r0) / max(1e-6, release))
            gain[i] = min(gain[i], max(depth, min(1.0, v)))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(b"".join(struct.pack("<h", int(round(g * 32767))) for g in gain))


# --------------------------------------------------------------------------- render

FEATURE_FOR_FILTER = {"ass": "Captions", "subtitles": "Captions", "drawtext": "Titles and text graphics"}


def _ffmpeg_with_fallback(build: Any) -> None:
    """Run the render. ffmpeg() itself runs it once more on the software encoder when a hardware encoder refuses."""
    try:
        ffmpeg(build(True))
    except EngineError as exc:
        name = missing_filter(str(exc))
        if name:
            # A missing filter is not an encoder problem: the software encoder cannot help.
            raise EngineError(filter_message(name, FEATURE_FOR_FILTER.get(name, "This edit"))) from exc
        raise


def render_plan(doc: dict[str, Any], out: Path, *, source: Path | None = None, wav: Path | None = None,
                range_sec: tuple[float, float] | None = None, preview_height: int | None = None,
                include_proposed: bool = False, cache: Path | None = None, force: tuple[str, ...] = (),
                exclude: tuple[str, ...] = (), quiet: bool = False, layout_out: Path | None = None,
                target_lufs: float | None = None, analysis_cache: Path | None = None) -> dict[str, Any]:
    """Render the plan in one pass. With target_lufs, the encoded mix is measured and corrected to it."""
    with tempfile.TemporaryDirectory(prefix="vibe-compose-") as tmpd:
        tmp = Path(tmpd)
        ctx = make_ctx(doc, source, cache, tmp, preview_height)
        if analysis_cache:
            analysis_cache.mkdir(parents=True, exist_ok=True)
            ctx.analysis_cache = analysis_cache
        _guard_outputs(ctx, out, wav)
        edits = active_edits(doc, include_proposed, force, exclude)
        plan = resolve(ctx, edits)
        if not quiet:
            progress(10, f"Planned {len(plan.resolved)} edits on {len(plan.tl.pieces)} pieces")
        return _render(plan, out, wav, range_sec, quiet, layout_out, target_lufs)


def _measure_mix(g: Graph, label: str, script: Path, graph_flag: str) -> tuple[float, float]:
    """Run just the sound branches. No video stream is mapped or decoded."""
    meter = f"[{label}]loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json[meter]"
    script.write_text(";\n".join([*g.audio, meter]))
    args = [arg for inp in g.inputs for arg in inp]
    proc = ffmpeg([*args, graph_flag, str(script), "-map", "[meter]", "-f", "null", "-"])
    match = re.search(r'\{[^{}]*"input_i"[^{}]*\}', proc.stderr or "")
    if not match:
        raise EngineError("Could not measure the audio mix. Check the audio tracks and try again.")
    data = json.loads(match.group())
    return float(data["input_i"]), float(data["input_tp"])


def _loudness_report(out: Path, target: float, before: float, gain: float, passes: int) -> dict[str, Any]:
    """Verify the actual AAC without feeding it back to the encoder."""
    m = measure_loudness(out)
    if not math.isfinite(m["integratedLufs"]):
        peak = _level(out)["peakDb"]
        silent = peak is None or peak <= -70.0
        tp = m["truePeakDbtp"]
        return {"targetLufs": target, "integratedLufs": None,
                "truePeakDbtp": round(tp, 2) if math.isfinite(tp) else None, "beforeLufs": None,
                "gainDb": 0.0, "passes": 0, "passed": silent,
                "unavailableReason": ("the mix is silent, so there is no loudness to correct" if silent else
                                      "the mix is too short to measure integrated loudness")}
    return {"targetLufs": target, "integratedLufs": round(m["integratedLufs"], 2),
            "truePeakDbtp": round(m["truePeakDbtp"], 2), "beforeLufs": round(before, 2) if math.isfinite(before) else None,
            "gainDb": round(gain, 2), "passes": passes,
            "passed": abs(m["integratedLufs"] - target) <= 1.0 and m["truePeakDbtp"] <= -1.0}


def _regain(out: Path, wav: Path | None, gain: float, tmp: Path) -> None:
    """Apply one more gain and the true-peak limiter to the sound. The picture is copied as encoded."""
    af = f"volume={gain:.3f}dB,{FINAL_TP_LIMIT}"
    fixed = tmp / f"regain{out.suffix}"
    ffmpeg(["-i", str(out), "-map", "0:v:0?", "-map", "0:a:0", "-c:v", "copy", "-af", af, "-ar", str(SR),
            *audio_encoder_args("320k"), "-movflags", "+faststart", str(fixed)])
    fixed.replace(out)
    if wav and wav.is_file():
        stem = tmp / "regain.wav"
        ffmpeg(["-i", str(wav), "-af", af, "-c:a", "pcm_s24le", "-ar", str(SR), str(stem)])
        stem.replace(wav)


def _guard_outputs(ctx: Ctx, *paths: Path | None) -> None:
    src = ctx.media.resolve()
    for p in paths:
        if p is not None and p.resolve() == src:
            raise EngineError("the output would overwrite the source file")


def _included(tl: Timeline, range_frames: tuple[int, int] | None) -> list[int]:
    if not range_frames:
        return list(range(len(tl.pieces)))
    a, b = range_frames
    idx = [i for i, p in enumerate(tl.pieces) if p.out0 < b and p.out0 + p.frames > a]
    # Read both sides so a preview starting in a lead or tail has the right sound.
    if idx and tl.audio:
        while idx[0] and tl.joins[idx[0] - 1].audio_offset:
            idx.insert(0, idx[0] - 1)
        while idx[-1] < len(tl.joins) and tl.joins[idx[-1]].audio_offset:
            idx.append(idx[-1] + 1)
    return idx


def _copy_picture(plan: Plan) -> bool:
    """Only an unchanged, full-length H.264 master on the exact output frame grid can pass through."""
    ctx, tl = plan.ctx, plan.tl
    info = ctx.info
    if (ctx.doc.get("media") != "master" or info["videoCodec"] != "h264" or info["pixFmt"] != "yuv420p"
            or (info["width"], info["height"]) != (ctx.width, ctx.height) or info["videoStart"] != 0
            or any(e["kind"] not in ("audio_fx", "music", "sfx") for e in plan.edits)):
        return False
    for piece in tl.pieces:
        if (abs(piece.media0 - tl.sec(piece.out0)) > EPS
                or abs(piece.media1 - tl.sec(piece.out0 + piece.frames)) > EPS):
            return False
    stream = next(s for s in info["raw"]["streams"] if s["codec_type"] == "video")
    if (stream.get("sample_aspect_ratio", "1:1") != "1:1" or stream.get("side_data_list")
            or stream.get("nb_frames") != str(tl.total) or not stream.get("time_base")):
        return False
    # Nominal and average rates alone cannot rule out variable-frame-rate media.
    ticks = 1 / (Fraction(stream["time_base"]) * ctx.rate)
    if ticks.denominator != 1:
        return False
    packets = common.run([common.FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "packet=pts,duration", "-of", "csv=p=0", str(ctx.media)], check=False)
    if packets.returncode:
        return False
    rows = packets.stdout.splitlines()
    return len(rows) == tl.total and set(rows) == {f"{i * ticks.numerator},{ticks.numerator}" for i in range(tl.total)}


def _render(plan: Plan, out: Path, wav: Path | None, range_sec: tuple[float, float] | None, quiet: bool,
            layout_out: Path | None = None, target_lufs: float | None = None) -> dict[str, Any]:
    ctx, tl = plan.ctx, plan.tl
    fps = tl.fps
    W, H = ctx.width, ctx.height
    rf = None
    if range_sec:
        a = max(0, int(round(range_sec[0] * fps)))
        b = min(tl.total, int(round(range_sec[1] * fps)))
        if b <= a:
            raise EngineError("the range is empty or outside the timeline")
        rf = (a, b)
    # A preview inside a freeze still needs the original frame, even across a cut.
    read_range = rf
    if rf:
        for r in plan.resolved:
            if r["kind"] == "freeze":
                start, end = (round(t * fps) for t in r["windows"][0])
                if start < rf[0] < end:
                    read_range = (start, rf[1])
    idx = _included(tl, read_range)
    if not idx:
        raise EngineError("the range is empty or outside the timeline")
    base = tl.pieces[idx[0]].out0
    g = Graph()
    rate = _rate_str(ctx.rate)
    has_audio = bool(ctx.info["hasAudio"])

    # ---- runs: consecutive pieces that read the media forwards share one input.
    runs: list[list[int]] = []
    for i in idx:
        p = tl.pieces[i]
        if runs and p.media0 >= tl.pieces[runs[-1][-1]].media1 - 1e-3 and i == runs[-1][-1] + 1:
            runs[-1].append(i)
        else:
            runs.append([i])
    seg_v: dict[int, str] = {}
    seg_a: dict[int, str] = {}
    # Sample-exact audio lengths from cumulative frame positions, so audio never drifts from video.
    for run in runs:
        start = max(0.0, tl.pieces[run[0]].media0 - 0.5)
        end = tl.pieces[run[-1]].media1 + 0.5
        k = g.add_input(["-ss", f"{start:.6f}", "-t", f"{end - start:.6f}", "-i", str(ctx.media)])
        n = len(run)
        vlabels = [g.label("vs") for _ in run]
        g.add(f"[{k}:v:0]" + (f"split={n}" + "".join(f"[{x}]" for x in vlabels) if n > 1 else f"null[{vlabels[0]}]"))
        if has_audio:
            alabels = [g.label("as") for _ in run]
            g.sound(f"[{k}:a:0]" + (f"asplit={n}" + "".join(f"[{x}]" for x in alabels) if n > 1 else f"anull[{alabels[0]}]"))
        for j, i in enumerate(run):
            p = tl.pieces[i]
            s0, s1 = p.media0 - start, p.media1 - start
            vf = [f"trim=start={s0:.6f}:end={s1:.6f}", "setpts=PTS-STARTPTS"]
            if p.ramp:
                vf += ["settb=AVTB", _ramp_pts(p)]
            elif abs(p.speed - 1.0) > 1e-6:
                vf.append(f"setpts=PTS/{p.speed:.6f}")
            vf += piece_frame_filters(rate, p.frames, _piece_reframe(ctx, p, tl))
            lv = g.label("v")
            g.add(f"[{vlabels[j]}]" + ",".join(vf) + f"[{lv}]")
            seg_v[i] = lv
            la = g.label("a")
            if tl.audio:
                p = tl.audio.pieces[i]
                s0, s1 = p.media0 - start, p.media1 - start
            n_samples = _samples(tl, p.out0 + p.frames) - _samples(tl, p.out0)
            af: list[str]
            if has_audio:
                af = [f"atrim=start={s0:.6f}:end={s1:.6f}", "asetpts=PTS-STARTPTS"]
                if p.ramp and not p.mute:
                    af.append(_ramp_audio(p, i))
                elif abs(p.speed - 1.0) > 1e-6:
                    af.append(_atempo(p.speed))
                if p.mute:
                    af.append("volume=0")
                af += [f"aresample={SR}", f"aformat=sample_fmts=fltp:channel_layouts={ctx.layout}"]
                src = f"[{alabels[j]}]"
            else:
                af = [f"aformat=sample_fmts=fltp:channel_layouts={ctx.layout}"]
                src = f"anullsrc=r={SR}:cl={ctx.layout},"
            join_in = tl.joins[i - 1] if i > 0 else None
            join_out = tl.joins[i] if i < len(tl.joins) else None
            fade = 0.005
            if has_audio and not (join_in and (join_in.seamless or join_in.frames)) and i != idx[0]:
                af.append(f"afade=t=in:d={fade}:curve=hsin")
            af += [f"apad=whole_len={n_samples}", f"atrim=end_sample={n_samples}"]
            if has_audio and not (join_out and (join_out.seamless or join_out.frames)) and i != idx[-1]:
                af.append(f"afade=t=out:st={max(0.0, n_samples / SR - fade):.6f}:d={fade}:curve=hsin")
            g.sound(src + ",".join(af) + f"[{la}]")
            seg_a[i] = la

    # ---- assemble: hard cuts concat, transitions xfade + acrossfade on the same frame counts.
    groups: list[list[int]] = [[idx[0]]]
    for i in idx[1:]:
        j = tl.joins[i - 1]
        if j.frames > 0:
            groups.append([i])
        else:
            groups[-1].append(i)
    acc_v = acc_a = ""
    acc_frames = 0
    for gi, group in enumerate(groups):
        if len(group) > 1:
            lv, la = g.label("gv"), g.label("ga")
            # concat answers on a microsecond timebase; put the group back on the frame and sample grid.
            g.add("".join(f"[{seg_v[i]}]" for i in group) + f"concat=n={len(group)}:v=1:a=0,"
                  f"settb={ctx.rate.denominator}/{ctx.rate.numerator},setpts=N/({rate})/TB[{lv}]")
            g.sound("".join(f"[{seg_a[i]}]" for i in group) + f"concat=n={len(group)}:v=0:a=1,"
                  f"asettb=1/{SR},asetpts=N/SR/TB[{la}]")
        else:
            lv, la = seg_v[group[0]], seg_a[group[0]]
        frames = sum(tl.pieces[i].frames for i in group) - sum(tl.joins[i].frames for i in group[:-1])
        if gi == 0:
            acc_v, acc_a, acc_frames = lv, la, frames
            continue
        j = tl.joins[group[0] - 1]
        d = j.frames
        xf = XFADE.get((j.kind, None)) or XFADE.get((j.kind, j.direction)) or "fade"
        nv, na = g.label("xv"), g.label("xa")
        g.add(f"[{acc_v}][{lv}]xfade=transition={xf}:duration={d / fps:.6f}:offset={(acc_frames - d) / fps:.6f}[{nv}]")
        g.sound(f"[{acc_a}][{la}]acrossfade=ns={_samples(tl, d)}:c1=tri:c2=tri[{na}]")
        acc_v, acc_a, acc_frames = nv, na, acc_frames + frames - d

    shift = base / fps
    end_frame = base + acc_frames

    def local(w: Window) -> Window | None:
        a, b = max(w.f0, base), min(w.f1, end_frame)
        return Window(a - base, b - base) if b > a else None

    # ---- picture layers
    v = acc_v
    fit = _global_fit(ctx, v, "vfit")
    for chain in fit:
        g.add(chain)
    v = "vfit"
    resolved = {r["id"]: r for r in plan.resolved}
    used: list[dict[str, Any]] = []
    skipped = list(plan.skipped)

    def wins_for(e: dict[str, Any]) -> list[Window]:
        r = resolved.get(e.get("id"))
        if not r:
            return []
        out_w = []
        for a, b in r["windows"]:
            w = local(Window(int(round(a * fps)), int(round(b * fps))))
            if w:
                out_w.append(w)
        return out_w

    def fail(e: dict[str, Any], exc: Exception) -> None:
        skipped.append({"id": e.get("id"), "kind": e.get("kind"), "reason": str(exc)})

    layered = [e for e in plan.edits if e.get("id") in resolved and e["kind"] not in STRUCTURAL]
    layout_boxes: list[dict[str, Any]] = []
    unmeasured: list[dict[str, Any]] = []

    # Freeze only the base picture. The clock, sound and later layers keep running.
    for e in (x for x in layered if x["kind"] == "freeze"):
        for w in wins_for(e):
            require_filter("freezeframes", "Freeze frames")
            src, ref, held = g.label("src"), g.label("ref"), g.label("held")
            # freezeframes finishes when either input ends, so both branches run to the end.
            g.add(f"[{v}]split[{src}][{ref}]")
            g.add(f"[{src}][{ref}]freezeframes=first={w.f0}:last={w.f1 - 1}:replace={w.f0}[{held}]")
            v = held
            if (e.get("params") or {}).get("audio") == "silence":
                muted = g.label("mute")
                g.sound(f"[{acc_a}]aeval=exprs='val(ch)*clip(max({w.f0 / fps:.9f}-t,t-{w.f1 / fps:.9f})/0.005,0,1)'"
                        f":c=same[{muted}]")
                acc_a = muted
            used.append(e)

    zooms = []
    for e in (x for x in layered if x["kind"] == "zoom"):
        try:
            zooms += _zoom_keys(ctx, tl, e, wins_for(e))
            used.append(e)
        except EngineError as exc:
            fail(e, exc)
    if zooms:
        z_expr, x_expr, y_expr = "1", "0.5", "0.5"
        for w, zk, xk, yk in reversed(zooms):
            cond = _between(ctx, w.f0, w.f1)
            z_expr = f"if({cond},{_piecewise(zk)},{z_expr})"
            x_expr = f"if({cond},{_piecewise(xk)},{x_expr})"
            y_expr = f"if({cond},{_piecewise(yk)},{y_expr})"
        lz = g.label("vz")
        # crop reads its input size once, so the scaled size is spelled out from the same zoom expression.
        sw, sh = f"2*trunc({W}*({z_expr})/2)", f"2*trunc({H}*({z_expr})/2)"
        g.add(f"[{v}]scale=w='{sw}':h='{sh}':eval=frame:flags=bicubic,"
              f"crop=w={W}:h={H}:x='floor(({sw}-{W})*({x_expr}))':y='floor(({sh}-{H})*({y_expr}))',setsar=1[{lz}]")
        v = lz

    for e in (x for x in layered if x["kind"] == "grade"):
        try:
            ws = wins_for(e)
            if not ws:
                continue
            chain = _grade_filter(ctx, e.get("params") or {})
            whole = e.get("srcEnd") is None and ws[0].f0 <= 0 and ws[-1].f1 >= end_frame - base
            enable = None if whole else "+".join(_between(ctx, w.f0, w.f1) for w in ws)
            lg = g.label("vg")
            g.add(f"[{v}]{_with_enable(chain, enable)}[{lg}]")
            v = lg
            used.append(e)
        except EngineError as exc:
            fail(e, exc)

    extra_audio: list[str] = []
    mutes: list[Window] = []
    order = {"overlay": 0, "graphic": 1, "title": 2}
    for e in sorted((x for x in layered if x["kind"] in order), key=lambda x: (order[x["kind"]], _num(x.get("srcStart"), 0))):
        ws = wins_for(e)
        if not ws:
            continue
        w = _single(ws)
        frames = w.f1 - w.f0
        params = e.get("params") or {}
        try:
            lo = g.label("ov")
            if e["kind"] == "title":
                require_filter("drawtext", "Titles")
                rects: list[tuple[str, tuple[float, float, float, float]]] = []
                g.add(_title_chain(ctx, params, frames, lo, rects) + f",setpts=PTS-STARTPTS+{w.f0}/({rate})/TB[{lo}]")
                ox, oy = 0, 0
                # The QA safe-zone check measures each drawn line for the frames it is on screen.
                for part, (bx, by, bw, bh) in rects:
                    layout_boxes.append({"id": f"{part} {e.get('id')}", "kind": part, "editId": e.get("id"),
                                         "startSec": round(w.f0 / fps, 3), "endSec": round(w.f1 / fps, 3),
                                         "x": round(bx / W, 4), "y": round(by / H, 4),
                                         "w": round(bw / W, 4), "h": round(bh / H, 4)})
            else:
                path = Path(str(params.get("path"))) if e["kind"] == "overlay" else _graphic_asset(ctx, params, frames)
                if e["kind"] == "overlay" and (not params.get("path") or not path.is_file()):
                    raise EngineError(f"overlay file not found: {path.name if params.get('path') else '(none)'}")
                is_image = path.suffix.lower() in IMAGE_EXT
                sw, sh, s_audio, s_dur, s_fmt = _asset_dims(path)
                in_sec = max(0.0, _num(params.get("inSec"), 0.0))
                animated = is_image and s_fmt in ANIMATED_FORMATS
                if not animated and path.suffix.lower() == ".webp" and _animated_webp(path):
                    raise EngineError("this FFmpeg plays animated WebP as a still image. Update FFmpeg to 8 or later, "
                                      "or convert the file to GIF or MP4.")
                still = is_image and not s_dur and not animated and path.suffix.lower() not in (".gif", ".webp")
                if animated:
                    # Play the file's own loop; one that stops holds its last frame below.
                    k = g.add_input(["-ignore_loop", "0", "-i", str(path)])
                elif is_image:
                    loop = [] if still else ["-loop", "1"]
                    k = g.add_input([*loop, "-framerate", rate, "-i", str(path)])
                else:
                    k = g.add_input(["-ss", f"{in_sec:.6f}", "-i", str(path)])
                ow, oh, ox, oy, fit_mode = _overlay_box(ctx, params, sw, sh, "full" if e["kind"] == "overlay" else "full")
                split = params.get("mode") in ("split_lr", "split_tb")
                if split:
                    bg, panel, scaled, base_split = g.label("bg"), g.label("panel"), g.label("scaled"), g.label("base")
                    g.add(f"[{v}]split[{bg}][{panel}]")
                    g.add(f"[{panel}]{_fit_panel(ox or W, oy or H, fit_mode)},setsar=1[{scaled}]")
                    g.add(f"[{bg}][{scaled}]overlay=x=0:y=0:enable='{_between(ctx, w.f0, w.f1)}'[{base_split}]")
                    v = base_split
                chain = [f"[{k}:v:0]setpts=PTS-STARTPTS", f"fps={rate}", _fit_panel(ow, oh, fit_mode)]
                chain += ["setsar=1", "format=yuva420p"]
                if still or animated:
                    chain.append(f"tpad=stop_mode=clone:stop={frames}")
                chain.append(f"trim=end_frame={frames}")
                if not is_image and e["kind"] == "overlay" and params.get("hold", True):
                    chain.append(f"tpad=stop_mode=clone:stop={frames}")
                    chain.append(f"trim=end_frame={frames}")
                radius = _num(params.get("radius"), 0.0)
                if radius > 0 and (ow < W or oh < H):
                    r_px = radius * oh if radius <= 0.5 else radius
                    mask = _rounded_mask(ctx, ow, oh, min(r_px, min(ow, oh) / 2))
                    km = g.add_input(["-framerate", rate, "-i", str(mask)])
                    lm = g.label("mk")
                    g.add(f"[{km}:v:0]format=gray,tpad=stop_mode=clone:stop={frames},trim=end_frame={frames}[{lm}]")
                    lp = g.label("pa")
                    g.add(",".join(chain) + f"[{lp}]")
                    chain = [f"[{lp}][{lm}]alphamerge"]
                fade = _num(params.get("fadeSec"), 0.2 if not split and (ow < W or oh < H) else 0.0)
                fade = max(0.0, min(fade, frames / fps / 3))
                if fade > 0:
                    chain.append(f"fade=t=in:st=0:d={fade:.3f}:alpha=1,fade=t=out:st={frames / fps - fade:.3f}:d={fade:.3f}:alpha=1")
                chain.append(f"setpts=PTS-STARTPTS+{w.f0}/({rate})/TB")
                g.add(",".join(chain) + f"[{lo}]")
                mode = str(params.get("audio") or "mute")
                if e["kind"] == "overlay" and s_audio and mode in ("mix", "replace") and not is_image:
                    la = g.label("oa")
                    dur = frames / fps
                    gain = _db(_num(params.get("gainDb"), 0.0))
                    g.sound(f"[{k}:a:0]atrim=0:{dur:.6f},asetpts=PTS-STARTPTS,aresample={SR},"
                          f"aformat=sample_fmts=fltp:channel_layouts={ctx.layout},volume={gain:.5f},"
                          f"afade=t=in:d=0.03,afade=t=out:st={max(0.0, dur - 0.05):.4f}:d=0.05,"
                          f"adelay={int(round(w.f0 / fps * 1000))}:all=1[{la}]")
                    extra_audio.append(la)
                    if mode == "replace":
                        mutes.append(w)
            inset = _speaker_inset(ctx, params) if e["kind"] == "overlay" else None
            if inset:
                lb, ls = g.label("vb"), g.label("vs")
                g.add(f"[{v}]split=2[{lb}][{ls}]")
                v = lb
            lv2 = g.label("vo")
            g.add(f"[{v}][{lo}]overlay=x={ox}:y={oy}:eof_action=pass:enable='{_between(ctx, w.f0, w.f1)}'[{lv2}]")
            v = lv2
            if inset:
                # The speaker stays on screen as a rounded inset over the B-roll for this window.
                iw, ih, ix, iy, r_px, inset_note = inset
                if inset_note:
                    plan.notes.append({"id": e.get("id"), "note": inset_note})
                chain = f"[{ls}]scale={iw}:{ih},setsar=1,format=yuva420p"
                if r_px >= 1:
                    km = g.add_input(["-framerate", rate, "-i", str(_rounded_mask(ctx, iw, ih, r_px))])
                    lm, lsc = g.label("mk"), g.label("sc")
                    g.add(f"[{km}:v:0]format=gray,tpad=stop_mode=clone:stop={end_frame - base},trim=end_frame={end_frame - base}[{lm}]")
                    g.add(chain + f"[{lsc}]")
                    chain = f"[{lsc}][{lm}]alphamerge"
                li, lv3 = g.label("si"), g.label("vo")
                g.add(chain + f"[{li}]")
                g.add(f"[{v}][{li}]overlay=x={ix}:y={iy}:eof_action=pass:enable='{_between(ctx, w.f0, w.f1)}'[{lv3}]")
                v = lv3
            used.append(e)
            if e["kind"] == "graphic" and not params.get("path") and (params.get("text") or params.get("htmlPath")):
                # Text drawn into a generated plate: its bounds are not known to the safe-zone check.
                unmeasured.append({"id": e.get("id"), "kind": "graphic", "startSec": round(w.f0 / fps, 3),
                                   "reason": "Its text is drawn into a plate, so its box is not measured."})
        except (EngineError, OSError) as exc:
            fail(e, exc)

    caption_edits = [e for e in layered if e["kind"] == "captions"]
    cue_count = 0
    caption_timing = None
    if caption_edits:
        e = caption_edits[0]
        for extra in caption_edits[1:]:
            skipped.append({"id": extra.get("id"), "kind": "captions", "reason": "Only one captions track renders per mix."})
        try:
            require_filter("ass", "Captions")
            params = e.get("params") or {}
            s = _num(e.get("srcStart"), 0.0)
            end = _edit_end(e)
            style = _caption_style(ctx, params)
            words, caption_timing = caption_words(ctx, tl, style, s, end if end is not None else math.inf)
            if not words:
                raise EngineError("No timed words to caption. Transcribe the recording first.")
            _, _, fits = caption_lane(ctx, style)
            cues = build_cues(words, min(style["maxChars"], fits), style["maxLines"], max_words=style["maxWords"],
                              joins=_hard_joins(tl), hold=style["holdSec"], first_cue_at_zero=style["firstCueAtZero"],
                              fps=ctx.fps)
            ass = ctx.tmp / "captions.ass"
            cue_count = write_ass(ctx, cues, style, ass, shift=shift, limit=end_frame / fps, boxes=layout_boxes)
            if cue_count:
                lc = g.label("vc")
                g.add(f"[{v}]ass=filename='{_esc(ass)}'[{lc}]")
                v = lc
                used.append(e)
            elif not rf:
                raise EngineError("No caption falls inside the render. Check the transcript and the caption range.")
            if caption_timing and not caption_timing["passed"]:
                plan.notes.append({"id": e.get("id"), "note": (
                    f"Caption timing check: median {caption_timing['medianOffsetSec']:+.2f} s from the voice, "
                    f"{caption_timing['over010Share']:.0%} of words more than 0.10 s off. "
                    "Set offsetSec back to 0 or keep snapOnsets on.")})
        except EngineError as exc:
            fail(e, exc)

    # ---- sound layers
    a = acc_a
    gains = []
    for e in (x for x in layered if x["kind"] == "audio_fx"):
        params = e.get("params") or {}
        gain = 0.0 if params.get("mute") else _db(_num(params.get("gainDb"), 0.0))
        ramp = max(0.005, _num(params.get("rampSec"), 0.02))
        for w in wins_for(e):
            t0, t1 = w.f0 / fps, w.f1 / fps
            gains.append(f"(1+({gain:.5f}-1)*clip(min((t-{t0:.5f})/{ramp:.4f},({t1:.5f}-t)/{ramp:.4f}),0,1))")
        used.append(e)
    for w in mutes:
        t0, t1 = w.f0 / fps, w.f1 / fps
        gains.append(f"(1-clip(min((t-{t0:.5f})/0.02,({t1:.5f}-t)/0.02),0,1))")
    if gains:
        lg = g.label("ag")
        g.sound(f"[{a}]volume='{'*'.join(gains)}':eval=frame[{lg}]")
        a = lg

    musics = [x for x in layered if x["kind"] == "music"]
    sidechain_users = [m for m in musics if str((m.get("params") or {}).get("duck") or "") == "sidechain"]
    dialog_sc: list[str] = []
    if sidechain_users:
        labels = [g.label("dsc") for _ in range(len(sidechain_users) + 1)]
        g.sound(f"[{a}]asplit={len(labels)}" + "".join(f"[{x}]" for x in labels))
        a, dialog_sc = labels[0], labels[1:]
    all_words = tl.words(ctx.words)
    for e in musics:
        params = e.get("params") or {}
        try:
            path = Path(str(params.get("path") or ""))
            if not params.get("path") or not path.is_file():
                raise EngineError(f"music file not found: {path.name if params.get('path') else '(none)'}")
            ws = wins_for(e)
            if not ws:
                continue
            w = Window(ws[0].f0, ws[-1].f1)
            dur = (w.f1 - w.f0) / fps
            in_sec = max(0.0, _num(params.get("inSec"), 0.0))
            gain_db, relative = _layer_gain(ctx, params, path, -14.0)
            loop = ["-stream_loop", "-1"] if params.get("loop", True) else []
            k = g.add_input([*loop, "-ss", f"{in_sec:.6f}", "-i", str(path)])
            gain = _db(gain_db)
            fi = max(0.0, min(dur / 2, _num(params.get("fadeInSec"), 1.0)))
            fo = max(0.0, min(dur / 2, _num(params.get("fadeOutSec"), 1.5)))
            lm = g.label("mu")
            chain = (f"[{k}:a:0]atrim=0:{dur:.6f},asetpts=PTS-STARTPTS,aresample={SR},"
                     f"aformat=sample_fmts=fltp:channel_layouts={ctx.layout},apad=whole_dur={dur:.6f},atrim=0:{dur:.6f},"
                     f"volume={gain:.5f}")
            if fi > 0:
                chain += f",afade=t=in:d={fi:.3f}"
            if fo > 0:
                chain += f",afade=t=out:st={dur - fo:.4f}:d={fo:.3f}"
            # At 27 LU under the voice a bed needs no ducking; a file gain keeps the older duck default.
            mode = str(params.get("duck") or ("none" if relative else "words" if all_words else "sidechain"))
            depth = min(0.0, _num(params.get("duckDb"), -14.0))
            if mode == "words" and all_words:
                runs = [(s0 - w.f0 / fps, s1 - w.f0 / fps) for s0, s1 in
                        _speech_runs([{"start": x["start"] - shift, "end": x["end"] - shift} for x in all_words],
                                     max(0.05, _num(params.get("minGapSec"), 0.5)))]
                env = ctx.tmp / f"{lm}_env.wav"
                write_envelope(env, dur, runs, depth, max(0.02, _num(params.get("attackSec"), 0.25)),
                               max(0.02, _num(params.get("releaseSec"), 0.6)))
                ke = g.add_input(["-i", str(env)])
                le = g.label("env")
                g.sound(f"[{ke}:a:0]aresample={SR},aformat=sample_fmts=fltp:channel_layouts={ctx.layout},"
                      f"apad=whole_dur={dur:.6f},atrim=0:{dur:.6f}[{le}]")
                g.sound(chain + f"[{lm}_raw]")
                g.sound(f"[{lm}_raw][{le}]amultiply,adelay={int(round(w.f0 / fps * 1000))}:all=1[{lm}]")
            elif mode == "sidechain" and dialog_sc:
                g.sound(chain + f",adelay={int(round(w.f0 / fps * 1000))}:all=1[{lm}_raw]")
                sc = dialog_sc.pop(0)
                ratio = max(1.5, min(20.0, _num(params.get("ratio"), 8.0)))
                g.sound(f"[{lm}_raw][{sc}]sidechaincompress=threshold=0.02:ratio={ratio:.2f}:"
                      f"attack={max(1.0, _num(params.get('attackSec'), 0.02) * 1000):.0f}:"
                      f"release={max(10.0, _num(params.get('releaseSec'), 0.4) * 1000):.0f}:makeup=1[{lm}]")
            else:
                g.sound(chain + f",adelay={int(round(w.f0 / fps * 1000))}:all=1[{lm}]")
            extra_audio.append(lm)
            used.append(e)
        except (EngineError, OSError) as exc:
            fail(e, exc)
    for leftover in dialog_sc:
        g.sound(f"[{leftover}]anullsink")

    for e in (x for x in layered if x["kind"] == "sfx"):
        params = e.get("params") or {}
        try:
            path = Path(str(params.get("path") or ""))
            if not params.get("path") or not path.is_file():
                raise EngineError(f"sound file not found: {path.name if params.get('path') else '(none)'}")
            ws = wins_for(e)
            if not ws:
                continue
            w = ws[0]
            sfx_gain = _db(_layer_gain(ctx, params, path, -6.0, peak_ceiling=True)[0])
            k = g.add_input(["-i", str(path)])
            ls = g.label("sfx")
            dur = (w.f1 - w.f0) / fps
            g.sound(f"[{k}:a:0]atrim=0:{dur:.6f},asetpts=PTS-STARTPTS,aresample={SR},"
                  f"aformat=sample_fmts=fltp:channel_layouts={ctx.layout},volume={sfx_gain:.5f},"
                  f"adelay={int(round(w.f0 / fps * 1000))}:all=1[{ls}]")
            extra_audio.append(ls)
            used.append(e)
        except (EngineError, OSError) as exc:
            fail(e, exc)

    # Every kept layer either rendered or is listed in skipped with a reason, so a final can name it.
    done = {e.get("id") for e in used} | {x.get("id") for x in skipped}
    if not rf:
        for e in layered:
            if e.get("id") not in done:
                skipped.append({"id": e.get("id"), "kind": e.get("kind"), "reason": "Nothing of it landed in the render."})
    for x in skipped:
        x["required"] = str(next((e.get("status", "kept") for e in plan.edits if e.get("id") == x.get("id")),
                                 "kept")) == "kept"
    failures = [f"{'Captions' if x.get('kind') == 'captions' else str(x.get('kind')).capitalize()} {x.get('id')} "
                f"did not render: {x.get('reason')}" for x in skipped if x["required"]]
    for f in failures:
        log(f"required layer missing: {f}")

    if extra_audio:
        lmix = g.label("mix")
        g.sound(f"[{a}]" + "".join(f"[{x}]" for x in extra_audio) +
              f"amix=inputs={1 + len(extra_audio)}:duration=first:dropout_transition=0:normalize=0,"
              f"alimiter=limit=0.891:attack=5:release=50:level=disabled:latency=true[{lmix}]")
        a = lmix

    # ---- range trim and outputs
    total_frames = acc_frames
    if rf:
        r0, r1 = rf[0] - base, rf[1] - base
        lt, la2 = g.label("vt"), g.label("at")
        g.add(f"[{v}]trim=start_frame={r0}:end_frame={r1},setpts=PTS-STARTPTS[{lt}]")
        g.sound(f"[{a}]atrim=start_sample={_samples(tl, rf[0]) - _samples(tl, base)}:"
              f"end_sample={_samples(tl, rf[1]) - _samples(tl, base)},asetpts=PTS-STARTPTS[{la2}]")
        v, a = lt, la2
        total_frames = r1 - r0
    copy_picture = target_lufs is not None and not rf and _copy_picture(plan)
    g.add(f"[{v}]format=yuv420p[vout]")
    graph_flag = "-/filter_complex" if _ffmpeg_major() >= 7 else "-filter_complex_script"
    gain, passes = 0.0, 0
    if target_lufs is not None:
        before, peak = _measure_mix(g, a, ctx.tmp / "mix.txt", graph_flag)
        if math.isfinite(before) and before > -69 and (abs(before - target_lufs) > 0.5 or peak > -1.5):
            gain, passes = target_lufs - before, 1
            g.sound(f"[{a}]volume={gain:.3f}dB,{FINAL_TP_LIMIT}[corrected]")
            a = "corrected"
    if wav:
        g.sound(f"[{a}]asplit=2[aout][awav]")
    else:
        g.sound(f"[{a}]anull[aout]")

    graph = g.text(copy_picture)
    script = ctx.tmp / "graph.txt"
    script.write_text(graph)
    out.parent.mkdir(parents=True, exist_ok=True)

    def build(prefer_hw: bool) -> list[str]:
        args: list[str] = []
        for inp in g.inputs:
            args += inp
        args += [graph_flag, str(script)]
        if copy_picture:
            args += ["-map", "0:v:0", "-c:v", "copy"]
        else:
            args += ["-map", "[vout]", *video_encoder_args(W, H, fps, prefer_hw=prefer_hw, src=ctx.media, info=ctx.info),
                     "-r", rate, "-fps_mode", "cfr"]
        args += ["-map", "[aout]", *audio_encoder_args("320k"), "-ar", str(SR),
                 "-movflags", "+faststart", str(out)]
        if wav:
            args += ["-map", "[awav]", "-c:a", "pcm_s24le", "-ar", str(SR), str(wav)]
        return args

    if not quiet:
        progress(25, f"Rendering {total_frames / fps:.1f}s in one pass")
    _ffmpeg_with_fallback(build)
    if layout_out:
        # The QA safe-zone check reads the boxes this render drew (output time, normalized).
        layout_out.parent.mkdir(parents=True, exist_ok=True)
        layout_out.write_text(json.dumps({"width": W, "height": H, "platform": ctx.platform,
                                          "boxes": layout_boxes, "unmeasured": unmeasured}))
    loudness = _loudness_report(out, target_lufs, before, gain, passes) if target_lufs is not None else None
    if loudness and loudness["integratedLufs"] is not None and abs(loudness["integratedLufs"] - target_lufs) > 1.0:
        # Loud clicks over a quiet bed: the limiter takes back much of one gain. Correct the sound once more.
        fix = target_lufs - loudness["integratedLufs"]
        if not quiet:
            progress(97, f"Loudness pass 2: {loudness['integratedLufs']:.1f} LUFS to {target_lufs:.0f} LUFS")
        _regain(out, wav, fix, ctx.tmp)
        loudness = _loudness_report(out, target_lufs, before, gain + fix, passes + 1)
    _save_faces(ctx)
    oinfo = probe(out)
    expected = total_frames / fps
    v_dur = float(oinfo.get("videoDuration") or 0.0)
    a_dur = float(oinfo.get("audioDuration") or 0.0)
    if not quiet:
        progress(100, "Plan render ready")
    used_ids = {e.get("id") for e in used} | {r["id"] for r in plan.resolved if r["kind"] in STRUCTURAL}
    face_note = face_problem_note(ctx)
    if face_note and all(n.get("note") != face_note for n in plan.notes):
        plan.notes.append({"id": None, "note": face_note})
    clip_note = face_clip_note(list(dict.fromkeys(ctx.__dict__.get("_face_clips") or [])))
    if clip_note and all(n.get("note") != clip_note for n in plan.notes):
        plan.notes.append({"id": None, "note": clip_note})
    return {
        **({"loudness": loudness} if loudness else {}),
        "outputPath": str(out), "wavPath": str(wav) if wav else None,
        "width": W, "height": H, "fps": round(fps, 6), "fpsRational": rate,
        "frames": total_frames, "expectedDurationSec": round(expected, 6),
        "durationSec": round(float(oinfo.get("durationSec") or 0.0), 6),
        "videoDurationSec": round(v_dur, 6), "audioDurationSec": round(a_dur, 6),
        "avDeltaSec": round(abs(v_dur - a_dur), 6) if v_dur and a_dur else None,
        "range": [round(rf[0] / fps, 6), round(rf[1] / fps, 6)] if rf else None,
        "timelineDurationSec": round(tl.sec(tl.total), 6),
        "rendered": sorted(str(x) for x in used_ids if x),
        "edits": plan.resolved, "skipped": skipped, "failures": failures, "notes": plan.notes, "captionCues": cue_count,
        "captionTiming": caption_timing, "layoutPath": str(layout_out) if layout_out else None,
        "timeline": tl.describe(), "media": ctx.doc.get("media") or "source",
    }


def _samples(tl: Timeline, frames: int) -> int:
    return int(round(frames * SR / tl.fps))


def _ramp_pts(p: Piece) -> str:
    # Piece.elapsed in FFmpeg. Use a fine time base before snapping to the output frame grid.
    length = p.src1 - p.src0
    return (f"setpts='st(0,PTS*TB);st(1,clip(min(ld(0),{length}-ld(0))/{p.ramp},0,1));"
            f"st(2,{p.ramp}*(ld(1)-pow(ld(1),3)*(1-ld(1)/2)));"
            f"(ld(0)/{p.speed}+(1-1/{p.speed})*if(lte(ld(0),{length / 2}),ld(2),{p.ramp}-ld(2)))/TB'")


def _ramp_audio(p: Piece, index: int) -> str:
    """Retain pitch with short constant-tempo intervals pinned to cumulative output samples."""
    length = p.src1 - p.src0
    if p.ramp < 0.02:
        return _atempo(length / p.elapsed(length))
    # The largest error of a chord is bounded by max curvature * step**2 / 8.
    steps = max(1, math.ceil(math.sqrt(1.5 * abs(1 / p.speed - 1) * p.ramp / (8 * 0.004))))
    edge = [i * p.ramp / steps for i in range(steps)]
    points = edge + [p.ramp] + [length - x for x in reversed(edge)]
    if length - 2 * p.ramp > 0.02:
        points.insert(steps + 1, length - p.ramp)
    labels = [f"r{index}_{i}" for i in range(len(points) - 1)]
    parts = [f"aresample={SR},apad=pad_len={SR // 10},asplit={len(labels)}" + "".join(f"[{k}]" for k in labels)]
    fade = min(384, min(round((p.elapsed(b) - p.elapsed(a)) * SR / 3) for a, b in zip(points, points[1:])))
    for i, (a, b) in enumerate(zip(points, points[1:])):
        start, end = p.elapsed(a), p.elapsed(b)
        speed = (b - a) / (end - start)
        count = round(end * SR) - round(start * SR) + (fade if i + 1 < len(labels) else 0)
        # Give atempo enough input to finish its last window. Only the intended duration survives.
        # Temporarily tag the samples at a lower rate to shorten atempo's analysis window.
        # Restore the tag without resampling. This keeps a transient close to its source anchor.
        parts.append(f"[{labels[i]}]atrim=start={a:.8f}:end={b + 0.1:.8f},asetpts=PTS-STARTPTS,"
                     f"asetrate={SR // 4},{_atempo(speed)},asetrate={SR},apad=whole_len={count},atrim=end_sample={count}[{labels[i]}a]")
    prev = labels[0] + "a"
    for k in labels[1:]:
        parts.append(f"[{prev}][{k}a]acrossfade=ns={fade}[{k}m]")
        prev = k + "m"
    return ";".join(parts) + f";[{prev}]asetpts=N/SR/TB"


def _atempo(speed: float) -> str:
    stages, rem = [], speed
    while rem > 2.0:
        stages.append("atempo=2.0")
        rem /= 2.0
    while rem < 0.5:
        stages.append("atempo=0.5")
        rem /= 0.5
    stages.append(f"atempo={rem:.6f}")
    return ",".join(stages)


def _zoom_keys(ctx: Ctx, tl: Timeline, e: dict[str, Any], wins: list[Window]
               ) -> list[tuple[Window, list[tuple[float, float, str]], list[tuple[float, float, str]], list[tuple[float, float, str]]]]:
    """Scale and anchor keyframes per window, in seconds of the rendered stream (windows are local)."""
    if not wins:
        return []
    params = e.get("params") or {}
    fps = tl.fps
    anchor = params.get("anchor") if isinstance(params.get("anchor"), dict) else {}
    ax, ay = _num(anchor.get("x"), 0.5), _num(anchor.get("y"), 0.42)
    # Pivot on the eyes: measured by default unless an anchor is given.
    if params.get("face", not anchor):
        mid = (_num(e.get("srcStart"), 0.0) + (_edit_end(e) or _num(e.get("srcStart"), 0.0))) / 2.0
        try:
            found = _faces(ctx, ctx.media_time(mid))
        except EngineError:
            found = None
        if found:
            ax, ay = _face_in_mix(ctx, found)
    ax, ay = min(max(ax, 0.0), 1.0), min(max(ay, 0.0), 1.0)
    w0 = wins[0]
    origin = w0.f0 / fps
    span = (wins[-1].f1 - w0.f0) / fps
    keys = params.get("keyframes")
    ease = str(params.get("easing") or "ease_in_out")
    if isinstance(keys, list) and keys:
        zk, xk, yk = [], [], []
        for kf in keys:
            if not isinstance(kf, dict):
                continue
            at = origin + max(0.0, _num(kf.get("at"), 0.0))
            zk.append((at, max(1.0, min(4.0, _num(kf.get("scale"), 1.0))), str(kf.get("ease") or ease)))
            xk.append((at, min(max(_num(kf.get("x"), ax), 0.0), 1.0), str(kf.get("ease") or ease)))
            yk.append((at, min(max(_num(kf.get("y"), ay), 0.0), 1.0), str(kf.get("ease") or ease)))
        if not zk:
            raise EngineError("zoom keyframes are empty")
    else:
        z0 = max(1.0, min(4.0, _num(params.get("from"), _num(params.get("scale"), 1.12))))
        z1 = max(1.0, min(4.0, _num(params.get("to"), z0)))
        ramp = max(0.0, min(span / 2, _num(params.get("rampSec"), 0.0)))
        if abs(z1 - z0) < 1e-6 and ramp > 0:
            zk = [(origin, 1.0, ease), (origin + ramp, z0, ease), (origin + span - ramp, z0, ease), (origin + span, 1.0, ease)]
        else:
            zk = [(origin, z0, ease), (origin + span, z1, ease)]
        tx = params.get("panTo") if isinstance(params.get("panTo"), dict) else {}
        bx, by = _num(tx.get("x"), ax), _num(tx.get("y"), ay)
        xk = [(origin, ax, ease), (origin + span, min(max(bx, 0.0), 1.0), ease)]
        yk = [(origin, ay, ease), (origin + span, min(max(by, 0.0), 1.0), ease)]
    return [(w, zk, xk, yk) for w in wins]


def _face_in_mix(ctx: Ctx, face: tuple[float, float]) -> tuple[float, float]:
    """Face position in the mix frame, as a crop anchor (0 keeps the left edge, 1 the right)."""
    geo = _crop_geometry(ctx)
    fx, fy = face
    if not geo:
        return fx, fy
    cw, ch = geo
    x = min(max(fx * cw - ctx.width / 2.0, 0.0), cw - ctx.width)
    px = (fx * cw - x) / ctx.width
    return min(max(px, 0.0), 1.0), fy


# --------------------------------------------------------------------------- before and after

def preview_edit(doc: dict[str, Any], edit_id: str, before: Path, after: Path, *, source: Path | None = None,
                 pad: float = 1.0, preview_height: int | None = 540, include_proposed: bool = True,
                 cache: Path | None = None, analysis_cache: Path | None = None) -> dict[str, Any]:
    edit = next((e for e in doc.get("edits") or [] if str(e.get("id")) == edit_id), None)
    if not edit:
        raise EngineError(f"edit {edit_id} not found in the plan")
    with tempfile.TemporaryDirectory(prefix="vibe-before-after-") as tmpd:
        tmp = Path(tmpd)
        ctx = make_ctx(doc, source, cache, tmp, preview_height)
        if analysis_cache:
            analysis_cache.mkdir(parents=True, exist_ok=True)
            ctx.analysis_cache = analysis_cache
        _guard_outputs(ctx, before, after)
        with_edit = resolve(ctx, active_edits(doc, include_proposed, force=(edit_id,)))
        without = resolve(ctx, active_edits(doc, include_proposed, exclude=(edit_id,)))
        r_after = next((r for r in with_edit.resolved if r["id"] == edit_id), None)
        if not r_after:
            reason = next((s["reason"] for s in with_edit.skipped if s["id"] == edit_id), "It does not render.")
            raise EngineError(f"This edit cannot be previewed: {reason}")
        a0, a1 = r_after["windows"][0][0], r_after["windows"][-1][1]
        if edit["kind"] == "move" or (edit["kind"] == "transition" and
                                      (edit.get("params") or {}).get("type") in ("j_cut", "l_cut")):
            b0, b1 = a0, a1
        else:
            s = _num(edit.get("srcStart"), 0.0)
            e = _edit_end(edit)
            if edit["kind"] == "transition" or e is None:
                at, _ = without.tl.locate(s, "start")
                at = at if at is not None else a0
                b0, b1 = at, at + (a1 - a0)
            else:
                ivs = without.tl.span(s, e)
                b0, b1 = (ivs[0][0], ivs[-1][1]) if ivs else (a0, a1)
        rng_after = (max(0.0, a0 - pad), min(with_edit.tl.sec(with_edit.tl.total), a1 + pad))
        rng_before = (max(0.0, b0 - pad), min(without.tl.sec(without.tl.total), b1 + pad))
        progress(10, "Rendering after")
        res_after = _render(with_edit, after, None, rng_after, quiet=True)
        progress(55, "Rendering before")
        res_before = _render(without, before, None, rng_before, quiet=True)
    progress(100, "Before and after ready")
    return {"editId": edit_id, "afterPath": str(after), "beforePath": str(before),
            "afterRange": res_after["range"], "beforeRange": res_before["range"],
            "afterDurationSec": res_after["durationSec"], "beforeDurationSec": res_before["durationSec"],
            "skipped": res_after["skipped"]}


# --------------------------------------------------------------------------- timeline report, captions, exports

def timeline_report(doc: dict[str, Any], *, source: Path | None = None, include_proposed: bool = False) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="vibe-plan-") as tmpd:
        ctx = make_ctx(doc, source, None, Path(tmpd))
        plan = resolve(ctx, active_edits(doc, include_proposed))
        return {**plan.tl.describe(), "edits": plan.resolved, "skipped": plan.skipped, "notes": plan.notes,
                "width": ctx.width, "height": ctx.height}


def _srt_time(t: float, sep: str = ",") -> str:
    ms = max(0, int(round(t * 1000)))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}{sep}{ms % 1000:03d}"


def caption_file(doc: dict[str, Any], out: Path, fmt: str, *, source: Path | None = None,
                 include_proposed: bool = False) -> dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="vibe-captions-") as tmpd:
        ctx = make_ctx(doc, source, None, Path(tmpd))
        edits = active_edits(doc, include_proposed)
        plan = resolve(ctx, edits)
        cap = next((e for e in edits if e["kind"] == "captions"), None)
        params = (cap or {}).get("params") or {}
        s = _num((cap or {}).get("srcStart"), 0.0)
        end = _edit_end(cap) if cap else None
        style = _caption_style(ctx, params)
        words, timing = caption_words(ctx, plan.tl, style, s, end if end is not None else math.inf)
        if not words:
            raise EngineError("No timed words to caption. Transcribe the recording first.")
        _, _, fits = caption_lane(ctx, style)
        cues = build_cues(words, min(style["maxChars"], fits), style["maxLines"], max_words=style["maxWords"],
                          joins=_hard_joins(plan.tl), hold=style["holdSec"], first_cue_at_zero=style["firstCueAtZero"],
                          fps=plan.tl.fps)
    fps = plan.tl.fps
    lines = ["WEBVTT\n"] if fmt == "vtt" else []
    prev = 0
    for i, cue in enumerate(cues, 1):
        f0 = max(prev, int(math.floor(cue["start"] * fps)))
        f1 = max(f0 + 1, int(math.ceil(cue["end"] * fps)))
        prev = f1
        text = "\n".join(line.upper() if style["uppercase"] else line for line in cue["lines"])
        a, b = f0 / fps, f1 / fps
        if fmt == "vtt":
            lines.append(f"{_srt_time(a, '.')} --> {_srt_time(b, '.')}\n{text}\n")
        else:
            lines.append(f"{i}\n{_srt_time(a)} --> {_srt_time(b)}\n{text}\n")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(lines))
    return {"outputPath": str(out), "format": fmt, "cues": len(cues), "captionTiming": timing}


def _marker_text(e: dict[str, Any]) -> tuple[str, str]:
    params = e.get("params") or {}
    label = str(e.get("label") or e["kind"])
    detail = {k: v for k, v in params.items() if k not in ("keyframes",) and not isinstance(v, (dict, list))}
    note = (str(e.get("reason") or "") + " " + json.dumps(detail, sort_keys=True)).strip()
    return f"{e['kind']}: {label}"[:120], note[:900]


def export_timeline(doc: dict[str, Any], out: Path, fmt: str, *, source: Path,
                    include_proposed: bool = False) -> dict[str, Any]:
    """FCPXML or OTIO carrying the plan where the format can represent it, markers for the rest."""
    src_doc = {**doc, "media": "source", "source": str(source)}
    with tempfile.TemporaryDirectory(prefix="vibe-export-") as tmpd:
        ctx = make_ctx(src_doc, source, None, Path(tmpd))
        edits = active_edits(src_doc, include_proposed)
        if fmt == "fcpxml":
            # The FCPXML spine plays each piece at 1x with hard cuts; speed and transitions become markers.
            flat = [e for e in edits if e["kind"] != "transition"]
            flat = [({**e, "kind": "move"} if e["kind"] == "move" else e) for e in flat if e["kind"] != "speed"]
            plan = resolve(ctx, flat)
            return _export_fcpxml(plan, edits, source, out)
        plan = resolve(ctx, edits)
        return _export_otio(plan, edits, source, out)


def _export_fcpxml(plan: Plan, edits: list[dict[str, Any]], source: Path, out: Path) -> dict[str, Any]:
    tl = plan.tl
    cut = {"cutRanges": [{"id": f"p{i:04d}", "srcStart": p.src0, "srcEnd": p.src1, "kept": True,
                          "recStart": tl.sec(p.out0), "duration": p.src1 - p.src0, "text": ""}
                         for i, p in enumerate(tl.pieces)]}
    resolved = {r["id"]: r for r in plan.resolved}
    cutaways = []
    for e in edits:
        params = e.get("params") or {}
        r = resolved.get(e.get("id"))
        if r and e["kind"] in ("overlay", "graphic") and params.get("path") and Path(str(params["path"])).is_file() \
                and Path(str(params["path"])).suffix.lower() not in IMAGE_EXT:
            cutaways.append({"path": str(params["path"]), "start": r["windows"][0][0], "end": r["windows"][0][1],
                             "id": e.get("id")})
    motion_render.export_fcpxml(cut, source, out, [{"path": c["path"], "start": c["start"], "end": c["end"]} for c in cutaways])
    as_cutaway = {c["id"] for c in cutaways}
    # Re-read the file written a moment ago by export_fcpxml (our own output, not user input).
    root = ET.fromstring(out.read_text())
    src_info = probe(source)
    rate = motion_render._fps_fraction(float(src_info.get("fps") or 30.0), src_info.get("fpsRational"))
    spine = root.find(".//spine")
    clips = spine.findall("asset-clip") if spine is not None else []
    markers = 0
    for e in edits:
        if e.get("id") in as_cutaway or e["kind"] == "move":
            continue
        if e["kind"] in ("speed", "transition"):
            at, _ = tl.locate(_num(e.get("srcStart"), 0.0), "start")
        else:
            r = resolved.get(e.get("id"))
            at = r["windows"][0][0] if r else None
        if at is None or not clips:
            continue
        frame = motion_render._frames(at, rate)
        host = None
        for el in clips:
            off = Fraction(el.get("offset").rstrip("s")) * rate
            dur = Fraction(el.get("duration").rstrip("s")) * rate
            if off <= frame < off + dur:
                host = (el, int(off))
                break
        if host is None:
            host = (clips[-1], int(Fraction(clips[-1].get("offset").rstrip("s")) * rate))
        el, off = host
        start = int(Fraction(el.get("start", "0s").rstrip("s")) * rate)
        value, note = _marker_text(e)
        ET.SubElement(el, "marker", start=motion_render._t(start + max(0, frame - off), rate),
                      duration=motion_render._t(1, rate), value=value, note=note)
        markers += 1
    ET.indent(root)
    xml = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n' + ET.tostring(root, encoding="unicode")
    out.write_text(xml)
    verification = motion_render.verify_fcpxml(out)
    return {"outputPath": str(out), "format": "fcpxml", "clips": len(clips), "connected": len(cutaways),
            "markers": markers, "verification": verification}


def _export_otio(plan: Plan, edits: list[dict[str, Any]], source: Path, out: Path) -> dict[str, Any]:
    tl = plan.tl
    info = probe(source)
    rate = float(tl.rate)
    src_rate = motion_render._fps_fraction(float(info.get("fps") or 30.0), info.get("fpsRational"))
    available = motion_render._frames(info.get("videoDuration") or info["durationSec"], src_rate, "ceil")

    def rt(v: float, r: float = rate) -> dict[str, Any]:
        return {"OTIO_SCHEMA": "RationalTime.1", "rate": r, "value": v}

    def trange(start: float, dur: float, r: float = rate) -> dict[str, Any]:
        return {"OTIO_SCHEMA": "TimeRange.1", "start_time": rt(start, r), "duration": rt(dur, r)}

    def ref(path: Path, dur_frames: float | None = None) -> dict[str, Any]:
        return {"DEFAULT_MEDIA": {"OTIO_SCHEMA": "ExternalReference.1", "name": path.name, "metadata": {},
                                  "target_url": path.resolve().as_uri(),
                                  "available_range": trange(0, dur_frames) if dur_frames else None}}

    def clip(name: str, path: Path, start: float, dur: float, effects: list | None = None, meta: dict | None = None,
             avail: float | None = None) -> dict[str, Any]:
        return {"OTIO_SCHEMA": "Clip.2", "name": name, "enabled": True, "effects": effects or [], "markers": [],
                "metadata": {"vibe_edit": meta or {}}, "source_range": trange(start, dur),
                "media_references": ref(path, avail), "active_media_reference_key": "DEFAULT_MEDIA"}

    def gap(dur: float) -> dict[str, Any]:
        return {"OTIO_SCHEMA": "Gap.1", "name": "", "enabled": True, "effects": [], "markers": [], "metadata": {},
                "source_range": trange(0, dur)}

    def main_track(kind: str) -> dict[str, Any]:
        children: list[dict[str, Any]] = []
        track = tl.audio if kind == "Audio" and tl.audio else tl
        for i, p in enumerate(track.pieces):
            left = tl.joins[i - 1].frames if i > 0 else 0
            right = tl.joins[i].frames if i < len(tl.joins) else 0
            trim_l, trim_r = left / 2.0, right / 2.0
            # OTIO can carry a constant speed. Keep the length and mark the original curve.
            scalar = (p.src1 - p.src0) * rate / p.frames if p.ramp else p.speed
            src_start = p.src0 * rate + trim_l * scalar
            dur = p.frames - trim_l - trim_r
            effects = []
            if abs(scalar - 1.0) > 1e-6:
                effects.append({"OTIO_SCHEMA": "LinearTimeWarp.1", "name": "speed", "effect_name": "LinearTimeWarp",
                                "time_scalar": scalar, "metadata": {"vibe_edit": {"editId": p.speed_edit, "muted": p.mute}}})
            if i > 0 and left:
                j = tl.joins[i - 1]
                children.append({"OTIO_SCHEMA": "Transition.1", "name": j.kind, "transition_type": "SMPTE_Dissolve",
                                 "in_offset": rt(left / 2.0), "out_offset": rt(left / 2.0),
                                 "metadata": {"vibe_edit": {"editId": j.edit, "kind": j.kind, "direction": j.direction}}})
            children.append(clip(f"piece {i + 1}", source, src_start, dur, effects,
                                 {"srcStart": p.src0, "srcEnd": p.src1, "moved": p.moved, "copy": p.copy},
                                 available * rate / float(src_rate)))
        return {"OTIO_SCHEMA": "Track.1", "name": kind, "kind": kind, "enabled": True, "effects": [], "markers": [],
                "metadata": {}, "source_range": None, "children": children}

    resolved = {r["id"]: r for r in plan.resolved}

    def layer_track(name: str, kind: str, kinds: tuple[str, ...]) -> tuple[dict[str, Any] | None, set[str]]:
        items = []
        for e in edits:
            r = resolved.get(e.get("id"))
            params = e.get("params") or {}
            if e["kind"] not in kinds or not r or not params.get("path") or not Path(str(params["path"])).is_file():
                continue
            a, b = r["windows"][0][0], r["windows"][-1][1]
            items.append((a * rate, (b - a) * rate, e))
        if not items:
            return None, set()
        items.sort(key=lambda x: x[0])
        children, cursor, done = [], 0.0, set()
        for start, dur, e in items:
            if start < cursor - 1e-6:
                continue
            if start > cursor:
                children.append(gap(start - cursor))
            params = e.get("params") or {}
            children.append(clip(str(e.get("label") or e["kind"]), Path(str(params["path"])),
                                 _num(params.get("inSec"), 0.0) * rate, dur, meta={"editId": e.get("id"), "params": params}))
            cursor = start + dur
            done.add(str(e.get("id")))
        return ({"OTIO_SCHEMA": "Track.1", "name": name, "kind": kind, "enabled": True, "effects": [], "markers": [],
                 "metadata": {}, "source_range": None, "children": children}, done)

    tracks = [main_track("Video")]
    represented: set[str] = set()
    v2, done = layer_track("Overlays", "Video", ("overlay", "graphic"))
    if v2:
        tracks.append(v2)
        represented |= done
    if info["hasAudio"]:
        tracks.append(main_track("Audio"))
    for name, kinds in (("Music", ("music",)), ("Effects", ("sfx",))):
        tr, done = layer_track(name, "Audio", kinds)
        if tr:
            tracks.append(tr)
            represented |= done
    represented |= {str(e.get("id")) for e in edits if e["kind"] in ("move", "speed", "transition")
                    and (e.get("id") in resolved) and not (e["kind"] == "speed" and (e.get("params") or {}).get("rampSec"))}
    markers = []
    for e in edits:
        if str(e.get("id")) in represented:
            continue
        r = resolved.get(e.get("id"))
        if not r:
            continue
        a, b = r["windows"][0][0], r["windows"][-1][1]
        value, note = _marker_text(e)
        markers.append({"OTIO_SCHEMA": "Marker.2", "name": value, "color": "GREEN",
                        "marked_range": trange(a * rate, max(1.0, (b - a) * rate)), "comment": note,
                        "metadata": {"vibe_edit": {"editId": e.get("id"), "kind": e["kind"], "params": e.get("params") or {}}}})
    tracks[0]["markers"] = markers
    doc = {"OTIO_SCHEMA": "Timeline.1", "name": "Vibe Edit plan",
           "metadata": {"vibe_edit": {"version": "2.0.0", "durationSec": tl.sec(tl.total)}},
           "global_start_time": None,
           "tracks": {"OTIO_SCHEMA": "Stack.1", "name": "tracks", "enabled": True, "effects": [], "markers": [],
                      "metadata": {}, "source_range": None, "children": tracks}}
    out.write_text(json.dumps(doc, indent=2))
    return {"outputPath": str(out), "format": "otio", "clips": len(tl.pieces), "tracks": len(tracks),
            "markers": len(markers), "durationSec": round(tl.sec(tl.total), 6)}


# --------------------------------------------------------------------------- CLI

def _parse_range(text: str | None) -> tuple[float, float] | None:
    if not text:
        return None
    m = re.fullmatch(r"\s*([\d.]+)\s*[-:,]\s*([\d.]+)\s*", text)
    if not m:
        raise EngineError("--range must look like 12.5-20")
    a, b = float(m.group(1)), float(m.group(2))
    if b <= a:
        raise EngineError("--range end must be after its start")
    return a, b


def load_doc(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as exc:
        raise EngineError(f"cannot read plan file: {exc}") from exc
    if isinstance(data, list):
        data = {"edits": data}
    if not isinstance(data, dict):
        raise EngineError("the plan file must hold a JSON object")
    if "plan" in data and "edits" not in data and isinstance(data["plan"], dict):
        data = {**data, "edits": data["plan"].get("edits", [])}
    return data


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render")
    r.add_argument("plan")
    r.add_argument("--source")
    r.add_argument("--out", required=True)
    r.add_argument("--wav")
    r.add_argument("--range")
    r.add_argument("--preview", type=int)
    r.add_argument("--include-proposed", action="store_true")
    r.add_argument("--cache")
    r.add_argument("--analysis-cache", type=Path)
    r.add_argument("--layout", help="write the caption and title boxes this render drew (for QA)")
    r.add_argument("--target-lufs", type=float, help="measure the encoded mix and correct it to this loudness")
    pe = sub.add_parser("preview-edit")
    pe.add_argument("plan")
    pe.add_argument("--edit", required=True)
    pe.add_argument("--before", required=True)
    pe.add_argument("--after", required=True)
    pe.add_argument("--source")
    pe.add_argument("--pad", type=float, default=1.0)
    pe.add_argument("--preview", type=int, default=540)
    pe.add_argument("--cache")
    pe.add_argument("--analysis-cache", type=Path)
    t = sub.add_parser("timeline")
    t.add_argument("plan")
    t.add_argument("--source")
    t.add_argument("--include-proposed", action="store_true")
    c = sub.add_parser("captions")
    c.add_argument("plan")
    c.add_argument("--format", choices=["srt", "vtt"], default="srt")
    c.add_argument("--out", required=True)
    c.add_argument("--source")
    c.add_argument("--include-proposed", action="store_true")
    x = sub.add_parser("export")
    x.add_argument("plan")
    x.add_argument("--format", choices=["fcpxml", "otio"], required=True)
    x.add_argument("--out", required=True)
    x.add_argument("--source")
    x.add_argument("--include-proposed", action="store_true")
    args = ap.parse_args()
    try:
        doc = load_doc(Path(args.plan))
        source = Path(args.source) if getattr(args, "source", None) else None
        if args.cmd == "render":
            emit(render_plan(doc, Path(args.out), source=source, wav=Path(args.wav) if args.wav else None,
                             range_sec=_parse_range(args.range), preview_height=args.preview,
                             include_proposed=args.include_proposed, analysis_cache=args.analysis_cache, cache=Path(args.cache) if args.cache else None,
                             layout_out=Path(args.layout) if args.layout else None, target_lufs=args.target_lufs))
        elif args.cmd == "preview-edit":
            emit(preview_edit(doc, args.edit, Path(args.before), Path(args.after), source=source, pad=args.pad,
                              preview_height=args.preview, analysis_cache=args.analysis_cache, cache=Path(args.cache) if args.cache else None))
        elif args.cmd == "timeline":
            emit(timeline_report(doc, source=source, include_proposed=args.include_proposed))
        elif args.cmd == "captions":
            emit(caption_file(doc, Path(args.out), args.format, source=source, include_proposed=args.include_proposed))
        else:
            src = source or (Path(doc["source"]) if doc.get("source") else None)
            if not src:
                raise EngineError("--source is required for timeline exports")
            emit(export_timeline(doc, Path(args.out), args.format, source=src, include_proposed=args.include_proposed))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
    except Exception as exc:
        cause = " ".join(str(exc).split()) or type(exc).__name__
        raise SystemExit(f"ERROR Could not process the edit plan. Check the inputs and try again. {cause}") from None


if __name__ == "__main__":
    main()
