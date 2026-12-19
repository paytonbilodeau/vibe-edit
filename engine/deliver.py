"""Get the edit out: caption files in and out, Premiere Pro XML, YouTube chapters and size estimates.

Usage:
  python3 -m engine.deliver parse-captions <file.srt|file.vtt> [--ranges cut.json --from-output] [--offset SEC]
  python3 -m engine.deliver captions --doc doc.json --format srt|vtt --out FILE [--start SEC] [--end SEC] [--no-rebase]
  python3 -m engine.deliver premiere-xml --cut cut.json --source SRC --out FILE.xml [--name NAME]
  python3 -m engine.deliver chapters --words words.json [--out-dir DIR] [--prefix NAME] [--min-sec 10] [--min-count 3]
  python3 -m engine.deliver estimate --duration SEC [--source FILE] [--width W --height H --fps F] [--sample]

doc.json for captions holds {"cutRanges": [...], "words": [...]} or {"cutRanges": [...], "cues": [...]}
where cues are in source time (an imported caption track).
"""

from __future__ import annotations

import argparse
import html
import json
import math
import re
import shutil
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections import Counter
from fractions import Fraction
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, ffmpeg, log, probe, progress, video_encoder_args
from engine import encode_choice
from engine.motion_render import _clip_frames, _fps_fraction, _frames, kept_ranges, output_words

MIN_CUE_SEC = 0.04

# --------------------------------------------------------------------------- caption parsing

_TS = r"(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[,.:](\d{1,3}))?"
_ARROW = re.compile(rf"^\s*{_TS}\s*-+>\s*{_TS}(.*)$")


def _ts(h: str | None, m: str, s: str, frac: str | None) -> float:
    return int(h or 0) * 3600 + int(m) * 60 + int(s) + (float("0." + frac) if frac else 0.0)


def decode_text(raw: bytes) -> str:
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16")
    for enc in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1", "replace")


def clean_cue_text(lines: list[str]) -> str:
    text = "\n".join(lines)
    text = re.sub(r"\{\\[^}]*\}", "", text)          # ASS override tags such as {\an8}
    text = re.sub(r"<\d{1,2}:\d{2}[:.,\d]*>", "", text)  # VTT karaoke timestamps
    text = re.sub(r"</?[A-Za-z][^>]*>", "", text)      # <i>, <b>, <font>, <c.x>, <v Speaker>
    text = html.unescape(text).replace("‎", "").replace("‏", "").replace("\xa0", " ")
    out = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.split("\n")]
    return "\n".join(ln for ln in out if ln)


