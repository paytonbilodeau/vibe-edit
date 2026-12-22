"""Bring footage, images and references into a project.

Covers direct http(s) files, Google Drive and Dropbox share links, public video pages through
yt-dlp, web page captures through Playwright, Wikimedia Commons images and public video clips.
Every command prints one JSON object as the last stdout line and progress on stderr.

Usage:
  python3 -m engine.sources probe <file>
  python3 -m engine.sources import-url <url> --out-dir DIR [--max-bytes N] [--name NAME]
  python3 -m engine.sources capture-web <url> --out shot.png [--width 1920] [--height 1080]
                                        [--scale 1] [--full-page] [--selector CSS] [--wait-ms 0]
  python3 -m engine.sources commons-search <query> [--limit 12] [--type photo|any]
  python3 -m engine.sources commons-download <title-or-url> --out-dir DIR [--max-width 3840]
  python3 -m engine.sources fetch-clip <url> --start SEC --end SEC --out-dir DIR [--max-height 1080]
"""

from __future__ import annotations

import argparse
import email.message
import html
import http.client
import http.cookiejar
import ipaddress
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable

from engine.common import FFMPEG, EngineError, audio_encoder_args, emit, ffmpeg, log, probe, progress, video_encoder_args

REPO_URL = "https://github.com/paytonbilodeau/vibe-edit"
USER_AGENT = f"VibeEdit/2.0 (+{REPO_URL})"
COMMONS_API = "https://commons.wikimedia.org/w/api.php"
DEFAULT_MAX_BYTES = 50 * 1024 ** 3
DISK_MARGIN = 256 * 1024 * 1024
MAX_8K_WIDTH, MAX_8K_HEIGHT = 7680, 4320
RIGHTS_NOTE = ("Check that you have the rights to use this media. Public pages are not automatically free to "
               "reuse; credit the source and keep clips short when relying on fair use.")

VIDEO_EXTS = {".mp4", ".m4v", ".mov", ".mkv", ".webm", ".avi", ".mxf", ".mts", ".m2ts", ".mpg", ".mpeg",
              ".ogv", ".3gp", ".ts", ".wmv", ".flv"}
AUDIO_EXTS = {".wav", ".m4a", ".mp3", ".aac", ".flac", ".ogg", ".opus", ".aif", ".aiff", ".caf", ".wma"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".tif", ".tiff", ".bmp", ".heic", ".heif", ".svg", ".avif"}
LUT_EXTS = {".cube", ".3dl"}
FONT_EXTS = {".ttf", ".otf", ".woff", ".woff2", ".ttc"}
DOC_EXTS = {".txt", ".md", ".srt", ".vtt", ".json", ".pdf", ".html", ".htm", ".csv", ".rtf", ".docx", ".fountain"}
MEDIA_EXTS = VIDEO_EXTS | AUDIO_EXTS | IMAGE_EXTS
VIDEO_PAGE_HOSTS = ("youtube.com", "youtu.be", "vimeo.com", "tiktok.com", "instagram.com", "x.com", "twitter.com",
                    "twitch.tv", "facebook.com", "fb.watch", "dailymotion.com", "loom.com", "streamable.com",
                    "reddit.com", "bilibili.com", "rumble.com", "archive.org", "soundcloud.com")


# --------------------------------------------------------------------------- cancellation

class _Stop(SystemExit):
    pass


def _on_term(_sig: int, _frame: Any) -> None:
    raise _Stop(143)


def _install_term_handler() -> None:
    try:
        signal.signal(signal.SIGTERM, _on_term)
    except (ValueError, OSError):
        pass


# --------------------------------------------------------------------------- kinds and probing

def kind_for_ext(name: str) -> str | None:
    ext = Path(name).suffix.lower()
    for kind, exts in (("video", VIDEO_EXTS), ("audio", AUDIO_EXTS), ("image", IMAGE_EXTS),
                       ("lut", LUT_EXTS), ("font", FONT_EXTS), ("doc", DOC_EXTS)):
        if ext in exts:
            return kind
    return None


def sniff(path: Path) -> tuple[str | None, str | None]:
    """(kind, extension) from the first bytes, or (None, None) when unknown."""
    with path.open("rb") as fh:
        head = fh.read(512)
    low = head.lstrip().lower()
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image", ".png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image", ".jpg"
    if head[:4] == b"\x00\x00\x01\x00":
        return "image", ".ico"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image", ".gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image", ".webp"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "image", ".tif"
    if head[:2] == b"BM" and len(head) > 14:
        return "image", ".bmp"
    if head[4:12] in (b"ftypheic", b"ftypheix", b"ftypmif1", b"ftypavif"):
        return "image", ".avif" if head[8:12] == b"avif" else ".heic"
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "audio", ".wav"
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return "video", ".avi"
    if head[:4] == b"FORM" and head[8:12] in (b"AIFF", b"AIFC"):
        return "audio", ".aiff"
    if head[:4] == b"fLaC":
        return "audio", ".flac"
    if head[:4] == b"OggS":
        return ("video", ".ogv") if b"theora" in head.lower() else ("audio", ".ogg")
    if head[:3] == b"ID3" or (len(head) > 1 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0 and head[1] & 0x06):
        return "audio", ".mp3"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"M4A ", b"M4B "):
            return "audio", ".m4a"
        return "video", ".mov" if brand == b"qt  " else ".mp4"
    if head[4:8] in (b"moov", b"mdat", b"wide", b"free", b"skip"):
        return "video", ".mov"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "video", ".webm" if b"webm" in head else ".mkv"
    if len(head) > 188 and head[0] == 0x47 and head[188] == 0x47:
        return "video", ".ts"
    if head[:4] == b"%PDF":
        return "doc", ".pdf"
    if head[:4] in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
        return "font", ".otf" if head[:4] == b"OTTO" else ".ttf"
    if head[:4] in (b"wOFF", b"wOF2"):
        return "font", ".woff2" if head[:4] == b"wOF2" else ".woff"
    if low.startswith((b"<!doctype html", b"<html", b"<head", b"<body")):
        return "html", ".html"
    if low.startswith(b"<svg") or (low.startswith(b"<?xml") and b"<svg" in low):
        return "image", ".svg"
    return None, None


def probe_asset(path: Path, kind_hint: str | None = None) -> dict[str, Any]:
    """Kind, size and timing for a file about to become a project asset."""
    path = Path(path)
    if not path.is_file():
        raise EngineError(f"File not found: {path}")
    size = path.stat().st_size
    if size == 0:
        raise EngineError("The file is empty")
    sniffed, _ = sniff(path)
    kind = kind_hint or kind_for_ext(path.name) or sniffed
    if sniffed == "html" and kind in ("video", "audio", "image"):
        raise EngineError("This file is a web page, not media")
    out: dict[str, Any] = {"path": str(path), "name": path.name, "bytes": size, "kind": kind}
    if kind in ("video", "audio", "image") and path.suffix.lower() != ".svg":
        try:
            info = probe(path)
        except EngineError as exc:
            raise EngineError(f"FFmpeg cannot read this {kind} file: {str(exc).splitlines()[0]}") from exc
        if kind == "image" and (not info.get("width") or not info.get("height")):
            raise EngineError("The image has no readable size. Choose another file.")
        if kind == "video" and not info.get("hasVideo"):
            kind = "audio" if info.get("hasAudio") else kind
        if kind in ("video", "audio") and not (info.get("hasVideo") or info.get("hasAudio")):
            raise EngineError("The file has no audio or video streams")
        out["kind"] = kind
        if info.get("hasVideo"):
            out["width"], out["height"] = info.get("width"), info.get("height")
        if kind in ("video", "audio") and info.get("durationSec"):
            out["durationSec"] = round(float(info["durationSec"]), 3)
        if kind == "video":
            out["fps"] = info.get("fps")
        out["hasAudio"] = bool(info.get("hasAudio"))
        out["hasVideo"] = bool(info.get("hasVideo")) and kind != "image"
    if kind is None:
        raise EngineError(f"Unsupported file type: {path.suffix or 'no extension'}")
    return out


