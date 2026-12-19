"""Caption timing and transcript checks.

Speech-to-text word starts often absorb the quiet before a word, so captions drawn
from them run early. This module measures the dialogue's own sound and moves each
word start onto the spoken onset:

  1. The media's mono audio is split into 5 ms windows (RMS, dBFS).
  2. The sound line is the cut engine's own calibrated line (sounddet.sound_line):
     room tone (quietest fifth of windows, 99th percentile) plus 16.3 dB, or the
     speech level minus 30 dB for footage with no pauses.
  3. A word whose reported start sits in quiet moves forward to the first sustained
     sound (4 of 6 windows above the line) before its end. A word that starts inside
     sound moves back to the rise that began it, if that rise is within 0.12 s.
  4. Starts stay in order and never pass the word's end.

A timing check then reports how far the caption starts sit from the sound
(median offset and the share of words more than 0.10 s off).

The transcript check flags problems that reach burned captions: hidden characters,
empty words, words that contain a space, a comma before a capital, a sentence that
ends without punctuation, low-confidence words, words a cut edge splits and (with
--media) kept words with no voice under them. It checks every word the captions show,
including a word whose midpoint was cut but which keeps enough of itself to show.
Every flag carries the word index and a one-line fix.

Usage:
  python3 -m engine.captions snap MEDIA --words words.json [--out snapped.json]
  python3 -m engine.captions check --words words.json [--ranges cut.json] [--media SOURCE] [--cache DIR]
  python3 -m engine.captions voiced MEDIA --spans spans.json [--cache DIR]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import statistics
import tempfile
import unicodedata
from array import array
from pathlib import Path
from typing import Any, Callable, Sequence

from engine import sounddet
from engine.common import EngineError, emit, extract_wav, log

WIN_SEC = sounddet.WINDOW_MS / 1000.0
ENV_RATE = 8000
SUSTAIN = 4  # windows above the line ...
SUSTAIN_OF = 6  # ... within this many windows (20 ms of sound within 30 ms)
BACK_SEC = 0.12  # how far a start inside sound may move back to its rise
FORWARD_MAX_SEC = 0.9  # how far a start in quiet may move forward
TAIL_SEC = 0.08  # a start on the last moments of the previous sound looks past it
MIN_WORD_SEC = 0.04


# --------------------------------------------------------------------------- sound envelope

class Envelope:
    """5 ms RMS levels of one media file plus its sound line."""

    def __init__(self, dbs: Sequence[float], line_offset_db: float = sounddet.DEFAULT_LINE_OFFSET_DB) -> None:
        self.dbs = list(dbs)
        self.win = WIN_SEC
        # The same calibrated line as the cut engine, including footage with no pauses.
        cal = sounddet.sound_line(self.dbs, self.win, line_offset_db)
        self.room_median, self.room_p99 = cal["roomMedian"], cal["roomP99"]
        self.line = cal["line"]
        self.no_pauses = cal["noPauses"]
        self.duration = len(self.dbs) * self.win
        loud = sum(1 for v in self.dbs if v >= self.line)
        # Quiet can only mean "not heard" when the line splits the recording into sound and quiet.
        self.reliable = not cal["digitalSilence"] and 0 < loud < len(self.dbs)

    def idx(self, t: float) -> int:
        return min(max(0, int(math.floor(t / self.win + 1e-9))), max(0, len(self.dbs) - 1))

    def loud(self, i: int) -> bool:
        return 0 <= i < len(self.dbs) and self.dbs[i] >= self.line

    def sustained(self, i: int) -> bool:
        """Sound starts at window i and holds for 20 ms within the next 30 ms."""
        if not self.loud(i):
            return False
        return sum(1 for k in range(i, min(len(self.dbs), i + SUSTAIN_OF)) if self.loud(k)) >= SUSTAIN

    def quiet_before(self, i: int, n: int = 2) -> bool:
        return all(not self.loud(k) for k in range(max(0, i - n), i)) and i > 0

    def any_sound(self, a: float, b: float) -> bool:
        return any(self.loud(k) for k in range(self.idx(a), self.idx(b) + 1))

    def voiced_sec(self, a: float, b: float) -> float:
        """Seconds of sound above the line between a and b."""
        if b <= a:
            return 0.0
        return sum(1 for k in range(self.idx(a), self.idx(b - 1e-9) + 1) if self.loud(k)) * self.win

    def in_sound(self, t: float) -> bool:
        """The voice runs across t: the windows on both sides of it are above the line."""
        k = self.idx(t)
        return self.loud(k - 1) and self.loud(k)


def envelope_for(media: Path, cache: Path | None = None) -> Envelope:
    """Levels of the media's audio, cached per file and modification time."""
    stat = media.stat()
    key = hashlib.sha1(f"{media.resolve()}|{stat.st_mtime_ns}|{stat.st_size}|{ENV_RATE}".encode()).hexdigest()[:16]
    store = cache / f"env-{key}.f32" if cache else None
    if store and store.is_file():
        data = array("f")
        data.frombytes(store.read_bytes())
        return Envelope(data)
    with tempfile.TemporaryDirectory(prefix="vibe-env-") as tmpd:
        wav = extract_wav(media, Path(tmpd) / "a.wav", ENV_RATE)
        raw, sr = sounddet.read_wav_int16(wav)
    dbs = sounddet.window_db(raw, sr, sounddet.WINDOW_MS)
    if store:
        try:
            store.parent.mkdir(parents=True, exist_ok=True)
            store.write_bytes(array("f", dbs).tobytes())
        except OSError:
            pass
    return Envelope(dbs)