def parse_captions(text: str) -> dict[str, Any]:
    """Parse SRT or WebVTT text into sorted cues. Tolerates BOMs, CRLF, missing numbers and blank lines."""
    lines = text.replace("﻿", "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    fmt = "vtt" if lines and lines[0].strip().upper().startswith("WEBVTT") else "srt"
    cues: list[dict[str, Any]] = []
    skipped = 0
    cur: dict[str, Any] | None = None
    body: list[str] = []
    blank_at: int | None = None

    def close() -> None:
        nonlocal skipped
        if cur is None:
            return
        keep = body[:blank_at] if blank_at is not None else list(body)
        if blank_at is None and keep and re.fullmatch(r"\d+", keep[-1].strip()):
            keep = keep[:-1]  # SRT number of the next cue with no blank line before it
        txt = clean_cue_text(keep)
        if not txt or cur["end"] - cur["start"] < MIN_CUE_SEC:
            skipped += 1
            return
        cues.append({"start": round(cur["start"], 3), "end": round(cur["end"], 3), "text": txt})

    for line in lines:
        m = _ARROW.match(line)
        if m:
            close()
            g = m.groups()
            start, end = _ts(*g[0:4]), _ts(*g[4:8])
            cur = {"start": start, "end": end}
            body, blank_at = [], None
            if end <= start:
                cur = None
                skipped += 1
            continue
        if cur is None:
            continue
        if not line.strip():
            if body and blank_at is None:
                blank_at = len(body)
            continue
        body.append(line)
    close()
    cues.sort(key=lambda c: (c["start"], c["end"]))
    if not cues:
        raise EngineError("No captions found. Check that the file is SRT or WebVTT.")
    return {"format": fmt, "cues": cues, "skipped": skipped, "durationSec": max(c["end"] for c in cues)}


# --------------------------------------------------------------------------- source <-> output time

def _kept_sorted(cut: dict[str, Any]) -> list[dict[str, Any]]:
    return sorted(kept_ranges(cut), key=lambda r: r["recStart"])


def cues_to_output(cues: list[dict[str, Any]], cut: dict[str, Any]) -> list[dict[str, Any]]:
    """Map source-time cues onto the cut. Parts in removed ranges disappear; a cue across a join stays one cue."""
    kept = _kept_sorted(cut)
    if not cut.get("cutRanges"):
        return [dict(c) for c in cues]
    out: list[dict[str, Any]] = []
    for c in cues:
        pieces = []
        for r in kept:
            a, b = max(c["start"], r["srcStart"]), min(c["end"], r["srcEnd"])
            if b - a >= MIN_CUE_SEC:
                shift = r["recStart"] - r["srcStart"]
                pieces.append([a + shift, b + shift])
        merged: list[list[float]] = []
        for p in sorted(pieces):
            if merged and p[0] - merged[-1][1] <= 1e-3:
                merged[-1][1] = max(merged[-1][1], p[1])
            else:
                merged.append(p)
        for a, b in merged:
            out.append({"start": round(a, 3), "end": round(b, 3), "text": c["text"]})
    out.sort(key=lambda c: (c["start"], c["end"]))
    return merge_split_cues(out)


def merge_split_cues(cues: list[dict[str, Any]], gap: float = 0.05) -> list[dict[str, Any]]:
    """Join back-to-back cues with the same text: the halves of one cue that an import split at a join."""
    out: list[dict[str, Any]] = []
    for c in cues:
        prev = out[-1] if out else None
        if prev and prev["text"] == c["text"] and -1e-3 <= c["start"] - prev["end"] <= gap:
            prev["end"] = max(prev["end"], c["end"])
        else:
            out.append(dict(c))
    return out


def cues_to_source(cues: list[dict[str, Any]], cut: dict[str, Any]) -> list[dict[str, Any]]:
    """Map cues timed to the current cut back to source time, split at joins."""
    kept = _kept_sorted(cut)
    if not cut.get("cutRanges"):
        return [dict(c) for c in cues]
    out = []
    for c in cues:
        for r in kept:
            rec0, rec1 = r["recStart"], r["recStart"] + r["duration"]
            a, b = max(c["start"], rec0), min(c["end"], rec1)
            if b - a >= MIN_CUE_SEC:
                shift = r["srcStart"] - r["recStart"]
                out.append({"start": round(a + shift, 3), "end": round(b + shift, 3), "text": c["text"]})
    out.sort(key=lambda c: (c["start"], c["end"]))
    return out


def cut_joins(doc: dict[str, Any]) -> list[float]:
    """Output seconds of each hard join: a kept range that does not continue the one before it."""
    out, prev = [], None
    for r in sorted((r for r in doc.get("cutRanges") or [] if r.get("kept")), key=lambda r: float(r["recStart"])):
        if prev is not None and abs(float(r["srcStart"]) - float(prev["srcEnd"])) > 1e-4:
            out.append(float(r["recStart"]))
        prev = r
    return out


def word_cues(words: list[dict[str, Any]], max_words: int = 6, max_sec: float = 2.5,
              joins: list[float] | None = None) -> list[dict[str, Any]]:
    """Caption cues from output words. A cue never holds words from both sides of a cut join."""
    marks = sorted(joins or [])
    groups: list[list[dict[str, Any]]] = []
    for w in words:
        if not str(w.get("word", "")).strip():
            continue
        cur = groups[-1] if groups else None
        if (cur is None or len(cur) >= max_words or w["end"] - cur[0]["start"] > max_sec
                or cur[-1]["word"].rstrip()[-1:] in ".?!" or w["start"] - cur[-1]["end"] > 0.6
                or any(cur[-1]["start"] + 1e-6 < j <= w["start"] + 1e-6 for j in marks)):
            groups.append([w])
        else:
            cur.append(w)
    return [{"start": g[0]["start"], "end": g[-1]["end"], "text": " ".join(w["word"].strip() for w in g)} for g in groups]


def _fmt_time(t: float, sep: str) -> str:
    ms = int(round(max(0.0, t) * 1000))
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}{sep}{ms % 1000:03d}"


def write_captions(cues: list[dict[str, Any]], out: Path, fmt: str) -> None:
    if fmt not in ("srt", "vtt"):
        raise EngineError("Caption format must be srt or vtt")
    parts = ["WEBVTT\n"] if fmt == "vtt" else []
    for i, c in enumerate(cues, 1):
        sep = "," if fmt == "srt" else "."
        head = f"{i}\n" if fmt == "srt" else ""
        parts.append(f"{head}{_fmt_time(c['start'], sep)} --> {_fmt_time(c['end'], sep)}\n{c['text']}\n")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text("\n".join(parts))


def short_cues(words: list[dict[str, Any]], max_words: int = 4, max_chars: int = 18,
               joins: list[float] | None = None) -> list[dict[str, Any]]:
    """Vertical-video captions: one line of 1 to 4 words, no word left alone after a forced break,
    and no cue across a cut join."""
    from engine.compose import build_cues  # local import: compose is heavy and only needed here

    spoken = [w for w in words if str(w.get("word", "")).strip()]
    return [{"start": c["start"], "end": c["end"], "text": " ".join(c["lines"])}
            for c in build_cues(spoken, max_chars, 1, max_words=max_words, hold=0.0, joins=joins)]