# --------------------------------------------------------------------------- HTTP

def _opener(jar: http.cookiejar.CookieJar | None = None) -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar or http.cookiejar.CookieJar()))


def _open(opener: urllib.request.OpenerDirector, url: str, timeout: float = 30.0,
          headers: dict[str, str] | None = None):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*", **(headers or {})})
    try:
        return opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        code = exc.code
        if code in (401, 403):
            raise EngineError(f"The link needs a sign-in or is private (HTTP {code}). Share it publicly or download it yourself.") from exc
        if code == 404:
            raise EngineError("Nothing found at that link (HTTP 404)") from exc
        if code == 429:
            raise EngineError("The site is rate limiting downloads (HTTP 429). Try again later.") from exc
        raise EngineError(f"Download failed with HTTP {code}") from exc
    except urllib.error.URLError as exc:
        raise EngineError(f"Could not reach {urllib.parse.urlparse(url).hostname}: {exc.reason}") from exc


def get_json(url: str, params: dict[str, Any], timeout: float = 20.0) -> Any:
    full = url + ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    with _open(_opener(), full, timeout, {"Accept": "application/json"}) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _host_is(host: str, *domains: str) -> bool:
    return any(host == d or host.endswith("." + d) for d in domains)


def drive_file_id(url: str) -> str | None:
    u = urllib.parse.urlparse(url)
    m = re.search(r"/d/([A-Za-z0-9_-]{10,})", u.path)
    if m:
        return m.group(1)
    q = urllib.parse.parse_qs(u.query)
    ids = q.get("id")
    return ids[0] if ids and re.fullmatch(r"[A-Za-z0-9_-]{10,}", ids[0]) else None


def classify_url(url: str) -> dict[str, Any]:
    """Decide how to fetch a link: direct file, Google Drive, Dropbox or a video page."""
    u = urllib.parse.urlparse(url.strip())
    if u.scheme not in ("http", "https") or not u.hostname:
        raise EngineError("Use an http or https link")
    host = u.hostname.lower()
    if _host_is(host, "drive.google.com", "docs.google.com", "drive.usercontent.google.com"):
        if "/folders/" in u.path or "/drive/folders" in u.path:
            raise EngineError("Google Drive folder links are not supported. Share a single file instead.")
        if host == "docs.google.com" and re.match(r"^/(document|spreadsheets|presentation|forms)/", u.path):
            raise EngineError("Google Docs, Sheets and Slides links are not media files")
        fid = drive_file_id(url)
        if not fid:
            raise EngineError("Could not find the file id in this Google Drive link")
        return {"via": "drive", "url": f"https://drive.usercontent.google.com/download?id={fid}&export=download",
                "fileId": fid}
    if _host_is(host, "dropbox.com", "dropboxusercontent.com"):
        if re.match(r"^/(sh|scl/fo)/", u.path):
            raise EngineError("Dropbox folder links are not supported. Share a single file instead.")
        if _host_is(host, "dropboxusercontent.com"):
            return {"via": "dropbox", "url": url}
        q = [(k, v) for k, v in urllib.parse.parse_qsl(u.query, keep_blank_values=True) if k not in ("dl", "raw")]
        q.append(("dl", "1"))
        return {"via": "dropbox", "url": urllib.parse.urlunparse(u._replace(query=urllib.parse.urlencode(q)))}
    if _host_is(host, *VIDEO_PAGE_HOSTS) and Path(u.path).suffix.lower() not in MEDIA_EXTS:
        return {"via": "page", "url": url}
    return {"via": "direct", "url": url}


class _FormParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.forms: list[dict[str, Any]] = []
        self.links: list[str] = []
        self.title = ""
        self._in_title = False
        self._form: dict[str, Any] | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "form":
            self._form = {"id": a.get("id", ""), "action": a.get("action", ""), "method": a.get("method", "get"), "inputs": []}
            self.forms.append(self._form)
        elif tag == "input" and self._form is not None and a.get("name"):
            self._form["inputs"].append((a["name"], a.get("value", "")))
        elif tag == "a" and a.get("href"):
            self.links.append(a["href"])
        elif tag == "title":
            self._in_title = True

    def handle_endtag(self, tag: str) -> None:
        if tag == "form":
            self._form = None
        elif tag == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title += data


def drive_confirm_url(page: str, base_url: str, jar: http.cookiejar.CookieJar | None = None) -> str | None:
    """The next URL behind a Google Drive "can't scan this file for viruses" page, if any."""
    parser = _FormParser()
    try:
        parser.feed(page)
    except Exception:  # noqa: BLE001 - malformed markup still has the parts we read
        pass
    for form in parser.forms:
        action = form["action"]
        if form["id"] == "download-form" or "download" in action or "/uc" in action:
            names = {k for k, _ in form["inputs"]}
            if "confirm" in names or "id" in names or form["id"] == "download-form":
                target = urllib.parse.urljoin(base_url, action or base_url)
                sep = "&" if "?" in target else "?"
                return target + sep + urllib.parse.urlencode(form["inputs"])
    for href in parser.links:
        if "confirm=" in href and ("export=download" in href or "/uc" in href or "download" in href):
            return urllib.parse.urljoin(base_url, html.unescape(href))
    if jar is not None:
        for cookie in jar:
            if cookie.name.startswith("download_warning"):
                sep = "&" if "?" in base_url else "?"
                return f"{base_url}{sep}confirm={urllib.parse.quote(cookie.value)}"
    return None


def _drive_page_error(page: str) -> str:
    low = page.lower()
    if "quota" in low or "too many users" in low:
        return "Google Drive says this file was downloaded too often today. Try again later or copy it to your own Drive."
    if "accounts.google.com" in low or "servicelogin" in low or "request access" in low or "you need access" in low:
        return "This Google Drive file is private. Set sharing to Anyone with the link, then try again."
    return "Google Drive returned a page instead of the file. Check that the link shares a single file with Anyone with the link."


def _filename_from_headers(headers: Any) -> str | None:
    cd = headers.get("Content-Disposition") if headers else None
    if not cd:
        return None
    msg = email.message.Message()
    msg["content-disposition"] = cd
    name = msg.get_filename()
    return name or None


def safe_name(name: str, fallback: str = "download") -> str:
    base = Path(urllib.parse.unquote(name or "")).name
    base = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", "_", base).strip().lstrip(".")
    base = re.sub(r"\s+", " ", base)
    if len(base) > 120:
        stem, ext = os.path.splitext(base)
        base = stem[: 120 - len(ext)] + ext
    return base or fallback


def unique_path(directory: Path, name: str) -> Path:
    candidate = directory / name
    stem, ext = os.path.splitext(name)
    i = 2
    while candidate.exists():
        candidate = directory / f"{stem} ({i}){ext}"
        i += 1
    return candidate