# --------------------------------------------------------------------------- onset snapping

def find_onset(env: Envelope, start: float, end: float, lo: float = 0.0, hi: float = math.inf) -> float | None:
    """Spoken onset for a word reported at [start, end], inside [lo, hi]. None when no rise is found,
    or when the recording gives no reliable split between sound and quiet (timings then stay intact)."""
    if not env.dbs or not env.reliable:
        return None
    hi = min(hi, env.duration)
    i0 = env.idx(max(lo, start))
    if env.loud(i0):
        # Inside sound: the rise that began it, if close behind.
        k = i0
        floor = env.idx(max(lo, start - BACK_SEC))
        while k > floor and env.loud(k - 1):
            k -= 1
        if k > floor and env.quiet_before(k) and env.sustained(k):
            return k * env.win
        if k == floor and k > 0 and not env.loud(k - 1) and env.sustained(k):
            return k * env.win
        # The start sits on the tail of the previous sound: if that sound stops within
        # TAIL_SEC, this word begins at the next rise.
        j, last = i0, env.idx(min(hi, start + TAIL_SEC))
        while j <= last and env.loud(j):
            j += 1
        if j > last or j >= len(env.dbs):
            return None
        i0 = j
    stop = env.idx(min(hi, end - MIN_WORD_SEC / 2, start + FORWARD_MAX_SEC))
    for k in range(i0, stop + 1):
        if env.sustained(k):
            return k * env.win
    return None


def snap_words(env: Envelope, words: list[dict[str, Any]],
               bounds: Callable[[int, dict[str, Any]], tuple[float, float]] | None = None) -> list[dict[str, Any]]:
    """Copies of ``words`` with each start on its spoken onset. ``bounds`` limits each search (media time)."""
    out: list[dict[str, Any]] = []
    for i, w in enumerate(words):
        s, e = float(w["start"]), float(w["end"])
        lo, hi = bounds(i, w) if bounds else (0.0, math.inf)
        if i:
            # Never reach back into the previous word: a short word before this one is not its onset.
            lo = max(lo, float(words[i - 1]["end"]) - 0.03)
        onset = find_onset(env, s, e, lo, hi)
        new = dict(w)
        if onset is not None:
            new["start"] = min(onset, e - MIN_WORD_SEC)
            new["snapped"] = round(new["start"] - s, 4)
        if out and new["start"] < out[-1]["start"] + 0.02:
            new["start"] = min(e - 0.01, out[-1]["start"] + 0.02)
        out.append(new)
    return out