def export_captions(doc: dict[str, Any], out: Path, fmt: str, start: float | None = None,
                    end: float | None = None, rebase: bool = True, short_lines: bool = False) -> dict[str, Any]:
    """Caption file for the cut (output time), optionally only [start, end] and shifted to start at zero.

    short_lines uses the vertical-video line rules (one line, 1 to 4 words, about 18 characters).
    """
    if doc.get("cues") is not None:
        cues = cues_to_output(doc["cues"], doc)
        origin = "track"
    else:
        words = output_words(doc) if doc.get("cutRanges") else list(doc.get("words") or [])
        joins = cut_joins(doc)
        cues = short_cues(words, joins=joins) if short_lines else word_cues(words, joins=joins)
        origin = "transcript"
    lo = 0.0 if start is None else max(0.0, float(start))
    hi = math.inf if end is None else float(end)
    if hi <= lo:
        raise EngineError("The caption range end must be after its start")
    picked = []
    prev_end = 0.0
    for c in cues:
        a, b = max(c["start"], lo), min(c["end"], hi)
        if b - a < MIN_CUE_SEC:
            continue
        if rebase and start is not None:
            a, b = a - lo, b - lo
        a = max(a, prev_end)
        if b - a < MIN_CUE_SEC:
            continue
        picked.append({"start": round(a, 3), "end": round(b, 3), "text": c["text"]})
        prev_end = b
    if not picked:
        raise EngineError("No captions in that range. Check the start and end times, or the transcript.")
    write_captions(picked, out, fmt)
    return {"outputPath": str(out), "format": fmt, "cues": len(picked), "origin": origin,
            "startSec": lo, "endSec": None if math.isinf(hi) else hi, "rebased": bool(rebase and start is not None),
            "lastCueEndSec": picked[-1]["end"]}


# --------------------------------------------------------------------------- Premiere Pro XML (xmeml v4)

def _xml_text(value: str) -> str:
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]", "", value)


def _sub(parent: ET.Element, tag: str, text: Any = None, **attrs: str) -> ET.Element:
    el = ET.SubElement(parent, tag, attrs)
    if text is not None:
        el.text = _xml_text(str(text))
    return el


def _rate_el(parent: ET.Element, rate: Fraction) -> None:
    r = _sub(parent, "rate")
    _sub(r, "timebase", round(float(rate)))
    _sub(r, "ntsc", "TRUE" if rate.denominator == 1001 else "FALSE")


def _timecode_el(parent: ET.Element, rate: Fraction) -> None:
    tc = _sub(parent, "timecode")
    _rate_el(tc, rate)
    _sub(tc, "string", "00:00:00:00")
    _sub(tc, "frame", 0)
    _sub(tc, "displayformat", "NDF")


def path_url(path: Path) -> str:
    uri = path.resolve().as_uri()
    return "file://localhost" + uri[len("file://"):]


