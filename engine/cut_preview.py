"""Check a cut before it is rendered.

  python3 -m engine.cut_preview hear INPUT --ranges ranges.json --start 12.0 --end 18.0 --out clip.wav [--fps 30] [--fade-ms 5]

`hear` saves a short mono WAV of the cut as it would play: it reads only the parts of the recording
inside the window, joins them with the same fades a render applies, and lists the joins in the clip.
Times are seconds of the cut (kept ranges played in order), not of the recording.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
import tempfile
from bisect import bisect_left, bisect_right
from pathlib import Path
from typing import Any

from engine import cut_engine
from engine.common import EngineError, emit, ffmpeg, log, probe

MAX_CLIP_SEC = 10.0
# A piece cut short by the window is read this much past the window edge and trimmed back, so the
# fade a render puts only at a real join never lands inside the clip.
EDGE_MARGIN_SEC = 0.25
# Compressed sound needs a few frames before the first one used. Seeks land on whole seconds so the
# samples line up with a render's.
PREROLL_SEC = 0.25
READ_TAIL_SEC = 0.1


def played_pieces(ranges: list[dict[str, Any]], fps: float) -> list[tuple[float, float]]:
    """The spans of the recording a render of these ranges plays, in order."""
    kept, _ = cut_engine.drop_subframe_keeps(ranges, float(fps or 0.0))
    return [(float(a), float(b)) for a, b in cut_engine._merged_kept(kept)]


def cut_duration(pieces: list[tuple[float, float]]) -> float:
    return round(sum(b - a for a, b in pieces), 6)


def _piece_graph(index: int, start: float, end: float, fade_ms: float) -> str:
    """The render's own filter chain for one piece, on input `index`, with its labels made unique."""
    graph = cut_engine.filter_graph([(start, end)], False, True, fade_ms=fade_ms)
    graph = graph.replace("[0:a:0]", f"[{index}:a:0]")
    return re.sub(r"\[([A-Za-z_]\w*)\]", lambda m: f"[p{index}{m.group(1)}]", graph)


def hear_plan(pieces: list[tuple[float, float]], start: float, end: float, fade_ms: float = 5.0) -> dict[str, Any]:
    """What to read and how to join it for the window [start, end] on the cut clock."""
    total = cut_duration(pieces)
    if not pieces:
        raise EngineError("This cut keeps nothing. Put a range back before listening.")
    if end > total + 1e-3 or start >= total:
        raise EngineError(f"Time is past the end. Use a time between 0 and {round(total, 3)} seconds.")
    end = min(end, total)
    if end - start <= 1e-4:
        raise EngineError("Choose an end time after the start time.")
    if end - start > MAX_CLIP_SEC + 1e-6:
        raise EngineError(f"Choose a span of {MAX_CLIP_SEC:g} seconds or less.")
    inputs: list[dict[str, float]] = []
    spans: list[dict[str, float]] = []
    joins: list[dict[str, float]] = []
    parts: list[str] = []
    cut_at = 0.0
    for n, (a, b) in enumerate(pieces):
        d = b - a
        piece_start, cut_at = cut_at, cut_at + d
        if n and start + 1e-6 < piece_start < end - 1e-6:
            out = pieces[n - 1][1]
            joins.append({"offsetSec": round(piece_start - start, 3), "cutSec": round(piece_start, 3),
                          "srcOutSec": round(out, 3), "srcInSec": round(a, 3), "removedSec": round(a - out, 3)})
        u, v = max(start, piece_start) - piece_start, min(end, piece_start + d) - piece_start
        if v - u <= 1e-6:
            continue
        # Read the whole fade at a real edge of the piece; elsewhere read a margin and trim it off.
        s0 = a if u <= EDGE_MARGIN_SEC else a + u - EDGE_MARGIN_SEC
        e0 = b if d - v <= EDGE_MARGIN_SEC else a + v + EDGE_MARGIN_SEC
        seek = float(max(0, math.floor(s0 - PREROLL_SEC)))
        i = len(inputs)
        inputs.append({"seekSec": seek, "readSec": round(e0 - seek + READ_TAIL_SEC, 6)})
        lead = s0 - a
        parts.append(_piece_graph(i, s0 - seek, e0 - seek, fade_ms))
        parts.append(f"[p{i}aout]atrim=start={u - lead:.6f}:end={v - lead:.6f},asetpts=PTS-STARTPTS[w{i}]")
        spans.append({"offsetSec": round(max(start, piece_start) - start, 3), "srcStart": round(a + u, 3),
                      "srcEnd": round(a + v, 3)})
    parts.append("".join(f"[w{i}]" for i in range(len(inputs))) + f"concat=n={len(inputs)}:v=0:a=1[clip]")
    return {"inputs": inputs, "graph": ";\n".join(parts), "joins": joins, "spans": spans,
            "startSec": round(start, 3), "endSec": round(end, 3), "cutDurationSec": round(total, 3)}


