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
    args = ap.parse_args()
    try:
        ranges, _ = _load_ranges(args.ranges)
        emit(hear(Path(args.input), ranges, args.start, args.end, Path(args.out), args.fps, args.fade_ms))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