def export_premiere_xml(cut: dict[str, Any], source: Path, out: Path, name: str = "Vibe Edit") -> dict[str, Any]:
    """Final Cut Pro 7 XML (xmeml version 4) that Premiere Pro, Resolve and others import with linked clips."""
    info = probe(source)
    has_v, has_a = bool(info.get("hasVideo")), bool(info.get("hasAudio"))
    rate = _fps_fraction(info.get("fps") or 30.0, info.get("fpsRational")) if has_v else Fraction(30)
    available = _frames(info.get("videoDuration") or info["durationSec"], rate, "ceil") if has_v \
        else _frames(info["durationSec"], rate, "floor")
    ranges = cut.get("cutRanges") if isinstance(cut, dict) else None
    if not isinstance(ranges, list) or not all(isinstance(r, dict) and {"srcStart", "srcEnd", "kept"} <= r.keys()
                                               for r in ranges):
        raise EngineError("The cut file needs cutRanges with srcStart, srcEnd and kept, like the cut_result.json "
                          "a first cut writes")
    kept = kept_ranges(cut)
    if not kept:
        raise EngineError("Keep at least one range before exporting a timeline")
    clips = []
    rec = 0
    for r in kept:
        f0, f1 = _clip_frames(r, rate, available)
        clips.append({"range": r, "in": f0, "out": f1, "start": rec, "end": rec + (f1 - f0)})
        rec += f1 - f0
    channels = int(info.get("channels") or 0) if has_a else 0
    a_tracks = 0 if not channels else (1 if channels == 1 else 2)
    width, height = int(info.get("width") or 1920), int(info.get("height") or 1080)
    sample_rate = int(info.get("sampleRate") or 48000)

    root = ET.Element("xmeml", version="4")
    seq = _sub(root, "sequence", id="sequence-1")
    _sub(seq, "name", name)
    _sub(seq, "duration", rec)
    _rate_el(seq, rate)
    _timecode_el(seq, rate)
    media = _sub(seq, "media")
    file_written = False

    def file_el(parent: ET.Element) -> None:
        nonlocal file_written
        if file_written:
            _sub(parent, "file", id="file-1")
            return
        file_written = True
        f = _sub(parent, "file", id="file-1")
        _sub(f, "name", source.name)
        _sub(f, "pathurl", path_url(source))
        _rate_el(f, rate)
        _sub(f, "duration", available)
        _timecode_el(f, rate)
        fm = _sub(f, "media")
        if has_v:
            sc = _sub(_sub(fm, "video"), "samplecharacteristics")
            _rate_el(sc, rate)
            _sub(sc, "width", width)
            _sub(sc, "height", height)
            _sub(sc, "anamorphic", "FALSE")
            _sub(sc, "pixelaspectratio", "square")
            _sub(sc, "fielddominance", "none")
        if has_a:
            fa = _sub(fm, "audio")
            sc = _sub(fa, "samplecharacteristics")
            _sub(sc, "depth", 16)
            _sub(sc, "samplerate", sample_rate)
            _sub(fa, "channelcount", channels)

    def ids(i: int) -> list[tuple[str, str, int]]:
        group = [(f"clipitem-v{i}", "video", 1)] if has_v else []
        group += [(f"clipitem-a{t}-{i}", "audio", t) for t in range(1, a_tracks + 1)]
        return group

    def clip_el(track: ET.Element, cid: str, i: int, c: dict[str, Any], audio_track: int | None) -> None:
        ci = _sub(track, "clipitem", id=cid)
        _sub(ci, "masterclipid", "masterclip-1")
        _sub(ci, "name", source.stem)
        _sub(ci, "enabled", "TRUE")
        _sub(ci, "duration", available)
        _rate_el(ci, rate)
        _sub(ci, "start", c["start"])
        _sub(ci, "end", c["end"])
        _sub(ci, "in", c["in"])
        _sub(ci, "out", c["out"])
        file_el(ci)
        if audio_track is not None:
            st = _sub(ci, "sourcetrack")
            _sub(st, "mediatype", "audio")
            _sub(st, "trackindex", audio_track)
        for link_id, mtype, tindex in ids(i):
            lk = _sub(ci, "link")
            _sub(lk, "linkclipref", link_id)
            _sub(lk, "mediatype", mtype)
            _sub(lk, "trackindex", tindex)
            _sub(lk, "clipindex", i)
            if mtype == "audio":
                _sub(lk, "groupindex", 1)

    if has_v:
        video = _sub(media, "video")
        fmt = _sub(video, "format")
        sc = _sub(fmt, "samplecharacteristics")
        _rate_el(sc, rate)
        _sub(sc, "width", width)
        _sub(sc, "height", height)
        _sub(sc, "anamorphic", "FALSE")
        _sub(sc, "pixelaspectratio", "square")
        _sub(sc, "fielddominance", "none")
        vt = _sub(video, "track")
        for i, c in enumerate(clips, 1):
            clip_el(vt, f"clipitem-v{i}", i, c, None)
        _sub(vt, "enabled", "TRUE")
        _sub(vt, "locked", "FALSE")
    if a_tracks:
        audio = _sub(media, "audio")
        _sub(audio, "numOutputChannels", 2)
        afmt = _sub(_sub(audio, "format"), "samplecharacteristics")
        _sub(afmt, "depth", 16)
        _sub(afmt, "samplerate", 48000)
        for t in range(1, a_tracks + 1):
            at = _sub(audio, "track")
            for i, c in enumerate(clips, 1):
                clip_el(at, f"clipitem-a{t}-{i}", i, c, t)
            _sub(at, "enabled", "TRUE")
            _sub(at, "locked", "FALSE")
            _sub(at, "outputchannelindex", 1 if a_tracks == 1 else t)
    ET.indent(root)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n' + ET.tostring(root, encoding="unicode") + "\n")
    return {"outputPath": str(out), "format": "premiere_xml", "clips": len(clips), "audioTracks": a_tracks,
            "fps": float(rate), "durationFrames": rec, "verification": verify_premiere_xml(out)}


def verify_premiere_xml(path: Path) -> dict[str, Any]:
    root = ET.parse(path).getroot()
    issues: list[str] = []
    if root.tag != "xmeml" or root.get("version") != "4":
        issues.append("root is not xmeml version 4")
    seq = root.find("sequence")
    if seq is None:
        return {"ok": False, "issues": ["no sequence"], "clips": 0}
    files = {f.get("id"): f for f in root.iter("file") if f.find("pathurl") is not None}
    items = {ci.get("id"): ci for ci in root.iter("clipitem")}
    v_track = seq.find("media/video/track")
    a_tracks = seq.findall("media/audio/track")
    lead = v_track if v_track is not None else (a_tracks[0] if a_tracks else None)
    if lead is None:
        return {"ok": False, "issues": ["no tracks"], "clips": 0}
    expect = 0
    for ci in lead.findall("clipitem"):
        start, end = int(ci.findtext("start")), int(ci.findtext("end"))
        cin, cout = int(ci.findtext("in")), int(ci.findtext("out"))
        fid = ci.find("file").get("id")
        dur = int(files[fid].findtext("duration")) if fid in files else 0
        if fid not in files:
            issues.append(f"{ci.get('id')} points at a missing file")
        if start != expect:
            issues.append(f"gap or overlap at frame {start}")
        if end - start != cout - cin or cout <= cin:
            issues.append(f"{ci.get('id')} has mismatched in/out and start/end")
        if cin < 0 or cout > dur:
            issues.append(f"{ci.get('id')} reaches outside the source file")
        for lk in ci.findall("link"):
            ref = lk.findtext("linkclipref")
            partner = items.get(ref)
            if partner is None:
                issues.append(f"{ci.get('id')} links to missing {ref}")
                continue
            if any(partner.findtext(k) != ci.findtext(k) for k in ("start", "end", "in", "out")):
                issues.append(f"{ref} is out of sync with {ci.get('id')}")
            if not any(x.findtext("linkclipref") == ci.get("id") for x in partner.findall("link")):
                issues.append(f"{ref} does not link back to {ci.get('id')}")
        expect = end
    if int(seq.findtext("duration")) != expect:
        issues.append("sequence duration does not match its clips")
    for at in a_tracks:
        if len(at.findall("clipitem")) != len(lead.findall("clipitem")):
            issues.append("audio and video tracks have different clip counts")
    return {"ok": not issues, "issues": issues, "clips": len(lead.findall("clipitem")),
            "audioTracks": len(a_tracks), "durationFrames": expect}