def _check_disk(directory: Path, need: int) -> None:
    try:
        free = shutil.disk_usage(directory).free
    except OSError:
        return
    if need and free < need + DISK_MARGIN:
        raise EngineError(f"Not enough free disk space: the file needs {need / 1e9:.2f} GB and "
                          f"{free / 1e9:.2f} GB is free")


def _stream_to(resp: Any, dest: Path, total: int | None, max_bytes: int, report: Callable[[float, str], None]) -> int:
    got = 0
    last = 0.0
    with dest.open("wb") as fh:
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            got += len(chunk)
            if got > max_bytes:
                raise EngineError(f"The file is larger than the {max_bytes / 1e9:.1f} GB limit")
            fh.write(chunk)
            now = time.monotonic()
            if now - last > 0.5:
                last = now
                if total:
                    report(min(99.0, 100.0 * got / total), f"Downloading {got / 1e6:.0f} of {total / 1e6:.0f} MB")
                else:
                    report(0.0, f"Downloading {got / 1e6:.0f} MB")
    if total and got < total:
        raise EngineError("The download stopped early. Try again.")
    return got


def _finish_media(part: Path, out_dir: Path, name: str, allowed: set[str] | None = None) -> dict[str, Any]:
    kind, ext = sniff(part)
    if kind == "html":
        raise EngineError("The link returned a web page, not a media file")
    stated = kind_for_ext(name)
    if kind is None and stated in ("video", "audio"):
        kind = stated  # Some containers (MXF, MPEG-PS) have no simple signature; FFmpeg decides below.
    if kind is None:
        raise EngineError("The download is not a video, audio or image file this editor can use")
    if allowed and kind not in allowed:
        raise EngineError(f"The download is {kind}, not {' or '.join(sorted(allowed))}")
    if Path(name).suffix.lower() not in (VIDEO_EXTS | AUDIO_EXTS | IMAGE_EXTS) or (stated and stated != kind):
        name = Path(name).stem + (ext or ".bin")
    final = unique_path(out_dir, safe_name(name))
    part.rename(final)
    try:
        info = probe_asset(final, kind)
    except EngineError:
        final.unlink(missing_ok=True)
        raise
    return info


def download(url: str, out_dir: Path, *, max_bytes: int = DEFAULT_MAX_BYTES, name: str | None = None,
             allowed: set[str] | None = None, report: Callable[[float, str], None] | None = None) -> dict[str, Any]:
    """Fetch a direct, Drive or Dropbox link into out_dir. Video pages go through yt-dlp."""
    report = report or (lambda pct, label: progress(pct, label))
    info = classify_url(url)
    if info["via"] == "page":
        return ytdlp_download(url, out_dir, max_bytes=max_bytes, report=report)
    out_dir.mkdir(parents=True, exist_ok=True)
    jar = http.cookiejar.CookieJar()
    opener = _opener(jar)
    target = info["url"]
    report(1, "Connecting")
    for hop in range(5):
        resp = _open(opener, target, timeout=60)
        ctype = (resp.headers.get("Content-Type") or "").lower()
        if "text/html" in ctype:
            page = resp.read(2 * 1024 * 1024).decode("utf-8", "replace")
            resp.close()
            nxt = drive_confirm_url(page, resp.geturl(), jar) if hop < 3 else None
            if nxt and nxt != target:
                report(2, "Confirming large Google Drive file")
                target = nxt
                continue
            if info["via"] == "drive":
                raise EngineError(_drive_page_error(page))
            if info["via"] == "direct" and ytdlp_bin():
                return ytdlp_download(url, out_dir, max_bytes=max_bytes, report=report)
            raise EngineError("This link opens a web page, not a media file. Use a direct file link, or install "
                              "yt-dlp to import from video pages.")
        break
    else:
        raise EngineError("Too many redirects while following the link")
    total = int(resp.headers.get("Content-Length") or 0) or None
    if total and total > max_bytes:
        resp.close()
        raise EngineError(f"The file is {total / 1e9:.2f} GB, over the {max_bytes / 1e9:.1f} GB limit")
    _check_disk(out_dir, total or 0)
    final_url = resp.geturl()
    fname = name or _filename_from_headers(resp.headers) or Path(urllib.parse.urlparse(final_url).path).name \
        or Path(urllib.parse.urlparse(url).path).name or "download"
    if name and not Path(name).suffix:
        header_name = _filename_from_headers(resp.headers) or Path(urllib.parse.urlparse(final_url).path).name
        fname = name + Path(header_name or "").suffix
    part = out_dir / f".vibe-download-{os.getpid()}.part"
    try:
        with resp:
            got = _stream_to(resp, part, total, max_bytes, report)
        report(99, "Checking the file")
        media = _finish_media(part, out_dir, safe_name(fname), allowed)
    finally:
        part.unlink(missing_ok=True)
    return {**media, "sourceUrl": url, "resolvedUrl": final_url, "via": info["via"], "bytes": got,
            "contentType": ctype or None, "needsReview": False}


# --------------------------------------------------------------------------- yt-dlp

def ytdlp_bin() -> str | None:
    from engine.setup_tools import ytdlp_bin as resolve_ytdlp
    return resolve_ytdlp()


def _ytdlp_run(args: list[str], out_dir: Path, report: Callable[[float, str], None]) -> dict[str, str]:
    exe = ytdlp_bin()
    if not exe:
        raise EngineError("yt-dlp is not installed. Set it up with `vibe-edit setup yt-dlp --confirm` "
                          "for authorized public video imports, or supply a local file.")
    out_dir.mkdir(parents=True, exist_ok=True)
    # A personal config may enable browser cookies, plugins or post-download commands.
    cmd = [exe, "--ignore-config", "--no-plugin-dirs"]
    if os.path.isabs(FFMPEG):
        cmd.extend(["--ffmpeg-location", FFMPEG])
    if shutil.which("node") and _host_is(urllib.parse.urlparse(args[-1]).hostname or "",
                                         "youtube.com", "youtu.be", "youtube-nocookie.com"):
        cmd.extend(["--js-runtimes", "node"])
    cmd.extend(args)
    meta: dict[str, str] = {}
    tail: list[str] = []
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, bufsize=1)
    try:
        assert proc.stdout is not None
        for raw in proc.stdout:
            line = raw.rstrip("\n")
            m = re.match(r"^VIBE_PROGRESS\s+([\d.]+)%", line.strip())
            if m:
                report(min(97.0, float(m.group(1)) * 0.97), "Downloading with yt-dlp")
                continue
            m = re.match(r"^VIBE_(FILE|TITLE|UPLOADER|PAGE|LICENSE|DURATION|ID)\s(.*)$", line)
            if m:
                meta[m.group(1).lower()] = m.group(2).strip()
                continue
            if line.strip():
                tail = [*tail[-20:], line]
        code = proc.wait()
    except BaseException:
        proc.terminate()
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            proc.kill()
        raise
    finally:
        if proc.stdout:
            proc.stdout.close()
    if code != 0:
        msg = next((t for t in reversed(tail) if "ERROR" in t), tail[-1] if tail else f"exit {code}")
        raise EngineError(f"yt-dlp could not download this link: {msg.replace('ERROR: ', '')[:400]}")
    if any("larger than max-filesize" in t for t in tail):
        raise EngineError("The video is larger than the size limit")
    return meta


