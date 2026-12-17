"""Story tools on top of a cut: fit to a target length, find cold-open hooks, find sponsor reads.

All three read the current cut (cutRanges + words JSON, as the server stores it) and work on
whole sentences, so nothing is ever cut mid-thought.

usage:
  python3 -m engine.story fit    --ranges cut.json --target 60 [--keep-first 2] [--keep-last 1]
  python3 -m engine.story hooks  --ranges cut.json [--count 5]
  python3 -m engine.story sponsor --ranges cut.json

One JSON object on stdout. `fit` returns proposed cutRanges with the dropped sentences removed
(reason "trim"); nothing is applied until the caller saves them.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

from engine import cut_engine, dialogue
from engine.common import emit

HEAD_PAD = 0.04
TAIL_PAD = 0.085

# Hedges, as filler use only: "what kind of tool" and "do whatever works" say something.
_HEDGES = {
    "i think": r"\bi think\b",
    "kind of": r"(?<!what )(?<!this )(?<!that )(?<!the )(?<!a )(?<!any )(?<!some )(?<!which )(?<!every )\bkind of\b",
    "sort of": r"(?<!what )(?<!this )(?<!that )(?<!the )(?<!a )(?<!any )(?<!some )(?<!which )(?<!every )\bsort of\b",
    "basically": r"\bbasically\b",
    "you know": r"(?<!do )(?<!if )(?<!did )(?<!would )(?<!when )\byou know\b(?! (?:how|what|where|why|who|that|the|it|this)\b)",
    "i mean": r"\bi mean\b",
    "like i said": r"\blike i said\b",
    "to be honest": r"\bto be honest\b",
    "pretty much": r"\bpretty much\b",
    "or something": r"\bor something\b",
    "and stuff": r"\band stuff\b",
    "or whatever": r"\bor whatever\b",
    "whatever": r"(?<!or )\bwhatever[.!?]*$",
    "i guess": r"\bi guess\b",
    "real quick": r"\breal quick\b",
}
_ORDINALS = {"first", "firstly", "second", "secondly", "third", "thirdly", "fourth", "fifth", "sixth", "seventh",
             "next", "finally", "lastly", "one", "two", "three", "four", "five", "six", "seven", "step", "tip",
             "number", "1", "2", "3", "4", "5", "6", "7"}
_NUMBER_WORDS = {"one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
                 "twenty", "thirty", "fifty", "hundred", "thousand", "million", "billion", "percent", "half",
                 "double", "twice", "times"}
_IMPERATIVES = {"use", "try", "open", "click", "go", "make", "start", "stop", "add", "set", "put", "pick", "write",
                "run", "turn", "keep", "check", "take", "get", "build", "save", "avoid", "don't", "dont", "never",
                "remember", "look", "find", "do", "call", "ask", "choose", "record", "film", "cut", "export",
                "upload", "post", "drop", "move", "watch", "read", "learn", "test", "skip", "plan", "follow",
                "search", "tell", "give", "subscribe", "comment", "share", "download", "install", "visit", "grab",
                "join", "type", "paste", "copy", "head", "hit"}
_TRANSITIONS = {"so", "and", "but", "now", "okay", "alright", "anyway", "also", "then"}
_HOOK_WORDS = {"secret", "mistake", "mistakes", "wrong", "never", "nobody", "everyone", "stop", "only", "best",
               "worst", "fastest", "biggest", "first", "free", "instead", "actually", "truth", "problem",
               "why", "how", "exactly", "change", "changed", "broke", "broken", "save", "saves", "faster",
               "better", "real", "surprising", "most", "hard", "easy", "money", "million", "thousand"}
_SPONSOR_CUES = [r"\bsponsor(?:ed|s)?\b", r"brought to you by", r"\bpartner(?:ed|ing)? with\b", r"\bthanks to\b",
                 r"\bpromo code\b", r"\buse (?:my )?code\b", r"\bcode [A-Z0-9]{3,}\b", r"\b\d{1,2}% off\b",
                 r"\bfree trial\b", r"link (?:is )?in the description", r"\bcheck (?:them|it) out\b",
                 r"\bsign up\b", r"\bfirst \d+ (?:people|users)\b"]


# --------------------------------------------------------------------------- shared

def load(path: str | Path) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    data = json.loads(Path(path).read_text())
    ranges = data["cutRanges"] if isinstance(data, dict) else data
    words = (data.get("words") if isinstance(data, dict) else None) or []
    return ranges, words


def kept_words(ranges: list[dict[str, Any]], words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    kept = [(r["srcStart"], r["srcEnd"]) for r in ranges if r["kept"]]
    out = []
    for w in words:
        mid = (w["start"] + w["end"]) / 2
        if any(s <= mid < e for s, e in kept):
            out.append(w)
    return out


def hedges_in(text: str) -> list[str]:
    low = text.lower().strip()
    return [name for name, pat in _HEDGES.items() if re.search(pat, low)]


def sentence_list(words: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Whole sentences. With punctuation in the transcript, only a full stop (or a long silence that
    must be a missing one) ends a sentence; without any, a clear pause does."""
    ends = sum(1 for w in words if dialogue.ends_sentence(w["word"]))
    gap = 2.5 if ends >= max(1, len(words) // 80) else 0.8
    out = []
    for idx in dialogue.sentences(words, gap=gap):
        ws = [words[i] for i in idx]
        text = " ".join(w["word"].strip() for w in ws).strip()
        out.append({"start": ws[0]["start"], "end": ws[-1]["end"], "text": text,
                    "tokens": [dialogue.norm(w["word"]) for w in ws if dialogue.norm(w["word"])],
                    "words": [w["word"].strip() for w in ws]})
    return out


def opens_list_item(sent: dict[str, Any]) -> bool:
    toks = sent["tokens"]
    return bool(toks) and (toks[0] in _ORDINALS or (len(toks) > 1 and toks[0] in {"the", "and", "so"}
                                                    and toks[1] in _ORDINALS))


def list_blocks(sents: list[dict[str, Any]]) -> list[tuple[int, int]]:
    """Runs of sentences that open with list markers ("First", "Step two", "Next", "Finally"): two or more
    such openers no more than three sentences apart. Returns (first, last) sentence indexes."""
    openers = [i for i, s in enumerate(sents) if opens_list_item(s)]
    blocks: list[list[int]] = []
    for i in openers:
        if blocks and i - blocks[-1][1] <= 3:
            blocks[-1][1] = i
        else:
            blocks.append([i, i])
    return [(a, b) for a, b in blocks if b > a]


def output_time(ranges: list[dict[str, Any]], t0: float, t1: float) -> float:
    """Seconds of output that source span t0..t1 occupies in the current cut."""
    return sum(max(0.0, min(r["srcEnd"], t1) - max(r["srcStart"], t0)) for r in ranges if r["kept"])


def remove_spans(ranges: list[dict[str, Any]], spans: list[tuple[float, float]], reason: str,
                 words: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Mark source spans as removed; ranges stay contiguous and keep their ids where unsplit."""
    out: list[dict[str, Any]] = []
    used = {r["id"] for r in ranges}
    for r in sorted(ranges, key=lambda x: x["srcStart"]):
        pieces = [(r["srcStart"], r["srcEnd"], r["kept"], r.get("reason"))]
        if r["kept"]:
            for s0, s1 in spans:
                nxt = []
                for a, b, k, why in pieces:
                    if not k or s1 <= a or s0 >= b:
                        nxt.append((a, b, k, why))
                        continue
                    if s0 > a:
                        nxt.append((a, s0, True, why))
                    nxt.append((max(a, s0), min(b, s1), False, reason))
                    if s1 < b:
                        nxt.append((s1, b, True, why))
                pieces = nxt
        for n, (a, b, k, why) in enumerate(pieces):
            if b - a < 1e-4:
                continue
            item = {key: val for key, val in r.items() if key not in ("recStart", "duration")}
            item.update({"srcStart": round(a, 6), "srcEnd": round(b, 6), "kept": k, "reason": why})
            if n:
                while f"{r['id']}s{n}" in used:
                    n += 1
                item["id"] = f"{r['id']}s{n}"
                used.add(item["id"])
            out.append(item)
    return cut_engine.finalize_ranges(out, words)


# --------------------------------------------------------------------------- fit to length

CLOSING_SHARE = 0.4   # a call to action in the last 40% of the sentences starts the closing


def closing_call_to_action(sents: list[dict[str, Any]]) -> int:
    """Index of the first sentence of the closing call to action, or len(sents) when there is none.

    The closing runs from the first line in the last part of the talk that asks the viewer to act
    ("Search it up.", "Check it out.", "Tell it to set everything up.") to the end, so the steps and
    the sign-off are never dropped to make a target length.
    """
    n = len(sents)
    first = max(0, int(n * (1.0 - CLOSING_SHARE)))
    for i in range(first, n):
        toks = sents[i]["tokens"]
        if dialogue.is_call_to_action(sents[i]["text"]) or (toks and toks[0] in _IMPERATIVES):
            return i
    return n


def sentence_value(sent: dict[str, Any], position: float) -> tuple[float, list[str]]:
    """Rough editorial value of a sentence, 0..100, with the reasons."""
    toks = sent["tokens"]
    text = sent["text"].lower()
    why: list[str] = []
    if not toks:
        return 0.0, ["empty"]
    content = [t for t in toks if t not in dialogue._STOP]
    score = 40.0 + 30.0 * len(content) / len(toks)
    hedges = hedges_in(sent["text"])
    if hedges:
        score -= 8.0 * len(hedges)
        why.append("hedges: " + ", ".join(hedges))
    if re.search(r"\d", text) or any(t in _NUMBER_WORDS for t in toks):
        score += 10.0
        why.append("specific number")
    # names: capitalized words past the first, other than "I"
    names = {w.strip(".,!?;:\"'") for w in sent.get("words", [])[1:]
             if w[:1].isupper() and w.strip(".,!?;:\"'") not in {"I", "I'm", "I've", "I'll", "I'd"}}
    if names:
        score += 6.0 * min(3, len(names))
        why.append("names: " + ", ".join(sorted(names)[:3]))
    if toks[0] in _IMPERATIVES or (toks[0] in {"so", "now", "just"} and len(toks) > 1 and toks[1] in _IMPERATIVES):
        score += 8.0
        why.append("tells the viewer what to do")
    if "?" in sent["text"]:
        score += 6.0
        why.append("question")
    if toks[0] in _TRANSITIONS and len(toks) <= 6:
        score -= 10.0
        why.append("short connective")
    if len(toks) <= 3:
        score -= 12.0
        why.append("very short")
    if re.search(r"\b(as i said|like i said|again|in other words|to recap|basically what)\b", text):
        score -= 14.0
        why.append("restates an earlier point")
    if 0.15 < position < 0.85:
        score -= 3.0
    return max(0.0, min(100.0, score)), why


def fit_length(ranges: list[dict[str, Any]], words: list[dict[str, Any]], target_sec: float,
               keep_first: int = 2, keep_last: int = 1) -> dict[str, Any]:
    current = sum(r["srcEnd"] - r["srcStart"] for r in ranges if r["kept"])
    sents = sentence_list(kept_words(ranges, words))
    if current <= target_sec or not sents:
        return {"currentSec": round(current, 3), "targetSec": target_sec, "predictedSec": round(current, 3),
                "drops": [], "cutRanges": ranges, "fits": current <= target_sec,
                "note": "Already within the target." if current <= target_sec else "No transcript to work from."}
    n = len(sents)
    # a list item goes only with its siblings: the whole list is one candidate, its openers never alone
    blocks = list_blocks(sents)
    openers = {i for a, b in blocks for i in range(a, b + 1) if opens_list_item(sents[i])}
    units: list[tuple[int, int]] = list(blocks) + [(i, i) for i in range(n) if i not in openers]
    closing_from = closing_call_to_action(sents)
    candidates = []
    overlap = False
    for a, b in units:
        if a < keep_first or b >= n - keep_last or b >= closing_from:
            continue
        nxt_start = sents[b + 1]["start"] if b + 1 < n else sents[b]["end"] + TAIL_PAD
        prev_end = sents[a - 1]["end"] if a else 0.0
        if prev_end > sents[a]["start"] or sents[b]["end"] > nxt_start:
            overlap = True
            continue
        # Leave room before the next line only where the transcript has a gap.
        span = (max(prev_end, sents[a]["start"] - HEAD_PAD), max(sents[b]["end"], nxt_start - HEAD_PAD))
        saves = output_time(ranges, *span)
        values = [sentence_value(sents[k], k / max(1, n - 1)) for k in range(a, b + 1)]
        value = sum(v for v, _ in values) / len(values)
        why = sorted({w for _, ws in values for w in ws})
        if b > a:
            why.append(f"a list of {sum(1 for k in range(a, b + 1) if k in openers)} items, kept or dropped together")
        candidates.append({"index": a, "start": round(span[0], 6), "end": round(span[1], 6),
                           "text": " ".join(sents[k]["text"] for k in range(a, b + 1)),
                           "value": round(value, 1), "savesSec": round(saves, 3), "why": why})
    # drop the least informative lines first; between equals, the one that saves more
    candidates.sort(key=lambda c: (c["value"], -c["savesSec"]))
    over = current - target_sec
    drops = []
    for c in candidates:
        if over <= 0:
            break
        if c["savesSec"] <= 0.05 or any(c["start"] < d["end"] and d["start"] < c["end"] for d in drops):
            continue
        drops.append(c)
        over -= c["savesSec"]
    drops.sort(key=lambda c: c["start"])
    new_ranges = remove_spans(ranges, [(c["start"], c["end"]) for c in drops], "trim", words)
    predicted = sum(r["duration"] for r in new_ranges if r["kept"])
    protected = [{"text": sents[k]["text"], "why": "call to action"} for k in range(closing_from, n - keep_last)
                 if k >= keep_first]
    return {"currentSec": round(current, 3), "targetSec": target_sec, "predictedSec": round(predicted, 3),
            "fits": predicted <= target_sec + 0.5, "drops": drops, "cutRanges": new_ranges, "protected": protected,
            "note": "Word times overlap. Review those boundaries manually." if overlap else
            "" if predicted <= target_sec + 0.5 else
            "Protected opening and closing lines leave the cut over target; lower keep-first or keep-last."}


# --------------------------------------------------------------------------- hooks

def find_hooks(ranges: list[dict[str, Any]], words: list[dict[str, Any]], count: int = 5) -> dict[str, Any]:
    """Lines that could open the video cold: short, standalone, specific, and from later in the cut."""
    sents = sentence_list(kept_words(ranges, words))
    if not sents:
        return {"hooks": [], "note": "No transcript to work from."}
    total = sents[-1]["end"] - sents[0]["start"]
    punctuated = any(dialogue.ends_sentence(w) for s in sents for w in s["words"])
    out = []
    for i, s in enumerate(sents):
        dur = s["end"] - s["start"]
        toks = s["tokens"]
        if not (5 <= len(toks) <= 28 and 1.5 <= dur <= 10.0):
            continue
        # a hook is a whole sentence: it starts after a full stop and ends on one
        if punctuated and (not dialogue.ends_sentence(s["words"][-1])
                           or (i > 0 and not dialogue.ends_sentence(sents[i - 1]["words"][-1]))):
            continue
        rel = (s["start"] - sents[0]["start"]) / max(1e-6, total)
        score = 30.0
        why = []
        hits = sorted({t for t in toks if t in _HOOK_WORDS})
        if hits:
            score += 8.0 * min(4, len(hits))
            why.append("strong words: " + ", ".join(hits[:4]))
        if "you" in toks or "your" in toks:
            score += 8.0
            why.append("speaks to the viewer")
        if re.search(r"\d", s["text"]):
            score += 10.0
            why.append("specific number")
        if "?" in s["text"]:
            score += 6.0
            why.append("question")
        if toks[0] in _TRANSITIONS or toks[0] in {"it", "this", "that", "they", "he", "she"}:
            score -= 15.0
            why.append("leans on earlier context")
        if rel < 0.1:
            score -= 20.0
            why.append("already at the start")
        elif rel > 0.2:
            score += 5.0
        if hedges_in(s["text"]):
            score -= 10.0
        out.append({"start": round(s["start"] - HEAD_PAD, 3), "end": round(s["end"] + TAIL_PAD, 3),
                    "text": s["text"], "score": round(max(0.0, min(100.0, score)), 1), "why": why,
                    "positionPct": round(100 * rel, 1)})
    out.sort(key=lambda h: -h["score"])
    return {"hooks": out[:count],
            "howToUse": "Place the chosen span at the start as a cold open (timeline 'move' or 'title' edit), "
                        "then cut to the original opening. Keep the line in place too unless it repeats badly."}


# --------------------------------------------------------------------------- sponsor reads

def find_sponsor(ranges: list[dict[str, Any]], words: list[dict[str, Any]]) -> dict[str, Any]:
    sents = sentence_list(kept_words(ranges, words))
    flagged = []
    for i, s in enumerate(sents):
        cues = [c for c in _SPONSOR_CUES if re.search(c, s["text"], flags=re.IGNORECASE)]
        if cues:
            flagged.append((i, cues))
    segments: list[dict[str, Any]] = []
    for i, cues in flagged:
        if segments and i - segments[-1]["last"] <= 2:
            segments[-1]["last"] = i
            segments[-1]["cues"] |= set(cues)
            continue
        segments.append({"first": i, "last": i, "cues": set(cues)})
    out = []
    for seg in segments:
        a, b = seg["first"], seg["last"]
        text = " ".join(sents[k]["text"] for k in range(a, b + 1))
        brand = None
        m = re.search(r"(?:brought to you by|thanks to|sponsored by|partnered with)\s+([A-Z][\w.&-]*(?:\s+[A-Z][\w.&-]*)?)",
                      text)
        if m:
            brand = m.group(1).rstrip(".,")
        before = sents[a - 1] if a > 0 else None
        after = sents[b + 1] if b + 1 < len(sents) else None
        out.append({
            "start": round(sents[a]["start"] - HEAD_PAD, 3), "end": round(sents[b]["end"] + TAIL_PAD, 3),
            "text": text[:400], "brand": brand, "cues": sorted(seg["cues"]),
            "segueInAt": round(before["end"] + TAIL_PAD, 3) if before else None,
            "returnAt": round(after["start"] - HEAD_PAD, 3) if after else None,
            "lineBefore": before["text"] if before else None,
            "lineAfter": after["text"] if after else None,
            "suggestion": ("Land the segue on a finished thought: end the line before cleanly, add a short "
                           "transition or title card, and return on the next topic line."),
        })
    return {"segments": out, "count": len(out)}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fit")
    f.add_argument("--ranges", required=True)
    f.add_argument("--target", type=float, required=True)
    f.add_argument("--keep-first", type=int, default=2)
    f.add_argument("--keep-last", type=int, default=1)
    h = sub.add_parser("hooks")
    h.add_argument("--ranges", required=True)
    h.add_argument("--count", type=int, default=5)
    s = sub.add_parser("sponsor")
    s.add_argument("--ranges", required=True)
    args = ap.parse_args()
    ranges, words = load(args.ranges)
    if args.cmd == "fit":
        emit(fit_length(ranges, words, args.target, args.keep_first, args.keep_last))
    elif args.cmd == "hooks":
        emit(find_hooks(ranges, words, args.count))
    else:
        emit(find_sponsor(ranges, words))


if __name__ == "__main__":
    main()