# --------------------------------------------------------------------------- YouTube chapters (TextTiling)

STOPWORDS = set("""
a about above after again against all also am an and any are aren't as at be because been before being below
between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each few
for from further get gets getting got gonna had hadn't has hasn't have haven't having he he'd he'll he's her here
here's hers herself him himself his how how's i i'd i'll i'm i've if in into is isn't it it's its itself just
let's like me more most mustn't my myself no nor not now of off on once only or other ought our ours ourselves
out over own really right same say says said see she she'd she'll she's should shouldn't so some such than that
that's the their theirs them themselves then there there's these they they'd they'll they're they've thing things
this those through to too under until up us very want wanna was wasn't way we we'd we'll we're we've were weren't
what what's when when's where where's which while who who's whom why why's will with won't would wouldn't yeah
yes you you'd you'll you're you've your yours yourself yourselves um uh uhm hmm okay ok actually basically kind
sort lot lots going know mean think thats dont im youre theyre gonna gotta stuff pretty little bit one two
also even much many well back make makes made go goes went come comes use used using need needs really maybe
""".split())


def _stem(token: str) -> str:
    for suf in ("ings", "ing", "ies", "edly", "ed", "es", "s"):
        if token.endswith(suf) and len(token) - len(suf) >= 4:
            return token[: -len(suf)] + ("y" if suf == "ies" else "")
    return token


def _norm(word: str) -> str:
    return re.sub(r"[^a-z0-9']", "", word.lower().replace("’", "'")).strip("'")


def _cosine(a: Counter, b: Counter) -> float:
    if not a or not b:
        return 0.0
    dot = sum(v * b.get(k, 0) for k, v in a.items())
    na = math.sqrt(sum(v * v for v in a.values()))
    nb = math.sqrt(sum(v * v for v in b.values()))
    return dot / (na * nb) if na and nb else 0.0


def stamp(sec: float) -> str:
    s = int(math.floor(sec + 1e-6))
    h, m, ss = s // 3600, s // 60 % 60, s % 60
    return f"{h}:{m:02d}:{ss:02d}" if h else f"{m}:{ss:02d}"


def _sentence_starts(words: list[dict[str, Any]]) -> list[int]:
    starts = [0]
    for i in range(1, len(words)):
        prev = words[i - 1]
        if str(prev["word"]).rstrip()[-1:] in ".?!" or words[i]["start"] - prev["end"] > 0.7:
            starts.append(i)
    return starts