def _ytdlp_common(max_bytes: int, max_height: int, out_dir: Path) -> list[str]:
    return [
        "--no-playlist", "--no-mtime", "--windows-filenames", "--no-part",
        "-f", f"bv*[height<={max_height}]+ba/b[height<={max_height}]/bv*+ba/b",
        "--merge-output-format", "mp4",
        "--max-filesize", str(max_bytes),
        "--progress", "--newline", "--progress-template", "download:VIBE_PROGRESS %(progress._percent_str)s",
        "-o", str(out_dir / "%(title).80B [%(id)s].%(ext)s"),
        "--print", "after_move:VIBE_FILE %(filepath)s",
        "--print", "after_move:VIBE_TITLE %(title)s",
        "--print", "after_move:VIBE_UPLOADER %(uploader)s",
        "--print", "after_move:VIBE_PAGE %(webpage_url)s",
        "--print", "after_move:VIBE_LICENSE %(license)s",
        "--print", "after_move:VIBE_DURATION %(duration)s",
    ]


def _ytdlp_result(meta: dict[str, str], out_dir: Path, url: str) -> dict[str, Any]:
    path = Path(meta["file"]) if meta.get("file") else None
    if path is None or not path.is_file():
        files = sorted((p for p in out_dir.iterdir() if p.is_file() and not p.name.startswith(".")
                        and p.suffix.lower() in MEDIA_EXTS), key=lambda p: p.stat().st_mtime)
        path = files[-1] if files else None
    if path is None:
        raise EngineError("yt-dlp finished without a file. The video may be larger than the size limit.")
    info = probe_asset(path)
    clean = {k: v for k, v in meta.items() if v and v != "NA"}
    return {**info, "sourceUrl": clean.get("page", url), "via": "page", "title": clean.get("title"),
            "uploader": clean.get("uploader"), "license": clean.get("license"), "needsReview": True,
            "rightsNote": RIGHTS_NOTE}


def ytdlp_download(url: str, out_dir: Path, *, max_bytes: int = DEFAULT_MAX_BYTES, max_height: int = 2160,
                   report: Callable[[float, str], None] | None = None) -> dict[str, Any]:
    report = report or (lambda pct, label: progress(pct, label))
    report(1, "Reading the video page")
    meta = _ytdlp_run([*_ytdlp_common(max_bytes, max_height, out_dir), url], out_dir, report)
    return _ytdlp_result(meta, out_dir, url)


def parse_time(value: str | float) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if re.fullmatch(r"\d+(\.\d+)?", text):
        return float(text)
    parts = text.split(":")
    if not 2 <= len(parts) <= 3 or not all(re.fullmatch(r"\d+(\.\d+)?", p) for p in parts):
        raise EngineError(f"Not a time: {value}. Use seconds or h:mm:ss.")
    total = 0.0
    for p in parts:
        total = total * 60 + float(p)
    return total


def fetch_clip(url: str, start: float, end: float, out_dir: Path, *, max_height: int = 1080,
               max_bytes: int = 4 * 1024 ** 3) -> dict[str, Any]:
    """Download only [start, end] of a public video through yt-dlp --download-sections."""
    classify_url(url)
    if start < 0 or end <= start:
        raise EngineError("The clip end must be after its start")
    if end - start > 1800:
        raise EngineError("Clips are limited to 30 minutes. Import the whole video instead.")
    report = lambda pct, label: progress(pct, label)  # noqa: E731
    report(1, "Reading the video page")
    args = [*_ytdlp_common(max_bytes, max_height, out_dir),
            "--download-sections", f"*{start:.3f}-{end:.3f}", "--force-keyframes-at-cuts", url]
    before = {p.name for p in out_dir.iterdir()} if out_dir.is_dir() else set()
    try:
        meta = _ytdlp_run(args, out_dir, report)
        res = _ytdlp_result(meta, out_dir, url)
    except EngineError as exc:
        # Section downloads stream through FFmpeg, which can fail where yt-dlp's own downloader works
        # (for example an FFmpeg build that cannot verify TLS certificates). Fetch the whole video instead.
        if "ffmpeg" not in str(exc).lower():
            raise
        log(f"Section download failed ({exc}); downloading the whole video and trimming it here")
        for leftover in out_dir.iterdir():
            if leftover.name not in before and leftover.is_file():
                leftover.unlink(missing_ok=True)
        res = _clip_by_trim(url, start, end, out_dir, max_height, max_bytes, report)
    got = float(res.get("durationSec") or 0.0)
    want = end - start
    res.update({"startSec": start, "endSec": end, "requestedSec": round(want, 3)})
    if got and abs(got - want) > max(1.0, want * 0.1):
        res["warning"] = f"The clip is {got:.1f} s long; {want:.1f} s was requested. Check the in and out points."
    return res


def _clip_by_trim(url: str, start: float, end: float, out_dir: Path, max_height: int, max_bytes: int,
                  report: Callable[[float, str], None]) -> dict[str, Any]:
    full_dir = out_dir / ".vibe-full"
    if full_dir.exists():
        shutil.rmtree(full_dir, ignore_errors=True)
    try:
        meta = _ytdlp_run([*_ytdlp_common(max_bytes, max_height, full_dir), url], full_dir,
                          lambda pct, label: report(pct * 0.85, label))
        full = _ytdlp_result(meta, full_dir, url)
        src = Path(full["path"])
        total = float(full.get("durationSec") or 0.0)
        if total and start >= total:
            raise EngineError(f"The clip starts at {start:.1f} s but the video is {total:.1f} s long")
        report(88, "Trimming the clip")
        out = unique_path(out_dir, safe_name(f"{src.stem} {start:.0f}-{end:.0f}s.mp4"))
        args = ["-ss", f"{start:.3f}", "-i", str(src), "-t", f"{end - start:.3f}", "-map", "0:v:0?", "-map", "0:a:0?"]
        if full.get("hasVideo"):
            args += video_encoder_args(int(full.get("width") or 1280), int(full.get("height") or 720),
                                       float(full.get("fps") or 30.0))
        if full.get("hasAudio"):
            args += audio_encoder_args("192k")
        ffmpeg([*args, "-movflags", "+faststart", str(out)])
    finally:
        shutil.rmtree(full_dir, ignore_errors=True)
    info = probe_asset(out)
    return {**info, **{k: full[k] for k in ("sourceUrl", "via", "title", "uploader", "license", "needsReview", "rightsNote")},
            "trimmedLocally": True}


# --------------------------------------------------------------------------- web capture

def find_playwright() -> str | None:
    """Package directory of playwright or playwright-core, as the Creative Stack check finds it."""
    env = os.environ.get("VIBE_PLAYWRIGHT_DIR")
    if env and (Path(env) / "package.json").exists():
        return env
    from engine.setup_tools import node_module_paths
    for root in node_module_paths():
        for pkg in ("playwright", "playwright-core"):
            d = Path(root) / pkg
            if (d / "package.json").exists():
                return str(d)
    return None