def timing_report(env: Envelope, words: Sequence[dict[str, Any]], *, median_limit: float = 0.05,
                  late_limit: float = 0.10, share_limit: float = 0.05) -> dict[str, Any]:
    """Check every start against its acoustic onset or, in running speech, its original word time.

    A render supplies measured onsets on the output clock, before any manual offset.
    Keep the two sources separate in the report. Missing evidence is never a zero offset.
    """
    offsets: list[float] = []
    onsets = transcript = 0
    for i, w in enumerate(words):
        t, e = float(w["start"]), float(w["end"])
        if "onset" in w:
            onset = w["onset"]
        else:
            lo = float(words[i - 1]["end"]) - 0.03 if i else 0.0
            onset = find_onset(env, float(w.get("transcriptStart", t)), e, lo)
        if onset is not None:
            offsets.append(t - onset)
            onsets += 1
        elif "transcriptStart" in w:
            offsets.append(t - float(w["transcriptStart"]))
            transcript += 1
    coverage = {"checkedWords": len(words), "onsetWords": onsets, "transcriptWords": transcript,
                "unmeasurableWords": len(words) - len(offsets)}
    if not offsets:
        return {**coverage, "medianOffsetSec": None, "over010Share": None, "passed": not words}
    median = statistics.median(offsets)
    share = sum(1 for o in offsets if abs(o) > late_limit) / len(offsets)
    return {**coverage, "medianOffsetSec": round(median, 4), "over010Share": round(share, 4),
            "passed": abs(median) <= median_limit and share <= share_limit}


# --------------------------------------------------------------------------- transcript check

HIDDEN = re.compile("[\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]")
END_PUNCT = ".?!…"
I_WORDS = {"i", "i'm", "i've", "i'll", "i'd", "i’m", "i’ve", "i’ll", "i’d"}


def clean_word(text: str) -> str:
    """Remove hidden and control characters, then collapse spaces."""
    text = HIDDEN.sub("", str(text))
    text = "".join(ch for ch in text if ch in " \t" or unicodedata.category(ch)[0] != "C")
    return re.sub(r"\s+", " ", text).strip()


def _capital(word: str) -> bool:
    core = word.strip("\"'“”‘’([")
    return bool(core) and core[0].isupper() and core.lower().rstrip(".,!?;:") not in I_WORDS


def _join_after(words: list[dict[str, Any]], ranges: list[dict[str, Any]]) -> set[int]:
    """Indexes of words that open a kept range after removed material (the first word heard after a cut)."""
    kept = sorted((r for r in ranges if r.get("kept")), key=lambda r: float(r.get("recStart", r["srcStart"])))
    out: set[int] = set()
    for prev, cur in zip(kept, kept[1:]):
        if abs(float(prev["srcEnd"]) - float(cur["srcStart"])) <= 1e-3:
            continue
        first = None
        for i, w in enumerate(words):
            mid = (float(w["start"]) + float(w["end"])) / 2
            if float(cur["srcStart"]) - 0.05 <= mid < float(cur["srcEnd"]):
                first = i
                break
        if first is not None:
            out.add(first)
    return out


GHOST_CONFIDENCE = 0.3  # below this a word may not have been spoken at all
EDGE_CUT_SEC = 0.05  # a cut edge that takes at least this much of a kept word splits it
MIN_VOICED_SEC = 0.04  # a kept word needs this much sound under it to be heard
LABEL_SLACK_SEC = 0.1  # word labels can end before the voice does