def _depths(words: list[dict[str, Any]]) -> list[tuple[int, float]]:
    """(word index of the gap, depth score) for every pseudo-sentence gap.

    Pseudo-sentences and comparison blocks scale with the transcript so a short video
    still gets several blocks per topic.
    """
    toks = []
    for i, wd in enumerate(words):
        t = _norm(str(wd["word"]))
        if len(t) > 2 and t not in STOPWORDS and not t.isdigit():
            toks.append((i, _stem(t)))
    w = 20 if len(toks) >= 1200 else 12 if len(toks) >= 300 else 8
    seqs = [toks[j:j + w] for j in range(0, len(toks), w)]
    if len(seqs) < 4:
        return []
    k = max(2, min(6, len(seqs) // 12))
    bags = [Counter(t for _, t in s) for s in seqs]
    gaps = []
    for g in range(len(seqs) - 1):
        left = sum((bags[j] for j in range(max(0, g - k + 1), g + 1)), Counter())
        right = sum((bags[j] for j in range(g + 1, min(len(seqs), g + 1 + k))), Counter())
        gaps.append(_cosine(left, right))
    smooth = [sum(gaps[max(0, i - 1): i + 2]) / len(gaps[max(0, i - 1): i + 2]) for i in range(len(gaps))]
    out = []
    for i, s in enumerate(smooth):
        lp = s
        for j in range(i - 1, -1, -1):
            if smooth[j] < lp:
                break
            lp = smooth[j]
        rp = s
        for j in range(i + 1, len(smooth)):
            if smooth[j] < rp:
                break
            rp = smooth[j]
        out.append((seqs[i + 1][0][0], (lp - s) + (rp - s)))
    return out


def _snap(words: list[dict[str, Any]], starts: list[int], idx: int, window: float = 8.0) -> int:
    t = words[idx]["start"]
    best = idx
    best_d = math.inf
    for s in starts:
        d = abs(words[s]["start"] - t)
        if d <= window and d < best_d:
            best, best_d = s, d
    return best


def _title(chapter_words: list[dict[str, Any]], df: Counter, n_chapters: int) -> tuple[str, list[str]]:
    surface: dict[str, Counter] = {}
    tf: Counter = Counter()
    order: dict[str, int] = {}
    seq: list[str | None] = []
    for wd in chapter_words:
        raw = re.sub(r"[^\w'\-]", "", str(wd["word"]))
        t = _norm(raw)
        if len(t) > 2 and t not in STOPWORDS and not t.isdigit():
            st = _stem(t)
            tf[st] += 1
            order.setdefault(st, len(order))
            surface.setdefault(st, Counter())[raw.lower()] += 1
            seq.append(st)
        else:
            seq.append(None)
    if not tf:
        return "", []
    score = {t: c * math.log(1 + n_chapters / max(1, df[t])) for t, c in tf.items()}
    bigrams = Counter((a, b) for a, b in zip(seq, seq[1:]) if a and b and a != b)
    best_bi = max(bigrams.items(), key=lambda kv: (kv[1], score[kv[0][0]] + score[kv[0][1]]), default=None)
    top = sorted(score, key=lambda t: (-score[t], order[t]))[:3]
    word = lambda t: surface[t].most_common(1)[0][0]  # noqa: E731
    if best_bi and best_bi[1] >= 2:
        title = f"{word(best_bi[0][0])} {word(best_bi[0][1])}"
    elif len(top) >= 2:
        title = f"{word(top[0])} and {word(top[1])}"
    else:
        title = word(top[0])
    return title[:1].upper() + title[1:], [word(t) for t in top]


def chapters_from_words(words: list[dict[str, Any]], *, min_sec: float = 10.0, min_count: int = 3,
                        max_count: int | None = None, total_sec: float | None = None) -> dict[str, Any]:
    words = [w for w in words if str(w.get("word", "")).strip()]
    if not words:
        raise EngineError("Chapters need a transcript. Run the first cut with transcription.")
    words.sort(key=lambda w: w["start"])
    total = float(total_sec or words[-1]["end"])
    if total < min_count * min_sec:
        raise EngineError(f"Chapters need at least {min_count * min_sec:.0f} seconds of video; this edit is {total:.0f} s")
    max_count = max_count or int(max(min_count, min(20, round(total / 60.0) + 2)))
    starts = _sentence_starts(words)
    depths = _depths(words)
    chosen: list[float] = []
    # Topic picks keep a comfortable spacing; the hard YouTube floor (min_sec) applies to every chapter.
    spacing = max(min_sec, min(60.0, total * 0.06))

    def fits(t: float, gap: float = min_sec) -> bool:
        return t >= gap and total - t >= gap and all(abs(t - c) >= gap for c in chosen)

    method = "texttiling"
    if depths:
        vals = [d for _, d in depths]
        mean = sum(vals) / len(vals)
        std = math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals))
        cutoff = mean + std / 4
        for idx, d in sorted(depths, key=lambda x: -x[1]):
            if len(chosen) >= max_count - 1:
                break
            if d <= 0 or (d < cutoff and len(chosen) >= min_count - 1):
                continue
            t = words[_snap(words, starts, idx)]["start"]
            if fits(t, spacing):
                chosen.append(t)
    if len(chosen) < min_count - 1:
        method = "texttiling+even" if chosen else "even"
        need = min_count - 1 - len(chosen)
        for j in range(1, 50):
            if need <= 0:
                break
            for frac in [i / (need + j) for i in range(1, need + j)]:
                if need <= 0:
                    break
                target = total * frac
                idx = min(range(len(words)), key=lambda i: abs(words[i]["start"] - target))
                t = words[_snap(words, starts, idx, 15.0)]["start"]
                if not fits(t):
                    t = target
                if fits(t):
                    chosen.append(t)
                    need -= 1
    chosen.sort()
    bounds = [0.0, *chosen, total]
    groups = [[w for w in words if bounds[i] <= w["start"] < bounds[i + 1]] for i in range(len(bounds) - 1)]
    df: Counter = Counter()
    for g in groups:
        df.update({_stem(_norm(str(w["word"]))) for w in g})
    chapters = []
    for i, g in enumerate(groups):
        title, keywords = _title(g, df, len(groups))
        first = " ".join(str(w["word"]).strip() for w in g[:18]).strip()
        dur = bounds[i + 1] - bounds[i]
        if i == 0 and (dur < 45 or not title):
            title = "Intro"
        chapters.append({"startSec": round(bounds[i], 3), "endSec": round(bounds[i + 1], 3),
                         "timestamp": stamp(bounds[i]), "title": title or f"Part {i + 1}",
                         "keywords": keywords, "firstWords": first})
    return {"chapters": chapters, "method": method, "totalSec": round(total, 3)}


def chapter_lines(chapters: list[dict[str, Any]]) -> str:
    return "\n".join(f"{c['timestamp']} {c['title']}" for c in chapters)


def description_draft(words: list[dict[str, Any]], chapters: list[dict[str, Any]]) -> str:
    text = " ".join(str(w["word"]).strip() for w in words[:120])
    sentences = re.split(r"(?<=[.?!])\s+", text)
    opening = " ".join(sentences[:2]).strip()
    if len(opening) > 320:
        opening = opening[:317].rsplit(" ", 1)[0] + "..."
    return (f"{opening}\n\n" if opening else "") + "Chapters\n" + chapter_lines(chapters) + "\n"


# --------------------------------------------------------------------------- size estimate

# Data rates at 1920x1080, 29.97 fps (published ProRes targets; H.264 web rates follow common upload guidance).
_PRORES = {"prores_422_hq": 220.0, "prores_4444": 330.0}
_WEB_MBPS = [(3840 * 2160, 40.0), (2560 * 1440, 16.0), (1920 * 1080, 8.0), (1280 * 720, 5.0), (0, 2.5)]