_CAPTURE_DRIVER = r"""
const [pwDir, url, outPng, wStr, hStr, scaleStr, full, selector, waitStr, timeoutStr, chromePath] = process.argv.slice(2);
const pw = require(pwDir);
const timeout = Number(timeoutStr);
(async () => {
  let browser;
  const launchOpts = { headless: true, args: ['--disk-cache-size=0', '--disable-gpu-shader-disk-cache'] };
  try {
    browser = await pw.chromium.launch(launchOpts);
  } catch (err) {
    if (!chromePath) throw err;
    browser = await pw.chromium.launch({ ...launchOpts, executablePath: chromePath });
  }
  try {
    const context = await browser.newContext({
      viewport: { width: Number(wStr), height: Number(hStr) }, deviceScaleFactor: Number(scaleStr),
    });
    const page = await context.newPage();
    let status = null;
    try {
      const resp = await page.goto(url, { waitUntil: 'networkidle', timeout });
      status = resp ? resp.status() : null;
    } catch (err) {
      if (page.url() === 'about:blank') throw err;
    }
    const waitMs = Number(waitStr);
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    if (selector) {
      const el = page.locator(selector).first();
      await el.waitFor({ state: 'visible', timeout });
      await el.screenshot({ path: outPng, timeout });
    } else {
      await page.screenshot({ path: outPng, fullPage: full === '1', timeout });
    }
    const title = await page.title();
    process.stdout.write(JSON.stringify({ title, finalUrl: page.url(), status }) + '\n');
  } finally {
    await browser.close();
  }
})().catch((err) => {
  process.stderr.write(String((err && err.message) || err).split('\n')[0] + '\n');
  process.exit(1);
});
"""


def png_size(path: Path) -> tuple[int, int]:
    with path.open("rb") as fh:
        head = fh.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        raise EngineError("The capture is not a PNG")
    return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")


def _capture_with_chrome(chrome: str, url: str, out: Path, width: int, height: int, scale: float,
                         wait_ms: int, timeout_sec: float) -> dict[str, Any]:
    """Viewport capture with the installed Chrome in headless mode, on a throwaway profile."""
    progress(10, "Opening the page in headless Chrome")
    with tempfile.TemporaryDirectory(prefix="vibe-capture-") as profile:
        cmd = [chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
               "--no-default-browser-check", "--disk-cache-size=0", "--disable-gpu-shader-disk-cache",
               f"--user-data-dir={profile}", f"--window-size={int(width)},{int(height)}",
               f"--force-device-scale-factor={scale}", f"--virtual-time-budget={max(500, int(wait_ms))}",
               f"--screenshot={out}", url]
        try:
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout_sec + 30)
        except subprocess.TimeoutExpired as exc:
            raise EngineError("The page took too long to capture") from exc
    if proc.returncode != 0 or not out.is_file():
        tail = (proc.stderr or "").strip().splitlines()
        raise EngineError(f"Web capture failed: {(tail[-1] if tail else 'unknown error')[:300]}")
    w, h = png_size(out)
    record = {"url": url, "finalUrl": url, "title": "", "capturedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "httpStatus": None, "viewport": {"width": width, "height": height}, "deviceScale": scale,
              "fullPage": False, "selector": None, "via": "chrome-headless"}
    sidecar = out.with_suffix(".json")
    sidecar.write_text(json.dumps(record, indent=2))
    progress(100, "Captured")
    return {"outputPath": str(out), "metadataPath": str(sidecar), "kind": "image", "width": w, "height": h,
            "bytes": out.stat().st_size, **record}


def capture_web(url: str, out: Path, *, width: int = 1920, height: int = 1080, scale: float = 1.0,
                full_page: bool = False, selector: str | None = None, wait_ms: int = 0,
                timeout_sec: float = 45.0) -> dict[str, Any]:
    u = urllib.parse.urlparse(url)
    if u.scheme not in ("http", "https", "file"):
        raise EngineError("Capture an http, https or file link")
    if not (200 <= width <= MAX_8K_WIDTH and 200 <= height <= MAX_8K_HEIGHT):
        raise EngineError(f"Viewport must be 200 to {MAX_8K_WIDTH} wide and 200 to {MAX_8K_HEIGHT} high")
    if not 0.5 <= scale <= 8:
        raise EngineError("Device scale must be between 0.5 and 8")
    if width * scale > MAX_8K_WIDTH + 0.5 or (not full_page and height * scale > MAX_8K_HEIGHT + 0.5):
        raise EngineError(f"Captures are limited to 8K ({MAX_8K_WIDTH}x{MAX_8K_HEIGHT}). Lower the scale or the viewport.")
    node = shutil.which("node")
    if not node:
        raise EngineError("Node.js is required for web captures")
    pw_dir = find_playwright()
    from engine.setup_tools import system_chrome
    chrome = os.environ.get("VIBE_EDIT_CHROME") or system_chrome() or ""
    out.parent.mkdir(parents=True, exist_ok=True)
    if not pw_dir:
        if not chrome or full_page or selector:
            raise EngineError("Web capture needs Playwright for full-page or element captures, or Google Chrome for "
                              "a viewport capture. Install it with `vibe-edit setup playwright` "
                              "(npm install -g playwright && npx playwright install chromium).")
        return _capture_with_chrome(chrome, url, out, width, height, scale, wait_ms, timeout_sec)
    progress(10, "Opening the page")
    with tempfile.TemporaryDirectory(prefix="vibe-capture-") as tmpd:
        driver = Path(tmpd) / "capture.cjs"
        driver.write_text(_CAPTURE_DRIVER)
        cmd = [node, str(driver), pw_dir, url, str(out), str(int(width)), str(int(height)), str(scale),
               "1" if full_page else "0", selector or "", str(max(0, int(wait_ms))),
               str(int(timeout_sec * 1000)), chrome]
        try:
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                  timeout=timeout_sec * 2 + 30)
        except subprocess.TimeoutExpired as exc:
            raise EngineError("The page took too long to capture") from exc
    if proc.returncode != 0 or not out.is_file():
        msg = (proc.stderr or "").strip().splitlines()
        hint = msg[-1] if msg else "unknown error"
        if "Executable doesn't exist" in hint or "browserType.launch" in hint:
            hint = "No Chromium found. Run `npx playwright install chromium` or install Google Chrome."
        raise EngineError(f"Web capture failed: {hint[:300]}")
    meta = json.loads((proc.stdout or "{}").strip().splitlines()[-1] or "{}")
    w, h = png_size(out)
    captured_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    record = {"url": url, "finalUrl": meta.get("finalUrl") or url, "title": (meta.get("title") or "").strip(),
              "capturedAt": captured_at, "httpStatus": meta.get("status"), "viewport": {"width": width, "height": height},
              "deviceScale": scale, "fullPage": full_page, "selector": selector or None}
    sidecar = out.with_suffix(".json")
    sidecar.write_text(json.dumps(record, indent=2))
    progress(100, "Captured")
    return {"outputPath": str(out), "metadataPath": str(sidecar), "kind": "image", "width": w, "height": h,
            "bytes": out.stat().st_size, **record}


# --------------------------------------------------------------------------- Wikimedia Commons