def _near_cut(ws: float, we: float, ranges: list[dict[str, Any]], kept: list[dict[str, Any]]) -> bool:
    """A cut lies within LABEL_SLACK_SEC of the word, so a kept piece of it may hold no voice."""
    lo = min(float(r["srcStart"]) for r in ranges)
    hi = max(float(r["srcEnd"]) for r in ranges)
    a, b = max(lo, ws - LABEL_SLACK_SEC), min(hi, we + LABEL_SLACK_SEC)
    covered = sum(max(0.0, min(b, r["srcEnd"]) - max(a, r["srcStart"])) for r in kept)
    return covered < (b - a) - 1e-6


def _heard_sec(env: "Envelope", ws: float, we: float, kept: list[dict[str, Any]]) -> float:
    """Seconds of voice the cut keeps under a word, allowing for a label that ends early."""
    return sum(env.voiced_sec(max(ws, r["srcStart"]), min(we + LABEL_SLACK_SEC, r["srcEnd"])) for r in kept
               if r["srcStart"] < we + LABEL_SLACK_SEC and r["srcEnd"] > ws)


def _kept_part(w: dict[str, Any], kept: list[dict[str, Any]]) -> tuple[float, float] | None:
    """The source span of a word that plays after the cut, by the caption rule (midpoint kept, or at
    least MIN_WORD_OVERLAP_SEC of it kept). None when the captions drop the word. A word with no
    length whose time is kept is shown (for a moment), so it is checked too."""
    from engine.motion_render import range_for_word
    if not kept:
        return float(w["start"]), float(w["end"])
    r = range_for_word(kept, {"start": float(w["start"]), "end": float(w["end"])})
    if r is None:
        return None
    a, b = max(float(w["start"]), float(r["srcStart"])), min(float(w["end"]), float(r["srcEnd"]))
    return (a, b) if b >= a else None


