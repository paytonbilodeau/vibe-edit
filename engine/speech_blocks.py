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
    """Anchor on the nearest shared word, preferring close times for repeated phrases."""
    candidates = []
    for i in range(len(left)-1, -1, -1):
        a = middle(left[i])
        if a < seam-OVERLAP:
            break
        for j, word in enumerate(right):
            b = middle(word)
            if b > a+.4:
                break
            if abs(a-b) <= .4 and norm(left[i]["word"]) == norm(word["word"]):
                candidates.append((abs(a-b)*2 + abs((a+b)/2-seam), i, j))
    if candidates:
        _, i, j = min(candidates)
        return left[:i+1] + right[j+1:]
    # In a pause there may be no common word. Keep the only reading of an empty side.
    if not left or not right:
        return left + right
    return [w for w in left if middle(w) < seam] + [w for w in right if middle(w) >= seam]