class _Text(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def plain(value: Any) -> str:
    if not value:
        return ""
    p = _Text()
    try:
        p.feed(str(value))
    except Exception:  # noqa: BLE001
        return re.sub(r"<[^>]+>", "", str(value)).strip()
    return re.sub(r"\s+", " ", "".join(p.parts)).strip()


def _meta(ext: dict[str, Any], key: str) -> str:
    v = ext.get(key)
    return plain(v.get("value")) if isinstance(v, dict) else ""


FREE_LICENSE = re.compile(r"(?i)\b(cc0|public domain|pd\b|pd-|cc[ -]by|cc[ -]by-sa|gfdl|free art|attribution)")


def commons_entry(page: dict[str, Any]) -> dict[str, Any] | None:
    infos = page.get("imageinfo") or []
    if not infos:
        return None
    ii = infos[0]
    ext = ii.get("extmetadata") or {}
    title = page.get("title", "")
    license_name = _meta(ext, "LicenseShortName") or _meta(ext, "UsageTerms")
    artist = _meta(ext, "Artist") or _meta(ext, "Credit")
    required = _meta(ext, "AttributionRequired").lower() not in ("false", "0", "no")
    label = _meta(ext, "ObjectName") or re.sub(r"^File:", "", Path(title).stem)
    page_url = ii.get("descriptionurl") or ""
    parts = [f'"{label}"']
    if artist:
        parts.append(f"by {artist}")
    attribution = " ".join(parts) + (f", {license_name}" if license_name else "") + f", via Wikimedia Commons ({page_url})"
    return {
        "title": title, "label": label, "pageUrl": page_url, "url": ii.get("url"),
        "thumbUrl": ii.get("thumburl") or ii.get("url"), "width": ii.get("width"), "height": ii.get("height"),
        "thumbWidth": ii.get("thumbwidth"), "thumbHeight": ii.get("thumbheight"),
        "mime": ii.get("mime"), "bytes": ii.get("size"), "license": license_name or None,
        "licenseUrl": _meta(ext, "LicenseUrl") or None, "artist": artist or None,
        "attributionRequired": required, "attribution": attribution,
        "description": _meta(ext, "ImageDescription")[:400] or None,
        "freeLicense": bool(license_name and FREE_LICENSE.search(license_name)),
    }


_EXTMETA = "LicenseShortName|Artist|Credit|AttributionRequired|ObjectName|ImageDescription|LicenseUrl|UsageTerms"


class _CommonsSearchBusy(EngineError):
    """The search backend is unavailable. Other Commons indexes may still work."""


def commons_search(query: str, limit: int = 12, kind: str = "photo", thumb_width: int = 640) -> dict[str, Any]:
    q = query.strip()
    if not q:
        raise EngineError("Search for something, such as 'harbor at night'")
    limit = max(1, min(int(limit), 50))
    search = f"{q} filetype:bitmap" if kind == "photo" else q
    api = os.environ.get("VIBE_COMMONS_API", COMMONS_API)
    params = {
        "action": "query", "format": "json", "formatversion": "2", "generator": "search", "gsrsearch": search,
        "gsrnamespace": "6", "gsrlimit": str(limit), "prop": "imageinfo", "iiprop": "url|size|mime|extmetadata",
        "iiurlwidth": str(thumb_width), "iiextmetadatafilter": _EXTMETA, "maxlag": "5",
    }
    prefix = ""
    try:
        data = _commons_query(api, params)
    except _CommonsSearchBusy:
        # The filename index does not depend on full-text search. Stay on
        # Commons and keep imageinfo, licensing, attribution and width settings.
        prefix = " ".join(q.replace("_", " ").split())
        if not prefix or len(prefix.encode("utf-8")) > 240:
            raise
        by_name = {k: v for k, v in params.items() if not k.startswith("gsr")}
        by_name.update(generator="allimages", gaiprefix=prefix[0].upper() + prefix[1:], gailimit=str(limit))
        data = _commons_query(api, by_name, tries=1)
    pages = sorted((data.get("query") or {}).get("pages") or [], key=lambda p: p.get("index", 0))
    results = [e for e in (commons_entry(p) for p in pages) if e]
    response = {"query": q, "source": "Wikimedia Commons"}
    if prefix:
        results = [e for e in results if e["title"].replace("_", " ").casefold().startswith("file:" + prefix.casefold())
                   and (kind != "photo" or e["mime"] in {"image/jpeg", "image/png", "image/webp", "image/tiff", "image/gif", "image/avif"})]
        response.update(searchMode="filename", warning="Full-text search is busy. These are filename matches only. "
                        "If none fit, use an approved local frame or try again later.")
    return {**response, "count": len(results), "results": results}


def _commons_query(api: str, params: dict[str, Any], tries: int = 3) -> dict[str, Any]:
    """Query the Commons API, waiting and retrying when it reports lag or a busy search backend."""
    for attempt in range(tries):
        data = get_json(api, params)
        err = data.get("error") if isinstance(data, dict) else None
        if not err:
            return data
        info = str(err.get("info", "unknown"))
        if attempt + 1 < tries and (err.get("code") == "maxlag" or "busy" in info.lower() or "try again" in info.lower()):
            time.sleep(float(os.environ.get("VIBE_COMMONS_RETRY_SEC", "2")) * (attempt + 1))
            continue
        if params.get("generator") == "search" and err.get("code") in ("cirrussearch-too-busy-error", "search-error") and "busy" in info.lower():
            raise _CommonsSearchBusy(f"Wikimedia Commons error: {info}")
        raise EngineError(f"Wikimedia Commons error: {info}")
    raise EngineError("Wikimedia Commons is busy. Try again in a minute.")


def commons_title(value: str) -> str:
    v = value.strip()
    if v.startswith(("http://", "https://")):
        u = urllib.parse.urlparse(v)
        path = urllib.parse.unquote(u.path)
        if "/wiki/" in path:
            v = path.split("/wiki/", 1)[1]
        elif u.hostname and u.hostname.endswith("upload.wikimedia.org"):
            parts = path.strip("/").split("/")
            v = parts[-2] if "thumb" in parts and len(parts) >= 2 else parts[-1]
        else:
            raise EngineError("Use a Wikimedia Commons file title or link")
    v = v.replace("_", " ")
    if not re.match(r"(?i)^(file|image):", v):
        v = "File:" + v
    return "File:" + v.split(":", 1)[1]


def commons_download(value: str, out_dir: Path, max_width: int | None = 3840) -> dict[str, Any]:
    title = commons_title(value)
    api = os.environ.get("VIBE_COMMONS_API", COMMONS_API)
    params = {"action": "query", "format": "json", "formatversion": "2", "titles": title, "prop": "imageinfo",
              "iiprop": "url|size|mime|extmetadata", "iiextmetadatafilter": _EXTMETA, "maxlag": "5"}
    if max_width:
        params["iiurlwidth"] = str(int(max_width))
    data = _commons_query(api, params)
    pages = (data.get("query") or {}).get("pages") or []
    if not pages or pages[0].get("missing") or not pages[0].get("imageinfo"):
        raise EngineError(f"{title} was not found on Wikimedia Commons")
    entry = commons_entry(pages[0])
    assert entry is not None
    is_svg = (entry.get("mime") or "").endswith("svg+xml")
    use_thumb = bool(max_width and pages[0]["imageinfo"][0].get("thumburl") and
                     (is_svg or (entry.get("width") or 0) > max_width))
    file_url = pages[0]["imageinfo"][0]["thumburl"] if use_thumb else entry["url"]
    out_dir.mkdir(parents=True, exist_ok=True)
    name = safe_name(Path(urllib.parse.unquote(urllib.parse.urlparse(file_url).path)).name)
    res = download(file_url, out_dir, max_bytes=500 * 1024 ** 2, name=name, allowed={"image"},
                   report=lambda pct, label: progress(pct, label))
    path = Path(res["path"])
    sidecar = path.with_name(path.name + ".attribution.txt")
    sidecar.write_text(
        f"{entry['attribution']}\n"
        f"License: {entry.get('license') or 'see the file page'}"
        f"{' (' + entry['licenseUrl'] + ')' if entry.get('licenseUrl') else ''}\n"
        f"Author: {entry.get('artist') or 'see the file page'}\n"
        f"Source: {entry['pageUrl']}\n")
    return {**res, "kind": "image", "source": "commons", "title": entry["title"], "license": entry.get("license"),
            "licenseUrl": entry.get("licenseUrl"), "artist": entry.get("artist"),
            "attribution": entry["attribution"], "attributionRequired": entry["attributionRequired"],
            "sourceUrl": entry["pageUrl"], "fileUrl": file_url, "attributionPath": str(sidecar),
            "needsReview": not entry["freeLicense"], "originalWidth": entry.get("width"),
            "originalHeight": entry.get("height")}


# --------------------------------------------------------------------------- brand icons

SIMPLE_ICONS_URLS = (
    "https://cdn.simpleicons.org/{slug}/{color}",                        # brand colour unless one is given
    "https://cdn.jsdelivr.net/npm/simple-icons@latest/icons/{slug}.svg",  # single colour copy
)
SIMPLE_ICONS_LICENSE = "CC0-1.0"
SIMPLE_ICONS_LICENSE_URL = "https://creativecommons.org/publicdomain/zero/1.0/"
TRADEMARK_NOTE = "The logo is a trademark of its owner. Use it to refer to the product and follow its brand rules."
ICON_MAX_BYTES = 4 * 1024 * 1024
LOW_RES_ICON_PX = 128


def simple_icons_slug(name: str) -> str:
    """Turn a product name into its Simple Icons slug ("Node.js" -> "nodedotjs", "C++" -> "cplusplus")."""
    s = name.strip().lower()
    for a, b in (("+", "plus"), (".", "dot"), ("&", "and"), ("đ", "d"), ("ħ", "h"), ("ı", "i"), ("ĸ", "k"),
                 ("ŀ", "l"), ("ł", "l"), ("ß", "ss"), ("ŧ", "t")):
        s = s.replace(a, b)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]", "", s)