def _merged_kept(ranges: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Kept ranges in source order with touching ones joined: they play as one piece, so a word
    across the boundary between them is whole."""
    out: list[dict[str, Any]] = []
    for r in sorted((r for r in ranges if r.get("kept")), key=lambda r: float(r["srcStart"])):
        a, b = float(r["srcStart"]), float(r["srcEnd"])
        if out and abs(a - out[-1]["srcEnd"]) <= 1e-4:
            out[-1]["srcEnd"] = max(out[-1]["srcEnd"], b)
        else:
            out.append({**r, "srcStart": a, "srcEnd": b})
    return out


def check_transcript(words: list[dict[str, Any]], ranges: list[dict[str, Any]] | None = None, *,
                     pause: float = 0.6, min_confidence: float = 0.5, limit: int = 40,
                     env: "Envelope | None" = None) -> dict[str, Any]:
    """Problems that would show in captions, each with the word index and a one-line fix.

    A word is checked when the captions show it: its midpoint is kept, or enough of it is kept
    (the same rule the captions use). With env (the source's sound levels), a kept word next to a
    cut with no voice under it is flagged as not heard, and a cut edge inside a word's voice is
    flagged as splitting it."""
    issues: list[dict[str, Any]] = []
    joins = _join_after(words, ranges or []) if ranges else set()
    kept_ranges = _merged_kept(ranges or [])
    parts = {i: _kept_part(w, kept_ranges) for i, w in enumerate(words)}

    def heard(i: int) -> bool:
        return parts[i] is not None

    def add(i: int, kind: str, message: str, fix: str) -> None:
        w = words[i]
        if kind in (w.get("dismissedIssues") or {}):
            return
        issues.append({"index": i, "word": str(w.get("word", "")), "startSec": round(float(w.get("start", 0.0)), 3),
                       "kind": kind, "message": message, "fix": fix})

    order = [i for i in range(len(words)) if heard(i)]
    use_sound = env is not None and env.reliable
    for pos, i in enumerate(order):
        w = words[i]
        raw = str(w.get("word", ""))
        text = clean_word(raw)
        a, b = parts[i]  # type: ignore[misc]
        ws, we = float(w["start"]), float(w["end"])
        # Only next to a cut: a soft word inside uncut speech is still spoken, and confidence covers the rest.
        silent = (bool(text) and use_sound and kept_ranges and _near_cut(ws, we, ranges or [], kept_ranges)
                  and _heard_sec(env, ws, we, kept_ranges) < min(MIN_VOICED_SEC, (we - ws) / 2))  # type: ignore[arg-type]
        if silent:
            add(i, "silent_word", f'"{text}" has no voice under it in the cut, so the caption shows a word nobody hears.',
                f"Listen at {a:.2f} s. Cut that piece with vibe_cut_span or delete the word.")
        elif text and use_sound and kept_ranges:
            # Labels often run into the quiet around a word, so only an edge inside the voice splits it.
            edges = [t for t, part in ((a, a - ws), (b, we - b)) if part >= EDGE_CUT_SEC and env.in_sound(t)]  # type: ignore[union-attr]
            if edges:
                add(i, "cut_edge_word", f'A cut edge at {edges[0]:.2f} s lands inside "{text}", so only part of it plays.',
                    f"Listen at {edges[0]:.2f} s. Keep or cut the whole word with vibe_cut_span, or dismiss if it sounds whole.")
        if raw != text and text and (HIDDEN.search(raw) or any(unicodedata.category(c)[0] == "C" for c in raw if c not in " \t")):
            add(i, "hidden_character", "This word holds a hidden character that shows as extra space.",
                "Save the transcript again with vibe_fix_transcript; hidden characters are removed on save.")
        if not text:
            add(i, "empty_word", "This word is empty.", f"Delete it: {{\"index\": {i}, \"op\": \"delete\"}}.")
            continue
        if " " in text:
            add(i, "word_with_space", f"\"{text}\" is two words in one slot, so the caption highlight drifts.",
                f"Split it: {{\"index\": {i}, \"op\": \"split\", \"replace\": \"{text}\"}}.")
        conf = w.get("confidence", w.get("probability"))
        if isinstance(conf, (int, float)) and conf < GHOST_CONFIDENCE:
            add(i, "possible_ghost", f'"{text}" may not have been spoken ({conf:.2f}).',
                f"Listen at {float(w['start']):.2f} s. Delete the word only if it is absent.")
        elif isinstance(conf, (int, float)) and conf < min_confidence:
            add(i, "low_confidence", f"\"{text}\" was hard to hear ({conf:.2f}).",
                f"Listen at {float(w['start']):.2f} s and fix the spelling if needed.")
        nxt = order[pos + 1] if pos + 1 < len(order) else None
        if nxt is None:
            if text[-1] not in END_PUNCT and len(order) > 3:
                add(i, "end_punctuation", "The last caption ends without punctuation.",
                    f"Add a period: {{\"index\": {i}, \"replace\": \"{text}.\"}}.")
            continue
        after = clean_word(str(words[nxt].get("word", "")))
        if not after:
            continue
        gap = float(words[nxt]["start"]) - float(w["end"])
        if nxt == i + 1 and text[-1].isalpha() and re.match(r"^[-‐‑][^\W\d_]", after):
            add(i, "split_word", f'"{text} {after}" looks like one hyphenated word.',
                f'Check the spelling and merge if correct: {{"index": {i}, "op": "merge"}}.')
        # A name or model number can start just after a cut. A comma alone often separates names.
        new_sentence = _capital(after) and not any(c.isdigit() for c in after)
        starter = after.lower().rstrip(".,!?") in {"and", "but", "so", "then", "now", "it", "this", "that",
                                                    "we", "you", "he", "she", "they", "the", "what", "how", "why"}
        if text.endswith(",") and new_sentence and starter:
            add(nxt, "comma_before_capital", f"\"{text} {after}\" has a comma before a capital.",
                f"End the sentence ({{\"index\": {i}, \"replace\": \"{text[:-1]}.\"}}) or lowercase \"{after}\".")
        elif text[-1] not in END_PUNCT + ",;:" and new_sentence and (nxt in joins or gap >= pause):
            where = "at a cut" if nxt in joins else "before a pause"
            add(i, "end_punctuation", f"\"{text} {after}\" starts a new sentence {where} with no period.",
                f"Add a period: {{\"index\": {i}, \"replace\": \"{text}.\"}}.")
    kinds: dict[str, int] = {}
    for x in issues:
        kinds[x["kind"]] = kinds.get(x["kind"], 0) + 1
    return {"count": len(issues), "kinds": kinds, "issues": issues[:limit], "truncated": len(issues) > limit}


def voiced_spans(env: Envelope, spans: list[dict[str, Any]], look_ahead: float = 0.5) -> dict[str, Any]:
    """Seconds of voice in each span, and where the voice next starts after it (within look_ahead)."""
    out = []
    for sp in spans:
        a, b = float(sp["srcStart"]), float(sp["srcEnd"])
        nxt = next((k * env.win for k in range(env.idx(b), env.idx(b + look_ahead) + 1) if env.loud(k)), None)
        out.append({"srcStart": a, "srcEnd": b, "voicedSec": round(env.voiced_sec(a, b), 3),
                    "nextVoiceSec": None if nxt is None else round(nxt, 3)})
    return {"reliable": env.reliable, "minVoicedSec": MIN_VOICED_SEC, "spans": out}


# --------------------------------------------------------------------------- CLI

def _load_words(path: str) -> list[dict[str, Any]]:
    data = json.loads(Path(path).read_text())
    words = data.get("words") if isinstance(data, dict) else data
    if not isinstance(words, list):
        raise EngineError("the words file must hold a list of words or {\"words\": [...]}")
    return [w for w in words if isinstance(w, dict) and "start" in w and "end" in w]


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("snap")
    s.add_argument("media")
    s.add_argument("--words", required=True)
    s.add_argument("--out")
    c = sub.add_parser("check")
    c.add_argument("--words", required=True)
    c.add_argument("--ranges")
    c.add_argument("--media", help="source media; kept words with no voice under them are flagged")
    c.add_argument("--cache", help="folder for the cached sound levels")
    v = sub.add_parser("voiced", help="seconds of voice in each source span")
    v.add_argument("media")
    v.add_argument("--spans", required=True, help='JSON list of {"srcStart", "srcEnd"}')
    v.add_argument("--cache")
    args = ap.parse_args()
    try:
        if args.cmd == "voiced":
            spans = json.loads(Path(args.spans).read_text())
            emit(voiced_spans(envelope_for(Path(args.media), Path(args.cache) if args.cache else None), spans))
            return
        words = _load_words(args.words)
        if args.cmd == "snap":
            env = envelope_for(Path(args.media))
            snapped = snap_words(env, words)
            report = timing_report(env, [{**s, "transcriptStart": w["start"]} for s, w in zip(snapped, words)])
            result = {"words": snapped, "moved": sum(1 for w in snapped if w.get("snapped")), "timing": report}
            if args.out:
                Path(args.out).write_text(json.dumps(result))
            emit(result)
        else:
            ranges = None
            if args.ranges:
                data = json.loads(Path(args.ranges).read_text())
                ranges = data.get("cutRanges") if isinstance(data, dict) else data
            env = None
            if args.media and Path(args.media).is_file():
                try:
                    env = envelope_for(Path(args.media), Path(args.cache) if args.cache else None)
                except (EngineError, OSError) as exc:
                    log(f"Sound levels unavailable, so silent words are not checked: {exc}")
            emit(check_transcript(words, ranges, env=env))
    except (EngineError, OSError, ValueError) as exc:
        raise SystemExit(f"ERROR {exc}")


if __name__ == "__main__":
    main()