def _web_rate(w: int, h: int, fps: float) -> float:
    base = next(r for px, r in _WEB_MBPS if w * h >= px * 0.9)
    return base * (1.5 if fps > 40 else 1.0)


def _fit(w: int, h: int, max_h: int) -> tuple[int, int]:
    if h <= max_h:
        return w, h
    return int(round(w * max_h / h / 2) * 2), max_h


def _human(n: float) -> str:
    for unit, div in (("GB", 1e9), ("MB", 1e6), ("KB", 1e3)):
        if n >= div:
            return f"{n / div:.2f} {unit}" if unit == "GB" else f"{n / div:.0f} {unit}"
    return f"{n:.0f} B"


# Video bits per pixel at 1920x1080 for the master settings, and how fast that falls as the frame
# grows. Measured on talking-head recordings from 720p to 2160p. Larger frames need fewer bits per
# pixel. Other hardware encoders are not measured and use the software figure with a margin.
_MASTER_BPP = {"software": (0.05, 0.25), "videotoolbox": (0.065, 0.4)}


def _master_kbps(encoder: str, width: int, height: int, fps: float) -> float:
    if encoder == "videotoolbox-bitrate":
        # The average-bitrate form asks for 0.2 bits per pixel and spends well under half of it on speech.
        return max(4_000_000, width * height * max(fps, 24.0) * 0.2) * 0.4 / 1000
    base, slope = _MASTER_BPP.get(encoder, _MASTER_BPP["software"])
    margin = 1.0 if encoder in _MASTER_BPP else 1.3
    bpp = base * (1920 * 1080 / max(1, width * height)) ** slope * margin
    return width * height * fps * bpp / 1000


def _measure_kbps(source: Path, duration: float, args: list[str], scale: str | None) -> float | None:
    """Encode three 2 s samples with the real encoder settings and return the measured video kbps."""
    with tempfile.TemporaryDirectory(prefix="vibe-estimate-") as tmpd:
        total_bits, total_sec = 0.0, 0.0
        for frac in (0.2, 0.5, 0.8):
            at = max(0.0, min(duration - 2.0, duration * frac))
            out = Path(tmpd) / f"s{frac}.mp4"
            vf = ["-vf", scale] if scale else []
            try:
                ffmpeg(["-ss", f"{at:.3f}", "-t", "2", "-i", str(source), "-an", *vf, *args, str(out)], timeout=120)
            except EngineError:
                return None
            if out.exists():
                total_bits += out.stat().st_size * 8
                total_sec += min(2.0, duration)
        return total_bits / total_sec / 1000 if total_sec else None


def estimate(duration: float, width: int, height: int, fps: float, *, source: Path | None = None,
             has_audio: bool = True, sample: bool = False, free_bytes: int | None = None) -> dict[str, Any]:
    if duration <= 0:
        raise EngineError("Nothing to estimate: the edit has no duration")
    fps = fps or 30.0
    px_rate = width * height * fps
    hd_rate = 1920 * 1080 * 29.97
    audio_kbps = 320.0 if has_audio else 0.0
    presets = []

    def add(pid: str, label: str, w: int, h: int, v_kbps: float, a_kbps: float, method: str, note: str = "") -> None:
        bytes_ = (v_kbps + a_kbps) * 1000 / 8 * duration * 1.01
        presets.append({"id": pid, "label": label, "width": w, "height": h, "videoKbps": round(v_kbps),
                        "audioKbps": round(a_kbps), "bytes": int(bytes_), "size": _human(bytes_), "method": method,
                        **({"note": note} if note else {})})

    dw, dh = _fit(width, height, 720)
    add("draft_720p", "Review draft (720p H.264)", dw, dh, _web_rate(dw, dh, fps) * 1000 * 0.5, 128 if has_audio else 0,
        "rate table")
    ww, wh = _fit(width, height, 2160)
    add("web_upload", "Web upload (H.264 at recommended upload rates)", ww, wh, _web_rate(ww, wh, fps) * 1000,
        audio_kbps, "rate table")
    master_kbps = _master_kbps(encode_choice.expected(width, height, src=source), width, height, fps)
    method = "typical rate for this encoder"
    if sample and source and source.exists():
        args = [a for a in video_encoder_args(width, height, fps)]
        measured = _measure_kbps(source, duration, args, None)
        if measured:
            master_kbps, method = measured, "measured from samples"
    add("master_h264", "Master MP4 (this computer's encoder, source size)", width, height, master_kbps, audio_kbps, method)
    for pid, label in (("prores_422_hq", "ProRes 422 HQ (.mov for finishing)"),
                       ("prores_4444", "ProRes 4444 (.mov with alpha)")):
        add(pid, label, width, height, _PRORES[pid] * 1000 * px_rate / hd_rate, 1152.0 * 2 if has_audio else 0,
            "published data rate")
    if has_audio:
        add("wav_stem", "Mastered WAV stem (48 kHz 24-bit mono)", 0, 0, 0, 1152.0, "exact")
    res: dict[str, Any] = {"durationSec": round(duration, 3), "width": width, "height": height, "fps": round(fps, 3),
                           "presets": presets,
                           "notes": "H.264 sizes vary with detail and motion, so treat these as a guide. "
                                    "Pass sample to measure the master encode on this footage."}
    if free_bytes is not None:
        res["freeBytes"] = free_bytes
        res["freeSize"] = _human(free_bytes)
        res["tooLarge"] = [p["id"] for p in presets if p["bytes"] > free_bytes]
    return res