def hear(src: Path, ranges: list[dict[str, Any]], start: float, end: float, out: Path,
         fps: float | None = None, fade_ms: float = 5.0) -> dict[str, Any]:
    """Save the window [start, end] of the cut as a mono WAV without rendering the cut."""
    if fps is None:
        fps = float(probe(src).get("fps") or 0.0)
    plan = hear_plan(played_pieces(ranges, fps), float(start), float(end), fade_ms)
    out.parent.mkdir(parents=True, exist_ok=True)
    args: list[str] = []
    for item in plan["inputs"]:
        args += ["-ss", f"{item['seekSec']:.6f}", "-t", f"{item['readSec']:.6f}", "-i", str(src)]
    args += ["-filter_complex", plan["graph"], "-map", "[clip]", "-vn",
             "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "1", str(out)]
    ffmpeg(args)
    return {"outputPath": str(out), "clock": "pending", "startSec": plan["startSec"], "endSec": plan["endSec"],
            "durationSec": round(plan["endSec"] - plan["startSec"], 3), "cutDurationSec": plan["cutDurationSec"],
            "joins": plan["joins"], "spans": plan["spans"]}


STRIP_WIDTH = 1000
STRIP_ROW_HEIGHT = 144
STRIP_PLOT_TOP = 38
STRIP_PLOT_HEIGHT = 96


def _draw_strip(src, ranges, rows, out, fps, fade_ms):
    from engine import motion_render, sounddet
    from engine.common import filters

    width, height = STRIP_WIDTH, STRIP_ROW_HEIGHT * len(rows)
    pixels = bytearray(b"\x10\x16\x20" * width * height)
    font = motion_render._font() if "drawtext" in filters() else None
    labels = []
    duration = cut_duration(played_pieces(ranges, fps))
    with tempfile.TemporaryDirectory(prefix="strip-") as folder:
        tmp = Path(folder)
        for index, row in enumerate(rows):
            center = row["cutSec"]
            start = max(0, center - .5)
            wav = tmp / "row.wav"
            hear(src, ranges, start, min(duration, center + .5), wav, fps, fade_ms)
            raw, sr = sounddet.read_wav_int16(wav)
            # Pad short ends so the join always lands in the middle of the row.
            raw = bytes(2 * round((start + .5 - center) * sr)) + raw
            raw = raw[:2 * sr].ljust(2 * sr, b"\0")
            levels = sounddet.window_db(raw, sr)
            row["levelsDbfs"] = [round(v, 1) for v in levels]
            samples = memoryview(raw).cast("h")
            top = index * STRIP_ROW_HEIGHT + STRIP_PLOT_TOP
            mid = top + STRIP_PLOT_HEIGHT // 2

            def line(x, y0, y1, color):
                for y in range(y0, y1 + 1):
                    pos = (y * width + x) * 3
                    pixels[pos:pos + 3] = color

            last = None
            for x in range(width):
                peak = max(map(abs, samples[x * sr // width:(x + 1) * sr // width]))
                radius = min(47, round(peak * 47 / 32768))
                line(x, mid - radius, mid + radius, b"\x44\xb5\xd4")
                db = levels[x * len(levels) // width]
                y = top + round(min(1, max(0, -db / 72)) * 94)
                line(x, min(last or y, y), max(last or y, y) + 1, b"\xff\xcb\x66")
                last = y
            line(width // 2, top, top + 95, b"\xff\xff\xff")
            if font:
                label = tmp / f"{index}.txt"
                text = f"{index + 1}    {center:.3f} s    {row['verdict'].upper()}     {row['before'][-30:]}  |  {row['after'][:30]}"
                label.write_text(" ".join(text.split()), encoding="utf8")
                labels.append(f"drawtext=fontfile='{motion_render._esc(font)}':textfile='{motion_render._esc(label)}':"
                              f"expansion=none:fontcolor=white:fontsize=18:x=10:y={top - 29}")
        frame = tmp / "frame.rgb"
        frame.write_bytes(pixels)
        out.parent.mkdir(parents=True, exist_ok=True)
        ffmpeg(["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-i", str(frame),
                *(["-vf", ",".join(labels)] if labels else []), "-frames:v", "1", "-q:v", "2", str(out)])
    return {"width": width, "height": height, "labeled": bool(labels), "outputPath": str(out)}


def join_strip(src: Path, ranges: list[dict], words: list[dict], out: Path, *, fps=None, count=8,
               order="worst", dismissed=None, fade_ms=5.0) -> dict[str, Any]:
    """Rank the review's join edges, then decode only the selected rows for the picture."""
    if not 1 <= count <= 12 or order not in ("worst", "time"):
        raise EngineError("Choose 1 to 12 joins and order by worst or time.")
    if fps is None:
        fps = float(probe(src).get("fps") or 0)
    pieces = played_pieces(ranges, fps)
    if len(pieces) < 2:
        return {"joinsTotal": 0, "shown": 0, "rows": [], "order": order, "outputPath": None,
                "message": "This cut has no joins."}
    review = cut_engine.review_ranges(src, ranges, words)
    issues = sorted((it for it in review["items"] if it["severity"] in ("fix", "check")), key=lambda it: it["atSec"])
    times = [it["atSec"] for it in issues]
    rank = {"fix": 0, "check": 1, "ok": 2, "dismissed": 3}
    rows = []
    elapsed = 0.0
    for (a, b), (c, d) in zip(pieces, pieces[1:]):
        elapsed += b - a
        hits = sorted({i for t in (b, c) for i in range(bisect_left(times, t - .02), bisect_right(times, t + .02))})
        mark = next((m for m in dismissed or [] if abs(m["srcOutSec"] - b) <= .0006
                     and abs(m["srcInSec"] - c) <= .0006), None)
        if mark:
            # A dismissal cannot hide a repeated word or a different review item at this edge.
            kinds = {"edge_in_sound", "tail_contact", "head_contact", "connected_cut"}
            hits = [i for i in hits if issues[i]["kind"] not in kinds or
                    min(abs(times[i] - b), abs(times[i] - c)) > .0006]
        verdict = min((issues[i]["severity"] for i in hits), key=rank.get, default="dismissed" if mark else "ok")
        messages = [issues[i]["message"] for i in hits]
        if mark:
            messages.append("Dismissed: " + (mark.get("reason") or "Checked by ear"))
        rows.append({"srcOutSec": b, "srcInSec": c, "cutSec": round(elapsed, 6), "removedSec": round(c - b, 6),
                     "verdict": verdict, "issues": messages, "bounds": (a, d)})
    if order == "worst":
        rows.sort(key=lambda r: rank[r["verdict"]])
    shown = rows[:count]
    for n, row in enumerate(shown, 1):
        a, d = row.pop("bounds")
        row["n"] = n
        row["before"] = " ".join([w["word"] for w in words if a <= (w["start"] + w["end"]) / 2 < row["srcOutSec"]][-5:])
        row["after"] = " ".join([w["word"] for w in words if row["srcInSec"] <= (w["start"] + w["end"]) / 2 < d][:5])
    return {"joinsTotal": len(rows), "shown": len(shown), "rows": shown, "order": order,
            **_draw_strip(src, ranges, shown, out, fps, fade_ms)}


def _load_ranges(path: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
    data = json.loads(Path(path).read_text())
    if isinstance(data, dict):
        return data["cutRanges"], data.get("words")
    return data, None


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    h = sub.add_parser("hear")
    h.add_argument("input")
    h.add_argument("--ranges", required=True)
    h.add_argument("--start", type=float, required=True)
    h.add_argument("--end", type=float, required=True)
    h.add_argument("--out", required=True)
    h.add_argument("--fps", type=float, default=None)
    h.add_argument("--fade-ms", type=float, default=5.0)
    strip = sub.add_parser("strip")
    strip.add_argument("input")
    strip.add_argument("--ranges", required=True)
    strip.add_argument("--out", required=True)
    args = ap.parse_args()
    try:
        if args.cmd == "strip":
            data = json.loads(Path(args.ranges).read_text())
            emit(join_strip(Path(args.input), data["cutRanges"], data["words"], Path(args.out), **data["options"]))
            return
        ranges, _ = _load_ranges(args.ranges)
        emit(hear(Path(args.input), ranges, args.start, args.end, Path(args.out), args.fps, args.fade_ms))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