def _public_address(address: str) -> None:
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local:
        raise EngineError("Icons need a public web address. Choose a public site.")


def _icon_url(url: str) -> urllib.parse.SplitResult:
    try:
        parsed = urllib.parse.urlsplit(url)
        host = (parsed.hostname or "").rstrip(".")
        if (parsed.scheme not in ("http", "https") or not host or parsed.username is not None
                or parsed.port == 0 or "%" in host or "\\" in host or _host_is(host, "localhost", "local")):
            raise ValueError
    except ValueError as exc:
        raise EngineError("Use a public HTTP or HTTPS site for the icon.") from exc
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass  # Hostnames are checked when the socket connects.
    else:
        _public_address(host)
    return parsed


def _icon_socket(address: tuple[str, int], timeout: float, source_address: Any = None) -> socket.socket:
    # Connect to the exact address checked here. The original host stays in the HTTP and TLS handshake.
    addresses = socket.getaddrinfo(*address, type=socket.SOCK_STREAM)
    for *_, target in addresses:
        _public_address(target[0])
    error = OSError("No address for this site")
    for family, kind, proto, _, target in addresses:
        sock = socket.socket(family, kind, proto)
        try:
            sock.settimeout(timeout)
            sock.connect(target)
            return sock
        except OSError as exc:
            sock.close()
            error = exc
    raise error


