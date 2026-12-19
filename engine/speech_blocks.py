"""Split analysis audio near pauses and stitch word times on the source clock."""
import hashlib
import wave
from pathlib import Path

from engine.dialogue import norm

THRESHOLD = 1200
TARGET = 300
OVERLAP = 8


def boundaries(duration, db, win):
    edges = [0.]
    target = TARGET
    while target < duration - TARGET / 3:
        reach = min(15, TARGET / 5)
        start, end = round((target-reach)/win), round((target+reach)/win)
        radius = max(1, round(.1 / win))

        def rank(i):
            return max(db[max(0, i-radius):i+radius+1]), abs(i*win-target)

        quiet = min(range(start, min(end, len(db))), key=rank, default=None)
        edges.append(round(quiet * win, 3) if quiet is not None else target)
        target += TARGET
    return edges + [duration]


def spans(edges):
    for i, (a, b) in enumerate(zip(edges, edges[1:])):
        yield i, a, max(0, a-OVERLAP), min(edges[-1], b+OVERLAP)


def cache_path(whole: Path | None, start, end):
    if not whole:
        return None
    key = f"block:{whole.name}:{start}:{end}"
    return whole.with_name("words-v2-" + hashlib.sha256(key.encode()).hexdigest())


def write_clip(source, path, start, end):
    rate = source.getframerate()
    source.setpos(round(start * rate))
    with wave.open(str(path), "wb") as dst:
        dst.setparams(source.getparams())
        dst.writeframes(source.readframes(round(end * rate) - source.tell()))


def middle(w):
    return (w["start"] + w["end"]) / 2


def absolute(words, start, end, duration):
    for w in words:
        t = start + middle(w)
        if (start and t < start+1) or (end < duration and t > end-1):
            continue
        yield {**w, "start": round(w["start"]+start, 3), "end": round(w["end"]+start, 3)}


def join(left, right, seam):
    """Match words one to one in the overlap, so a repeated phrase stays repeated."""
    if not left or not right:
        return left + right
    i = len(left)
    while i and middle(left[i-1]) >= seam-OVERLAP:
        i -= 1
    j = 0
    while j < len(right) and middle(right[j]) <= seam+OVERLAP:
        j += 1
    a, b = left[i:], right[:j]
    candidates = [(abs(middle(x)-middle(y)), u, v)
                  for u, x in enumerate(a) for v, y in enumerate(b)
                  if abs(middle(x)-middle(y)) <= .35 and norm(x["word"]) == norm(y["word"])]
    used_a, used_b, merged = set(), set(), []
    for _, u, v in sorted(candidates):
        if u in used_a or v in used_b:
            continue
        used_a.add(u)
        used_b.add(v)
        merged.append(a[u] if (middle(a[u])+middle(b[v]))/2 < seam else b[v])

    # Keep words only one side heard. If readings disagree at the same instant,
    # prefer the block with more surrounding audio on that side of the seam.
    for group, used, other, earlier in [(a, used_a, b, True), (b, used_b, a, False)]:
        for k, w in enumerate(group):
            if k in used:
                continue
            preferred = (middle(w) < seam) == earlier
            if preferred or not any(t["start"] <= middle(w) < t["end"] for t in other):
                merged.append(w)
    return left[:i] + sorted(merged, key=lambda w: w["start"]) + right[j:]
