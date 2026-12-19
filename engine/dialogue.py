"""Dialogue helpers for the first-cut planner: transcript hygiene, pause splitting, join placement
and a final review of the planned cut.

These run between transcription and rendering:

  clean_transcript     drop decoder ghosts (zero-length word piles, repeated lines over room tone)
  split_at_pauses      find real pauses inside word runs whose timestamps touch
  snap_to_valleys      move a cut that sits in connected speech to the quietest nearby point
  merge_small_gaps     never make a jump cut that removes less than a level's minimum
  review_cut           flag joins and lines a person should check before export

Everything is measured on the 5 ms RMS envelope from engine/sounddet.py, so it adapts to the
room tone of each recording.
"""

from __future__ import annotations

import bisect
import math
import re
import string
from contextvars import ContextVar
from typing import Any, Iterable

from engine import sounddet

english_rules = ContextVar("english_rules", default=True)

_PUNCT = string.punctuation + "“”‘’…—–"
GHOST_WORD_SEC = 0.025          # a word shorter than this carries no acoustic evidence
MIN_SEC_PER_SYLLABLE = 0.055    # fastest plausible speech
SENTENCE_GAP_SEC = 0.45
SLIVER_SEC = 0.08               # a kept piece shorter than this plays as a flash between two cuts
LOOP_MIN_REPEATS = 3            # a phrase said this often back to back may be a decoder loop
LOOP_MAX_PHRASE_WORDS = 12
LOOP_FLAG_REPEATS = 4           # with speech under it, a phrase said this often in a row is listed for review
LOOP_FLAG_SINGLE_WORD = 6       # ... and a single word this often ("no no no no" is ordinary speech)
_OPENERS = {"so", "and", "the", "a", "an", "i", "but", "now", "then", "okay", "ok", "alright", "well", "um", "uh",
            "like", "yeah", "you", "it", "this", "that", "to", "of", "in"}
_STOP = {"a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with", "is", "it", "that", "this",
         "so", "be", "are", "was", "were", "i", "we", "you", "they", "he", "she", "um", "uh", "just", "like", "really",
         "very", "can", "do", "your", "my", "our", "their", "its", "if", "then", "there", "here", "have", "has"}


def norm(word: str) -> str:
    return word.lower().strip(_PUNCT).replace("’", "'")


# A line that asks the viewer to act: the call to action a video ends on.
_CALL_TO_ACTION = [
    r"\bcheck (?:it |this |that |them |him |her )?out\b", r"\bsearch (?:it|for|up|that|this)\b", r"\bsubscribe\b",
    r"\bfollow (?:me|us|along|for)\b", r"\blink (?:is )?(?:in|below|down)\b", r"\bin the description\b",
    r"\bcomment\b", r"\bdownload\b", r"\binstall\b", r"\bsign up\b", r"\bgive (?:your|it|the|them)\b",
    r"\btell (?:it|your|them)\b", r"\bhead (?:over|to)\b", r"\bgo to\b", r"\bvisit\b", r"\bgrab\b",
    r"\bjoin\b", r"\bclick\b", r"\bhit (?:the|that)\b", r"\bgithub\b", r"\.com\b", r"\btry it\b",
    r"\bwalk you through\b", r"\bup and running\b",
]


# Verbs that open an instruction to the viewer ("Open the file.", "Search it up.").
IMPERATIVE_VERBS = {"use", "try", "open", "click", "go", "make", "start", "stop", "add", "set", "put", "pick", "write",
                    "run", "turn", "keep", "check", "take", "get", "build", "save", "avoid", "don't", "dont", "never",
                    "remember", "look", "find", "do", "call", "ask", "choose", "record", "film", "cut", "export",
                    "upload", "post", "drop", "move", "watch", "read", "learn", "test", "skip", "plan", "follow",
                    "search", "tell", "give", "subscribe", "comment", "share", "download", "install", "visit", "grab",
                    "join", "type", "paste", "copy", "head", "hit", "sign", "register", "create", "enter", "select",
                    "press", "tap", "scroll", "log", "send", "reply", "connect", "launch", "load", "unzip", "update",
                    "upgrade", "restart"}