def _fetch(url: str, max_bytes: int = ICON_MAX_BYTES, timeout: float = 20.0) -> tuple[bytes, str, str]:
    for _ in range(6):
        parsed = _icon_url(url)
        connection = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        conn = connection(parsed.hostname, parsed.port, timeout=timeout)
        conn._create_connection = _icon_socket
        try:
            resource = urllib.parse.urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
            conn.request("GET", resource, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
            response = conn.getresponse()
            if response.status in (301, 302, 303, 307, 308) and (location := response.getheader("Location")):
                url = urllib.parse.urljoin(url, location)
                continue
            if response.status != 200:
                raise EngineError(f"Icon download failed with HTTP {response.status}.")
            data = response.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise EngineError(f"{parsed.hostname} sent a file over {max_bytes // 1024 // 1024} MB")
            return data, url, (response.getheader("Content-Type") or "").lower()
        except (OSError, ValueError, http.client.HTTPException) as exc:
            raise EngineError(f"Could not read the icon from {parsed.hostname}. Try another site.") from exc
        finally:
            conn.close()
    raise EngineError("Too many icon redirects. Try another site.")


def _is_svg(data: bytes) -> bool:
    if b"<svg" not in data[:4096].lower():
        return False
    try:
        return ET.fromstring(data).tag in ("svg", "{http://www.w3.org/2000/svg}svg")
    except (ET.ParseError, ValueError, LookupError):
        return False


def _hex_color(color: str | None) -> str:
    c = (color or "").strip().lstrip("#")
    if c and not re.fullmatch(r"[0-9a-fA-F]{3}|[0-9a-fA-F]{6}", c):
        raise EngineError(f"Use a hex colour such as ffffff, not {color!r}")
    return c.lower()


def _icon_sidecar(path: Path, lines: list[str]) -> Path:
    sidecar = path.with_name(path.name + ".attribution.txt")
    sidecar.write_text("\n".join(lines) + "\n")
    return sidecar


def simple_icon(name: str, out_dir: Path, color: str | None = None) -> dict[str, Any] | None:
    """Vector logo from Simple Icons (CC0) by name or slug, or None when it has no icon for it."""
    slug = simple_icons_slug(name)
    if not slug:
        return None
    hexc = _hex_color(color)
    templates = os.environ.get("VIBE_SIMPLE_ICONS_URLS")
    for template in (templates.split(" ") if templates else SIMPLE_ICONS_URLS):
        url = template.format(slug=slug, color=hexc).rstrip("/")
        try:
            data, final_url, _ = _fetch(url)
        except EngineError as exc:
            log(f"Simple Icons: {exc}")
            continue
        if not _is_svg(data):
            continue
        svg = data.decode("utf-8", "replace")
        if hexc and 'fill="' not in svg.split(">", 1)[0]:
            svg = svg.replace("<svg", f'<svg fill="#{hexc}"', 1)
        out_dir.mkdir(parents=True, exist_ok=True)
        path = unique_path(out_dir, f"{slug}.svg")
        path.write_text(svg)
        page = f"https://simpleicons.org/?q={urllib.parse.quote(slug)}"
        attribution = f"{name.strip()} icon from Simple Icons ({SIMPLE_ICONS_LICENSE}), {page}"
        sidecar = _icon_sidecar(path, [attribution, f"License: {SIMPLE_ICONS_LICENSE} ({SIMPLE_ICONS_LICENSE_URL})",
                                       TRADEMARK_NOTE, f"Source: {final_url}"])
        return {"path": str(path), "kind": "image", "format": "svg", "vector": True, "source": "simple-icons",
                "slug": slug, "title": name.strip(), "license": SIMPLE_ICONS_LICENSE,
                "licenseUrl": SIMPLE_ICONS_LICENSE_URL, "attribution": attribution, "sourceUrl": page,
                "fileUrl": final_url, "attributionPath": str(sidecar), "needsReview": False,
                "note": TRADEMARK_NOTE}
    return None


class _IconLinks(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[dict[str, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag != "link":
            return
        a = {k.lower(): (v or "") for k, v in attrs}
        rel = a.get("rel", "").lower().split()
        if a.get("href") and ("icon" in rel or "apple-touch-icon" in rel or "mask-icon" in rel):
            self.links.append(a)


def _icon_score(link: dict[str, str]) -> float:
    rel, href, typ = link.get("rel", "").lower(), link.get("href", "").lower(), link.get("type", "").lower()
    svg = "svg" in typ or href.split("?")[0].endswith(".svg")
    if svg:
        return 20000 if "mask-icon" not in rel else 15000  # a full colour vector beats a one-colour mask
    sizes = [int(n) for n in re.findall(r"(\d+)x\d+", link.get("sizes", ""))]
    if sizes:
        return max(sizes)
    return 180 if "apple-touch-icon" in rel else 32


def _raster_icon(data: bytes) -> tuple[str, tuple[int, int]] | None:
    with tempfile.TemporaryDirectory(prefix="vibe-icon-") as tmp:
        file = Path(tmp) / "candidate"
        file.write_bytes(data)
        kind, ext = sniff(file)
        if kind != "image" or not ext or ext == ".svg":
            return None
        try:
            info = probe(file)
            size = int(info.get("width") or 0), int(info.get("height") or 0)
            if min(size) <= 0:
                return None
            ffmpeg(["-v", "error", "-xerror", "-abort_on", "empty_output", "-protocol_whitelist", "file", "-i", str(file),
                    "-map", "0:v:0", "-frames:v", "1", "-f", "null", "-"])
            return ext, size
        except EngineError:
            return None


def site_icon(site: str, out_dir: Path, name: str | None = None) -> dict[str, Any]:
    """The site's own icon: an SVG when it has one, else its largest listed icon, else /favicon.ico."""
    url = site.strip()
    if not re.match(r"(?i)^[a-z][a-z0-9+.-]*:(?![0-9]+(?:/|$))", url):
        url = "https://" + url
    host = _icon_url(url).hostname
    candidates: list[str] = []
    try:
        page, final_url, ctype = _fetch(url, 2 * 1024 * 1024)
        if "html" in ctype or page.lstrip()[:1] == b"<":
            parser = _IconLinks()
            parser.feed(page.decode("utf-8", "replace"))
            for link in sorted(parser.links, key=_icon_score, reverse=True):
                try:
                    candidates.append(urllib.parse.urljoin(final_url, link["href"]))
                except ValueError:
                    continue
        base = final_url
    except EngineError as exc:
        log(f"Site icon: {exc}")
        base = url
    candidates.append(urllib.parse.urljoin(base, "/favicon.ico"))
    seen: set[str] = set()
    for icon_url in candidates:
        if icon_url in seen or icon_url.startswith("data:"):
            continue
        seen.add(icon_url)
        try:
            _icon_url(icon_url)
            data, final_icon, ctype = _fetch(icon_url)
        except EngineError as exc:
            log(f"Site icon: {exc}")
            continue
        vector = _is_svg(data)
        if vector:
            ext, size = ".svg", None
        else:
            raster = _raster_icon(data)
            if not raster:
                continue
            ext, size = raster
        out_dir.mkdir(parents=True, exist_ok=True)
        stem = simple_icons_slug(name or host) or "site-icon"
        path = unique_path(out_dir, f"{stem}-icon{ext}")
        path.write_bytes(data)
        low = bool(size and max(size) < LOW_RES_ICON_PX)
        attribution = f"{name or host} icon from {host}"
        sidecar = _icon_sidecar(path, [attribution, "License: belongs to the site owner, check before you publish",
                                       TRADEMARK_NOTE, f"Source: {final_icon}"])
        note = TRADEMARK_NOTE
        if low:
            note = (f"Only a {size[0]}x{size[1]} icon was found. It will look soft above that size; "
                    "look for a vector logo on the brand's press page. ") + note
        return {"path": str(path), "kind": "image", "format": ext.lstrip("."), "vector": vector,
                "source": "site-icon", "title": name or host, "license": None, "licenseUrl": None,
                "attribution": attribution, "sourceUrl": url, "fileUrl": final_icon, "attributionPath": str(sidecar),
                "needsReview": True, "width": size[0] if size else None, "height": size[1] if size else None,
                "lowResolution": low, "note": note}
    raise EngineError(f"No icon found on {host}. Download the logo from the brand's press page and add it as an asset.")


def brand_icon(name: str, out_dir: Path, site: str | None = None, color: str | None = None) -> dict[str, Any]:
    """Logo for a well known product: Simple Icons vector first, then the site's own icon."""
    if not name.strip() and not site:
        raise EngineError("Name the product or give its site")
    if name.strip():
        found = simple_icon(name, out_dir, color)
        if found:
            return found
    if site:
        return site_icon(site, out_dir, name.strip() or None)
    raise EngineError(f"Simple Icons has no icon for {name.strip()!r} (slug {simple_icons_slug(name)!r}). "
                      "Pass the product's site to use its own icon.")


# --------------------------------------------------------------------------- CLI

def main() -> None:
    _install_term_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("probe")
    p.add_argument("path")
    p.add_argument("--kind")
    i = sub.add_parser("import-url")
    i.add_argument("url")
    i.add_argument("--out-dir", required=True)
    i.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    i.add_argument("--name")
    i.add_argument("--media-only", action="store_true", help="refuse images (project sources)")
    c = sub.add_parser("capture-web")
    c.add_argument("url")
    c.add_argument("--out", required=True)
    c.add_argument("--width", type=int, default=1920)
    c.add_argument("--height", type=int, default=1080)
    c.add_argument("--scale", type=float, default=1.0)
    c.add_argument("--full-page", action="store_true")
    c.add_argument("--selector")
    c.add_argument("--wait-ms", type=int, default=0)
    c.add_argument("--timeout", type=float, default=45.0)
    s = sub.add_parser("commons-search")
    s.add_argument("query")
    s.add_argument("--limit", type=int, default=12)
    s.add_argument("--type", choices=["photo", "any"], default="photo")
    d = sub.add_parser("commons-download")
    d.add_argument("title")
    d.add_argument("--out-dir", required=True)
    d.add_argument("--max-width", type=int, default=3840)
    b = sub.add_parser("brand-icon")
    b.add_argument("name")
    b.add_argument("--out-dir", required=True)
    b.add_argument("--site")
    b.add_argument("--color")
    f = sub.add_parser("fetch-clip")
    f.add_argument("url")
    f.add_argument("--start", required=True)
    f.add_argument("--end", required=True)
    f.add_argument("--out-dir", required=True)
    f.add_argument("--max-height", type=int, default=1080)
    args = ap.parse_args()
    try:
        if args.cmd == "probe":
            emit(probe_asset(Path(args.path), args.kind))
        elif args.cmd == "import-url":
            allowed = {"video", "audio"} if args.media_only else None
            emit(download(args.url, Path(args.out_dir), max_bytes=args.max_bytes, name=args.name, allowed=allowed))
        elif args.cmd == "capture-web":
            emit(capture_web(args.url, Path(args.out), width=args.width, height=args.height, scale=args.scale,
                             full_page=args.full_page, selector=args.selector, wait_ms=args.wait_ms,
                             timeout_sec=args.timeout))
        elif args.cmd == "commons-search":
            emit(commons_search(args.query, args.limit, args.type))
        elif args.cmd == "commons-download":
            emit(commons_download(args.title, Path(args.out_dir), args.max_width or None))
        elif args.cmd == "brand-icon":
            emit(brand_icon(args.name, Path(args.out_dir), args.site, args.color))
        elif args.cmd == "fetch-clip":
            emit(fetch_clip(args.url, parse_time(args.start), parse_time(args.end), Path(args.out_dir),
                            max_height=args.max_height))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