# --------------------------------------------------------------------------- CLI

def _load(path: str) -> Any:
    return json.loads(Path(path).read_text())


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("parse-captions")
    p.add_argument("path")
    p.add_argument("--ranges", help="cut.json with cutRanges, to convert cues timed to the cut")
    p.add_argument("--from-output", action="store_true", help="cues are timed to the current cut, not the source")
    p.add_argument("--offset", type=float, default=0.0)
    c = sub.add_parser("captions")
    c.add_argument("--doc", required=True)
    c.add_argument("--format", required=True, choices=["srt", "vtt"])
    c.add_argument("--out", required=True)
    c.add_argument("--start", type=float)
    c.add_argument("--end", type=float)
    c.add_argument("--no-rebase", action="store_true")
    c.add_argument("--short-lines", action="store_true", help="vertical-video lines: one line of 1 to 4 words")
    x = sub.add_parser("premiere-xml")
    x.add_argument("--cut", required=True)
    x.add_argument("--source", required=True)
    x.add_argument("--out", required=True)
    x.add_argument("--name", default="Vibe Edit")
    h = sub.add_parser("chapters")
    h.add_argument("--words", required=True, help="JSON list of words or {words:[...]} in output time")
    h.add_argument("--out-dir")
    h.add_argument("--prefix", default="chapters")
    h.add_argument("--min-sec", type=float, default=10.0)
    h.add_argument("--min-count", type=int, default=3)
    h.add_argument("--max-count", type=int)
    h.add_argument("--total", type=float)
    e = sub.add_parser("estimate")
    e.add_argument("--duration", type=float)
    e.add_argument("--source")
    e.add_argument("--width", type=int)
    e.add_argument("--height", type=int)
    e.add_argument("--fps", type=float)
    e.add_argument("--sample", action="store_true")
    e.add_argument("--free-dir")
    args = ap.parse_args()
    try:
        if args.cmd == "parse-captions":
            src = Path(args.path)
            if src.suffix.lower() not in (".srt", ".vtt"):
                raise EngineError("Import an .srt or .vtt file")
            if not src.is_file():
                raise EngineError(f"Caption file not found: {src}")
            res = parse_captions(decode_text(src.read_bytes()))
            cues = res["cues"]
            if args.offset:
                cues = [{**q, "start": round(max(0.0, q["start"] + args.offset), 3),
                         "end": round(q["end"] + args.offset, 3)} for q in cues if q["end"] + args.offset > 0]
            if args.from_output:
                if not args.ranges:
                    raise EngineError("--from-output needs --ranges")
                cut = _load(args.ranges)
                res["outsideCut"] = sum(1 for q in cues if not cues_to_source([q], cut))
                cues = cues_to_source(cues, cut)
            res["cues"] = cues
            res["cueCount"] = len(cues)
            emit(res)
        elif args.cmd == "captions":
            emit(export_captions(_load(args.doc), Path(args.out), args.format, args.start, args.end, not args.no_rebase,
                                 args.short_lines))
        elif args.cmd == "premiere-xml":
            emit(export_premiere_xml(_load(args.cut), Path(args.source), Path(args.out), args.name))
        elif args.cmd == "chapters":
            data = _load(args.words)
            words = data.get("words", []) if isinstance(data, dict) else data
            res = chapters_from_words(words, min_sec=args.min_sec, min_count=args.min_count,
                                      max_count=args.max_count, total_sec=args.total)
            res["chaptersText"] = chapter_lines(res["chapters"])
            res["description"] = description_draft(words, res["chapters"])
            if args.out_dir:
                d = Path(args.out_dir)
                d.mkdir(parents=True, exist_ok=True)
                cp, dp = d / f"{args.prefix}-chapters.txt", d / f"{args.prefix}-description.txt"
                cp.write_text(res["chaptersText"] + "\n")
                dp.write_text(res["description"])
                res["chaptersPath"], res["descriptionPath"] = str(cp), str(dp)
            emit(res)
        elif args.cmd == "estimate":
            info = probe(args.source) if args.source else {}
            duration = args.duration or info.get("durationSec") or 0.0
            free = shutil.disk_usage(args.free_dir).free if args.free_dir and Path(args.free_dir).exists() else None
            emit(estimate(float(duration), int(args.width or info.get("width") or 1920),
                          int(args.height or info.get("height") or 1080), float(args.fps or info.get("fps") or 30.0),
                          source=Path(args.source) if args.source else None,
                          has_audio=bool(info.get("hasAudio", True)), sample=args.sample, free_bytes=free))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
    except Exception as exc:
        cause = " ".join(str(exc).split()) or type(exc).__name__
        raise SystemExit(f"ERROR Could not prepare the deliverable. Check the inputs and try again. {cause}") from None


if __name__ == "__main__":
    main()