# Words that can come before the verb of a step ("Next, choose the plan.", "Then open it.").
STEP_LEAD_INS = {"next", "then", "now", "so", "just", "and", "also", "first", "finally", "lastly", "after", "that",
                 "okay", "ok", "alright", "simply"}


def leading_verb(tokens: list[str]) -> str:
    """The first word of a step after any lead-in words, lowercased and stripped of punctuation."""
    if not english_rules.get():
        return ""
    for tok in tokens:
        word = tok.lower().strip(".,!?;:\"'")
        if word and word not in STEP_LEAD_INS:
            return word
    return ""


def is_call_to_action(text: str) -> bool:
    """True for a line that asks the viewer to do something: search it up, check it out, tell it to."""
    if not english_rules.get():
        return False
    low = text.lower().replace("’", "'")
    return any(re.search(pat, low) for pat in _CALL_TO_ACTION)


def ends_sentence(word: str) -> bool:
    return word.rstrip().rstrip("\"'”’)")[-1:] in ".?!"


def syllables(word: str) -> int:
    if not english_rules.get():
        return 1
    t = re.sub(r"[^a-z0-9]", "", word.lower())
    digits = len(re.findall(r"[0-9]", t))
    letters = re.sub(r"[^a-z]", "", t)
    if letters.endswith("e") and len(letters) > 2:
        letters = letters[:-1]
    return max(1, digits + len(re.findall(r"[aeiouy]+", letters)))


def sentences(words: list[dict[str, Any]], gap: float = SENTENCE_GAP_SEC) -> list[list[int]]:
    """Index groups split on terminal punctuation or a pause."""
    out: list[list[int]] = []
    cur: list[int] = []
    for i, w in enumerate(words):
        if cur:
            prev = words[cur[-1]]
            if ends_sentence(prev["word"]) or w["start"] - prev["end"] >= gap:
                out.append(cur)
                cur = []
        cur.append(i)
    if cur:
        out.append(cur)
    return out


def _sound_overlap(sounds: list[dict[str, Any]], t0: float, t1: float) -> float:
    total = 0.0
    for s in sounds:
        if s["end"] <= t0:
            continue
        if s["start"] >= t1:
            break
        total += max(0.0, min(t1, s["end"]) - max(t0, s["start"]))
    return total


# --------------------------------------------------------------------------- transcript hygiene

def _silence_phrase(text: str) -> bool:
    if not english_rules.get():
        return False
    phrase = " ".join(re.findall(r"[^\W_]+", text.casefold()))
    return (not phrase or phrase in {"you", "please subscribe", "like and subscribe", "see you next time"}
            or bool(re.fullmatch(r"(?:thanks|thank you)(?: (?:very much|so much|for watching|for viewing|for listening))?",
                                 phrase))
            or bool(re.match(r"(?:subtitles|captions|translated|transcribed|transcription) by\b", phrase)))


def repeated_phrases(words: list[dict[str, Any]], min_repeats: int = LOOP_MIN_REPEATS) -> list[dict[str, int]]:
    """Phrases said `min_repeats` or more times back to back, as {"start": word index, "length": words
    in the phrase, "count": times said}. The shortest repeating unit wins and runs never overlap.

    A decoder that carries its earlier text can get stuck on one phrase. Real speech repeats too
    ("no, no, no"), so the caller decides from the sound under each saying.
    """
    toks = [norm(w["word"]) for w in words]
    out: list[dict[str, int]] = []
    i, n = 0, len(toks)
    while i < n:
        found = None
        for length in range(1, LOOP_MAX_PHRASE_WORDS + 1):
            if i + length * min_repeats > n or not toks[i + length - 1]:
                break
            phrase = toks[i:i + length]
            count, k = 1, i + length
            while toks[k:k + length] == phrase:
                count += 1
                k += length
            if count >= min_repeats:
                found = {"start": i, "length": length, "count": count}
                break
        if found:
            out.append(found)
            i += found["length"] * found["count"]
        else:
            i += 1
    return out


def loop_notes(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Review notes for a phrase the transcript says many times in a row with sound under it.

    The speaker may have said it, or the decoder may have looped over other words. Only a person
    can tell, so the words stay and the stretch is listed.
    """
    notes = []
    for run in repeated_phrases(words, LOOP_FLAG_REPEATS):
        if run["length"] == 1 and run["count"] < LOOP_FLAG_SINGLE_WORD:
            continue
        first = words[run["start"]]
        last = words[run["start"] + run["length"] * run["count"] - 1]
        phrase = " ".join(w["word"].strip() for w in words[run["start"]:run["start"] + run["length"]])
        notes.append({"atSec": round(first["start"], 3), "kind": "transcript_loop", "severity": "check",
                      "message": f"The transcript says \"{phrase[:60]}\" {run['count']} times in a row from "
                                 f"{first['start']:.1f} to {last['end']:.1f} s. Play it. If the speaker did not repeat "
                                 "it, the transcript is wrong here: cut by time, not by words."})
    return notes


def clean_transcript(words: list[dict[str, Any]], sounds: list[dict[str, Any]], duration: float
                     ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Remove decoder ghosts. Returns (kept_words, dropped_lines).

    A decoder can pile a whole sentence onto one timestamp, repeat the last line over room
    tone at the end of a file, or loop on one phrase through a quiet stretch. Those words have no
    sound under them, and treating them as a "later take" throws away the real line. A line is
    dropped when most of its words have no length, or when the sound under it is far shorter than
    its syllables need. In a phrase said three or more times back to back, each saying needs its
    own sound.
    """
    if not words:
        return words, []
    words = [w for w in words if w["start"] < duration - 0.005]
    keep = [True] * len(words)
    dropped: list[dict[str, Any]] = []
    for line in sentences(words):
        ws = [words[i] for i in line]
        ghost = sum(1 for w in ws if w["end"] - w["start"] < GHOST_WORD_SEC)
        span0, span1 = ws[0]["start"], ws[-1]["end"]
        need = MIN_SEC_PER_SYLLABLE * sum(syllables(w["word"]) for w in ws)
        heard = _sound_overlap(sounds, span0 - 0.05, span1 + 0.05)
        # Even a one-word echo can look like a retake. Require silence before dropping it.
        tail = line[-1] == len(words) - 1 and len(ws) <= 4 and line[0] >= len(ws)
        previous = words[line[0] - len(ws):line[0]] if tail else []
        echo = tail and span0 >= previous[-1]["end"] and all(
            norm(a["word"]) == norm(b["word"]) for a, b in zip(previous, ws))
        reason = None
        if len(ws) >= 3 and ghost / len(ws) >= 0.5:
            reason = "words have no length"
        elif not heard and (echo or _silence_phrase(" ".join(w["word"] for w in ws))):
            reason = "repeated ending over silence" if echo else "decoder phrase over silence"
        elif len(ws) >= 3 and sounds and heard < 0.35 * need:
            reason = "no speech under the words"
        if reason:
            for i in line:
                keep[i] = False
            dropped.append({"start": round(span0, 3), "end": round(span1, 3), "reason": reason,
                            "text": " ".join(w["word"] for w in ws).strip()})
    for run in repeated_phrases(words) if sounds else []:
        gone: list[list[int]] = []
        for r in range(run["count"] + 1):
            idx = list(range(run["start"] + r * run["length"], run["start"] + (r + 1) * run["length"]))
            ws = [words[i] for i in idx] if r < run["count"] else []
            need = MIN_SEC_PER_SYLLABLE * sum(syllables(w["word"]) for w in ws)
            if ws and all(keep[i] for i in idx) \
                    and _sound_overlap(sounds, ws[0]["start"] - 0.05, ws[-1]["end"] + 0.05) < 0.35 * need:
                gone.append(idx)
                continue
            if gone:  # one entry for each unbroken stretch of sayings with no sound
                first, last = words[gone[0][0]], words[gone[-1][-1]]
                dropped.append({"start": round(first["start"], 3), "end": round(last["end"], 3),
                                "reason": "repeated phrase with no speech under it", "count": len(gone),
                                "text": " ".join(words[i]["word"] for i in gone[0]).strip()})
                for i in (i for group in gone for i in group):
                    keep[i] = False
                gone = []
    out = [dict(w) for w, k in zip(words, keep) if k]
    return out, sorted(dropped, key=lambda d: d["start"])


# --------------------------------------------------------------------------- pauses and joins

def _run_is_quiet(full_db: list[float], win: float, t0: float, t1: float, quiet_max: float) -> bool:
    """True when nearly all of t0..t1 (edges trimmed) sits at or under quiet_max."""
    a, b = int((t0 + 0.02) / win), int((t1 - 0.02) / win)
    seg = sorted(full_db[max(0, a):max(0, b)])
    if not seg:
        return True
    return seg[min(len(seg) - 1, int(len(seg) * 0.9))] <= quiet_max


def _level(full_db: list[float], win: float, t: float) -> float:
    """Peak of the 15 ms around t, steady enough to follow a decay or an onset."""
    i = int(t / win)
    seg = full_db[max(0, i - 1):i + 2]
    return max(seg) if seg else sounddet.FLOOR_DB


def speech_end_after(full_db: list[float], win: float, t: float, floor: float, decay: float = 0.12,
                     burst_max: float = 0.16) -> float:
    """Where a word's sound really ends after `t`, the point it fell under the sound line.

    Follows the decay for up to `decay` seconds while it stays above `floor` and keeps falling.
    After a dip of up to 120 ms, a burst of up to 160 ms is a stop release ("work", "that") or a
    voiced tail ("-ing") and belongs to the word. Steady noise, a new rise without a dip, or a
    longer event (a breath) ends the scan.
    """
    end, k = t, t
    low = _level(full_db, win, t)
    while k < t + decay:
        lvl = _level(full_db, win, k)
        if lvl <= floor or lvl > low + 6.0:
            break
        end, low = k + win, min(low, lvl)
        k += win
    else:
        return end  # still above the floor after the decay window: room noise, not the word
    if _level(full_db, win, k) > floor:
        return end  # a new rise without a dip
    # a stop can show a short blip before its real release ("prompt": closure, tick, closure,
    # burst), so follow up to two closure-and-burst cycles
    for _ in range(2):
        j = k
        while j < k + 0.12 and _level(full_db, win, j) <= floor:
            j += win
        if j >= k + 0.12:
            break
        b = j
        while b < j + 0.2 and _level(full_db, win, b) > floor:
            b += win
        if b - j > burst_max:
            break
        end = k = b
    return end


def speech_start_before(full_db: list[float], win: float, t: float, floor: float, onset: float = 0.12) -> float:
    """Where a word's sound really starts before `t`: soft onsets ("and", "h", "f") sit under
    the sound line. Follows the onset back for up to `onset` seconds while it stays above
    `floor` and keeps falling."""
    start, k = t, t - win
    low = _level(full_db, win, t)
    while k > max(0.0, t - onset):
        lvl = _level(full_db, win, k)
        if lvl <= floor or lvl > low + 6.0:
            break
        start, low = k, min(low, lvl)
        k -= win
    return start


def pause_runs(quiet_runs: list[dict[str, float]], min_pause: float, full_db: list[float] | None = None,
               win: float = 0.005, quiet_max: float | None = None,
               word_spans: list[tuple[float, float]] | None = None, soft_floor: float | None = None
               ) -> list[tuple[float, float]]:
    """Measured pauses as (end of the sound before, start of the sound after).

    A run below the sound line that lasts `min_pause` is a pause candidate: no consonant
    closure inside a word lasts that long. Guards, when the audio is given: a run that holds a
    whole word with sound under it is speech (a soft trailing "there"); a run that holds the
    middle of a word must sit near room tone (`quiet_max`), so soft words in a noisy room stay;
    and each edge follows the word's real decay, stop release or soft onset down to the
    pause's own floor, never into breath or room noise.
    """
    runs = [q for q in quiet_runs if q["end"] - q["start"] >= min_pause]
    if not (full_db and quiet_max is not None):
        return [(q["start"], q["end"]) for q in runs]
    spans = sorted(word_spans or [])
    mids = [(a + b) / 2 for a, b in spans]
    heard = soft_floor if soft_floor is not None else quiet_max

    def holds_mid(q: dict[str, float]) -> bool:
        i = bisect.bisect_left(mids, q["start"] + 0.02)
        return i < len(mids) and mids[i] < q["end"] - 0.02

    def holds_whole(q: dict[str, float]) -> bool:
        i = bisect.bisect_left(spans, (q["start"] - 0.02, -1.0))
        # measure only the part of the word inside the run: recognizer times run 80 to 140 ms
        # off, so a word placed in a pause often reaches into the speech on either side
        return any(b - a >= 0.06 and b <= q["end"] + 0.02
                   and min(b, q["end"]) - max(a, q["start"]) >= 0.07
                   and sounddet.level_between(full_db, win, max(a, q["start"]) + 0.02, min(b, q["end"]) - 0.02,
                                              "max") > heard
                   for a, b in spans[i:i + 4] if a < q["end"])

    out = []
    for q in runs:
        if spans and (holds_whole(q) or (holds_mid(q) and not _run_is_quiet(full_db, win, q["start"], q["end"], quiet_max))):
            continue
        left, right = q["start"], q["end"]
        if soft_floor is not None:
            seg = sorted(full_db[int(q["start"] / win):int(q["end"] / win)])
            floor = max(soft_floor, (seg[len(seg) // 2] + 4.0) if seg else soft_floor)
            left = speech_end_after(full_db, win, q["start"], floor)
            right = speech_start_before(full_db, win, q["end"], floor)
        if right - left >= min_pause * 0.6:
            out.append((left, right))
    return out


def cut_pauses(kept: list[list[float]], pauses: list[tuple[float, ...]], tail_margin: float = 0.03,
               head_margin: float = 0.03, keep_air: float = 0.0) -> list[list[float]]:
    """Remove measured pauses from inside kept pieces, leaving small margins (and at least
    `keep_air` seconds of the pause) so decays and onsets stay whole. A pause given as
    (left, right, tail) or (left, right, tail, head) uses its own margins, e.g. more room after a
    sentence ends or before a soft onset."""
    out: list[list[float]] = []
    for s, e in kept:
        pieces = [[s, e]]
        for pause in pauses:
            left, right = pause[0], pause[1]
            tail = pause[2] if len(pause) > 2 else tail_margin
            head = pause[3] if len(pause) > 3 else head_margin
            last = pieces[-1]
            if left <= last[0] + 0.02 or right >= last[1] - 0.02:
                continue
            c0, c1 = left + tail, right - head
            extra = max(0.0, keep_air - (tail + head))
            c0, c1 = c0 + extra / 2, c1 - extra / 2
            if c1 - c0 < 0.04:
                continue
            pieces[-1:] = [[last[0], c0], [c1, last[1]]]
        out.extend(pieces)
    return out


def split_at_pauses(groups: list[list[Any]], quiet_runs: list[dict[str, float]], min_pause: float,
                    full_db: list[float] | None = None, win: float = 0.005,
                    quiet_max: float | None = None, word_spans: list[tuple[float, float]] | None = None,
                    soft_floor: float | None = None) -> list[list[Any]]:
    """Split [start, end, soft_head, artic_tail] groups at measured pauses (see pause_runs)."""
    if not quiet_runs:
        return groups
    pauses = pause_runs(quiet_runs, min_pause, full_db, win, quiet_max, word_spans, soft_floor)
    out: list[list[Any]] = []
    for g in groups:
        s, e = g[0], g[1]
        cursor = s
        inside = [(a, b) for a, b in pauses if a > s + 0.02 and b < e - 0.02]
        if not inside:
            out.append(g)
            continue
        head = g[2]
        for a, b in inside:
            out.append([cursor, a, head, True])
            cursor = b
            head = True
        out.append([cursor, e, head, g[3]])
    return out


def _smoothed(full_db: list[float], i: int, k: int = 1) -> float:
    lo, hi = max(0, i - k), min(len(full_db), i + k + 1)
    seg = full_db[lo:hi]
    return 10 * math.log10(max(1e-12, sum(10 ** (v / 10) for v in seg) / max(1, len(seg))))


def valley(full_db: list[float], win: float, t: float, reach: float) -> float:
    """Quietest point within +-reach of t (10-15 ms smoothing)."""
    if not full_db:
        return t
    a = max(0, int((t - reach) / win))
    b = min(len(full_db) - 1, int(math.ceil((t + reach) / win)))
    if b <= a:
        return t
    best_i, best_v = int(round(t / win)), float("inf")
    for i in range(a, b + 1):
        v = _smoothed(full_db, i)
        # prefer the point nearest the original boundary when two valleys tie within 1 dB
        v += abs(i * win - t) * 4.0
        if v < best_v:
            best_v, best_i = v, i
    return round(best_i * win, 4)


def snap_to_valleys(kept: list[list[float]], fences: Iterable[tuple[float, float]], full_db: list[float],
                    win: float, reach: float = 0.05) -> list[list[float]]:
    """Edges that touch a removed take, filler or marker sit between two words in running speech.
    Move each such edge to the quietest point nearby so the join falls in the natural gap."""
    fence_edges = sorted({round(x, 4) for f in fences for x in f})
    if not fence_edges:
        return kept
    out = []
    for s, e in kept:
        if any(abs(s - f) < 0.012 for f in fence_edges) and s > 0:
            s = min(e - win, valley(full_db, win, s, reach))
        if any(abs(e - f) < 0.012 for f in fence_edges):
            e = max(s + win, valley(full_db, win, e, reach))
        out.append([s, e])
    return out


def merge_small_gaps(kept: list[list[float]], min_gap: float, fences: Iterable[tuple[float, float]]
                     ) -> tuple[list[list[float]], int]:
    """Join kept pieces separated by less than `min_gap` of plain silence.

    Cutting the picture to save a few hundredths of a second makes a jump cut for nothing. Gaps
    that hold a removed take, filler, marker or breath (a fence) always stay out.
    """
    fences = list(fences)
    out: list[list[float]] = []
    merged = 0
    for s, e in kept:
        if out and s - out[-1][1] < min_gap and not any(f0 < s and f1 > out[-1][1] for f0, f1 in fences):
            out[-1][1] = max(out[-1][1], e)
            merged += 1
        else:
            out.append([s, e])
    return out, merged


# --------------------------------------------------------------------------- restarts

def restart_after_pause(a_toks: list[str], b_toks: list[str], gap: float) -> bool:
    """B restarts A after a reset pause, possibly with different wording.

    "If you're entering the game of AI video editing ..." (pause) "If you're trying to get into
    the AI video editing game ..." shares its opening words and the main content words. Both
    are complete, so the older test for false starts misses it. The pause before B matters:
    speakers reset before a new take, while rhetorical repetition flows on without one.
    """
    if not english_rules.get() or gap < 1.2 or len(a_toks) < 4 or len(b_toks) < 4:
        return False
    prefix = 0
    while prefix < min(len(a_toks), len(b_toks)) and a_toks[prefix] == b_toks[prefix]:
        prefix += 1
    if prefix < 2 or all(t in _OPENERS for t in a_toks[:prefix]) and prefix < 3:
        return False
    a_c = {t for t in a_toks if t not in _STOP}
    b_c = {t for t in b_toks[: max(len(a_toks) + 6, 12)] if t not in _STOP}
    shared = a_c & b_c
    return len(shared) >= 3 and len(shared) >= 0.35 * max(1, min(len(a_c), len(b_c)))


def acoustic_support(sounds: list[dict[str, Any]], words: list[dict[str, Any]], idx: list[int]) -> float:
    """0..1: how much of the speech a take's words need is actually heard."""
    if not idx or not sounds:
        return 1.0
    need = MIN_SEC_PER_SYLLABLE * sum(syllables(words[i]["word"]) for i in idx)
    heard = _sound_overlap(sounds, words[idx[0]]["start"] - 0.05, words[idx[-1]]["end"] + 0.05)
    return max(0.0, min(1.0, heard / max(need, 1e-3)))


# --------------------------------------------------------------------------- review

def _kept_words(words: list[dict[str, Any]], s: float, e: float) -> list[dict[str, Any]]:
    return [w for w in words if s <= (w["start"] + w["end"]) / 2 < e]


def _joined_kept(ranges: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Kept ranges with touching neighbours joined: a range split only to carry its own label
    (a take, a proposal) plays straight through, so it makes no join."""
    out: list[dict[str, Any]] = []
    for r in ranges:
        if not r["kept"]:
            continue
        if out and abs(r["srcStart"] - out[-1]["srcEnd"]) <= 1e-4:
            out[-1] = {**out[-1], "srcEnd": r["srcEnd"]}
        else:
            out.append({**r})
    return out


def review_cut(ranges: list[dict[str, Any]], words: list[dict[str, Any]] | None, full_db: list[float],
               win: float, room_p99: float, line: float, duration: float,
               extra: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Checks a person should see before export. Each item has a source time, kind, message and
    severity (info, check, fix). `extra` adds items the planner found on the way."""
    items: list[dict[str, Any]] = list(extra or [])
    words = words or []
    for r in ranges:
        if r["kept"] and r.get("proposed") and r.get("proposal"):
            items.append({"atSec": round(r["srcStart"], 3), "kind": "proposal", "severity": "check",
                          "rangeId": r.get("id"), "message": r["proposal"]})
        elif not r["kept"] and r.get("reviewNote"):
            items.append({"atSec": round(r["srcStart"], 3), "kind": "removed_for_review", "severity": "check",
                          "rangeId": r.get("id"), "message": r["reviewNote"]})
    kept = _joined_kept(ranges)
    # Speech sits well above the sound line; breaths and room noise sit around it. Flag a join only
    # when the level on both sides is clearly voiced (above the line, short of loud speech).
    speech = sounddet.percentile(full_db, 90) if full_db else line
    contact = max(line, min(line + 3.0, speech - 6.0))

    def level(t0: float, t1: float) -> float:
        return sounddet.level_between(full_db, win, t0, t1, "max") if full_db else sounddet.FLOOR_DB

    removed_label = {"retake", "mistake", "filler", "command"}
    for a, b in zip(kept, kept[1:]):
        gap_ranges = [r for r in ranges if not r["kept"] and r["srcStart"] >= a["srcEnd"] - 1e-6 and r["srcEnd"] <= b["srcStart"] + 1e-6]
        labelled = any(r.get("reason") in removed_label for r in gap_ranges)
        end, start = a["srcEnd"], b["srcStart"]
        # sound still running past the cut
        if level(end, end + 0.02) > contact and level(end - 0.02, end) > contact:
            items.append({"atSec": round(end, 3), "kind": "connected_cut" if labelled else "tail_contact",
                          "severity": "check" if labelled else "fix",
                          "message": "Cut falls inside running speech; play the join." if labelled
                          else "A word may still be sounding at this cut."})
        if start > 0 and level(start - 0.02, start) > contact and level(start, start + 0.02) > contact and not labelled:
            items.append({"atSec": round(start, 3), "kind": "head_contact", "severity": "fix",
                          "message": "The next line may start before this cut."})
        aw, bw = _kept_words(words, a["srcStart"], a["srcEnd"]), _kept_words(words, b["srcStart"], b["srcEnd"])
        if aw and bw:
            last, first = norm(aw[-1]["word"]), norm(bw[0]["word"])
            if last and last == first and last not in {"no", "yes", "very", "really"}:
                items.append({"atSec": round(end, 3), "kind": "repeat_across_join", "severity": "fix",
                              "message": f"'{last}' is said on both sides of this cut."})
            removed_sec = start - end
            if (not ends_sentence(aw[-1]["word"]) and removed_sec >= 1.0 and labelled
                    and bw[0]["word"].strip()[:1].isupper() and first not in {"i"}):
                items.append({"atSec": round(end, 3), "kind": "dangling_line", "severity": "check",
                              "message": f"The line ending '{' '.join(w['word'] for w in aw[-4:])}' stops mid-sentence "
                                         "before a removed take."})
    # pauses left inside kept pieces
    for r in kept:
        if not full_db:
            break
        i0, i1 = int(r["srcStart"] / win), int(r["srcEnd"] / win)
        run = 0
        for i in range(i0, min(i1, len(full_db))):
            if full_db[i] < room_p99 + 6.0:
                run += 1
                continue
            if run * win >= 0.8:
                items.append({"atSec": round(i * win - run * win, 3), "kind": "long_pause_kept", "severity": "info",
                              "message": f"{run * win:.1f} s pause kept."})
            run = 0
    # opening and ending
    real = [w for w in words if w["end"] - w["start"] >= GHOST_WORD_SEC]
    if real and kept:
        last_line = sentences(real)[-1]
        lw = [real[i] for i in last_line]
        w0, w1 = lw[-1]["start"], lw[-1]["end"]
        heard = sum(max(0.0, min(r["srcEnd"], w1) - max(r["srcStart"], w0)) for r in kept)
        if heard < min(0.1, 0.3 * (w1 - w0)):
            items.append({"atSec": round(lw[0]["start"], 3), "kind": "final_line_removed", "severity": "check",
                          "message": "The last spoken line is not in the cut: '"
                                     + " ".join(w["word"] for w in lw)[:80] + "'."})
        tail_words = _kept_words(words, kept[-1]["srcStart"], kept[-1]["srcEnd"])
        if tail_words and not ends_sentence(tail_words[-1]["word"]):
            items.append({"atSec": round(kept[-1]["srcEnd"], 3), "kind": "ends_mid_sentence", "severity": "check",
                          "message": "The video ends mid-sentence."})
    for r in kept:
        dur = r["srcEnd"] - r["srcStart"]
        no_word = bool(words) and not _kept_words(words, r["srcStart"], r["srcEnd"])
        if dur < SLIVER_SEC:
            # A piece this short plays as a flash between two jump cuts.
            items.append({"atSec": round(r["srcStart"], 3), "kind": "sliver", "severity": "fix",
                          "message": f"Only {dur:.3f} s kept here, which plays as a flash. Cut it "
                                     f"(vibe_cut_span {r['srcStart']:.6f} to {r['srcEnd']:.6f}) or keep the footage next to it."})
            continue
        if r is not kept[0] and (dur < 0.35 or (dur < 0.5 and no_word)):
            items.append({"atSec": round(r["srcStart"], 3), "kind": "short_piece", "severity": "check",
                          "message": f"Only {dur:.2f} s kept between two cuts"
                                     + (", with no words in it." if no_word else ".")})
    items.sort(key=lambda x: x["atSec"])
    counts: dict[str, int] = {}
    for it in items:
        counts[it["severity"]] = counts.get(it["severity"], 0) + 1
    return {"items": items, "counts": counts, "joins": max(0, len(kept) - 1)}
