"""Local narration: text to a 48 kHz WAV with the speech engine already on this computer.

Engines, in the order "auto" tries them:
  say      macOS built-in voices
  piper    Piper neural voices (.onnx models) when installed
  espeak   eSpeak NG on Linux and other systems
  sapi     Windows SAPI voices through PowerShell
ElevenLabs is used only when you pass --engine elevenlabs and ELEVENLABS_API_KEY is set in the
environment. The key is read from the environment for that call and never written anywhere.

Rate is words per minute (80 to 400); each engine maps it to its own scale.

Usage:
  python3 -m engine.narration voices [--include-cloud] [--voices-dir DIR]
  python3 -m engine.narration generate (--text TEXT | --text-file FILE) --out OUT.wav
                                       [--voice NAME] [--rate WPM] [--engine auto|say|piper|espeak|sapi|elevenlabs]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from engine.common import EngineError, emit, ffmpeg, log, probe, progress, run

MAX_CHARS = 60_000
ELEVEN_API = "https://api.elevenlabs.io/v1"
LOCAL_ENGINES = ("say", "piper", "espeak", "sapi")


def _bin(name: str) -> str | None:
    env = os.environ.get(f"VIBE_{name.upper().replace('-', '_')}")
    if env:
        return env if (Path(env).exists() or shutil.which(env)) else None
    return shutil.which(name)


def espeak_bin() -> str | None:
    return _bin("espeak-ng") or _bin("espeak")


def powershell_bin() -> str | None:
    # An explicit VIBE_POWERSHELL is final: a missing path means no SAPI, never a fallback to pwsh on PATH.
    env = os.environ.get("VIBE_POWERSHELL")
    if env:
        return env if (Path(env).exists() or shutil.which(env)) else None
    if sys.platform != "win32":
        return None
    return shutil.which("powershell") or shutil.which("pwsh")


def piper_dirs(extra: str | None = None) -> list[Path]:
    dirs = [extra, os.environ.get("VIBE_PIPER_VOICES"), os.environ.get("PIPER_VOICES")]
    home = Path.home()
    dirs += [str(home / ".local" / "share" / "piper" / "voices"), str(home / ".local" / "share" / "piper"),
             str(home / "piper-voices")]
    return [Path(d) for d in dirs if d and Path(d).is_dir()]


def available_engines(voices_dir: str | None = None) -> list[str]:
    found = []
    if _bin("say"):
        found.append("say")
    if _bin("piper") and any(piper_models(voices_dir)):
        found.append("piper")
    if espeak_bin():
        found.append("espeak")
    if powershell_bin():
        found.append("sapi")
    return found


# --------------------------------------------------------------------------- voice lists

_SAY_LINE = re.compile(r"^(?P<name>.+?)\s+(?P<locale>[a-z]{2,3}[_-][A-Za-z0-9]{2,4}(?:@\w+)?)\s+#\s?(?P<sample>.*)$")


def parse_say_voices(text: str) -> list[dict[str, Any]]:
    out = []
    for line in text.splitlines():
        m = _SAY_LINE.match(line.rstrip())
        if m:
            out.append({"id": m.group("name").strip(), "name": m.group("name").strip(),
                        "language": m.group("locale").replace("_", "-"), "engine": "say",
                        "sample": m.group("sample").strip() or None})
    return out


def parse_espeak_voices(text: str) -> list[dict[str, Any]]:
    out = []
    for line in text.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 5 or not parts[0].isdigit():
            continue
        lang, gender, name = parts[1], parts[2], parts[3]
        out.append({"id": lang, "name": name.replace("_", " "), "language": lang, "engine": "espeak",
                    "gender": {"M": "male", "F": "female"}.get(gender.split("/")[-1].upper())})
    return out


def parse_sapi_voices(text: str) -> list[dict[str, Any]]:
    out = []
    for line in text.splitlines():
        parts = [p.strip() for p in line.split("|")]
        if len(parts) >= 2 and parts[0]:
            out.append({"id": parts[0], "name": parts[0], "language": parts[1] or None, "engine": "sapi",
                        "gender": parts[2].lower() if len(parts) > 2 and parts[2] else None})
    return out


def piper_models(voices_dir: str | None = None) -> list[Path]:
    models: list[Path] = []
    for d in piper_dirs(voices_dir):
        models += sorted(p for p in d.rglob("*.onnx") if p.with_suffix(".onnx.json").exists())
    return models


def _piper_voices(voices_dir: str | None) -> list[dict[str, Any]]:
    out = []
    for model in piper_models(voices_dir):
        lang = None
        try:
            cfg = json.loads(model.with_suffix(".onnx.json").read_text())
            lang = (cfg.get("language") or {}).get("code") or cfg.get("espeak", {}).get("voice")
        except (OSError, ValueError):
            pass
        out.append({"id": model.stem, "name": model.stem, "language": lang, "engine": "piper"})
    return out


_SAPI_LIST = ("Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
              "$s.GetInstalledVoices() | ForEach-Object { $v = $_.VoiceInfo; "
              "Write-Output ($v.Name + '|' + $v.Culture.Name + '|' + $v.Gender) }")


def eleven_key() -> str | None:
    key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
    return key or None


def _eleven_request(path: str, body: dict[str, Any] | None = None, accept: str = "application/json") -> bytes:
    key = eleven_key()
    if not key:
        raise EngineError("Set ELEVENLABS_API_KEY in the environment to use ElevenLabs. It is off by default.")
    base = os.environ.get("VIBE_ELEVENLABS_API", ELEVEN_API)
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method="POST" if data else "GET",
                                 headers={"xi-api-key": key, "Accept": accept, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read()[:300].decode("utf-8", "replace")
        raise EngineError(f"ElevenLabs returned HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise EngineError(f"Could not reach ElevenLabs: {exc.reason}") from exc


def list_voices(include_cloud: bool = False, voices_dir: str | None = None) -> dict[str, Any]:
    voices: list[dict[str, Any]] = []
    errors: list[str] = []
    say = _bin("say")
    if say:
        proc = run([say, "-v", "?"], check=False, timeout=20)
        voices += parse_say_voices(proc.stdout or "")
    voices += _piper_voices(voices_dir) if _bin("piper") else []
    esp = espeak_bin()
    if esp:
        proc = run([esp, "--voices"], check=False, timeout=20)
        voices += parse_espeak_voices(proc.stdout or "")
    ps = powershell_bin()
    if ps:
        proc = run([ps, "-NoProfile", "-NonInteractive", "-Command", _SAPI_LIST], check=False, timeout=30)
        voices += parse_sapi_voices(proc.stdout or "")
    cloud = {"elevenlabs": {"configured": bool(eleven_key()), "listed": False}}
    if include_cloud and eleven_key():
        try:
            data = json.loads(_eleven_request("/voices"))
            for v in data.get("voices", []):
                labels = v.get("labels") or {}
                voices.append({"id": v.get("voice_id"), "name": v.get("name"), "engine": "elevenlabs",
                               "language": labels.get("language"), "cloud": True})
            cloud["elevenlabs"]["listed"] = True
        except EngineError as exc:
            errors.append(str(exc))
    engines = available_engines(voices_dir)
    return {"engines": engines, "defaultEngine": engines[0] if engines else None, "voices": voices,
            "cloud": cloud, "errors": errors,
            "hint": None if engines else "No local speech engine found. macOS has `say`; on Linux install espeak-ng or piper."}


# --------------------------------------------------------------------------- generation

def clean_script(text: str, markdown: bool = False) -> str:
    t = text.replace("\r\n", "\n").replace("\r", "\n")
    if markdown:
        t = re.sub(r"(?m)^[ \t]{0,3}#{1,6}[ \t]*", "", t)
        t = re.sub(r"(?m)^[ \t]*[-*+][ \t]+", "", t)
        t = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", t)
        t = re.sub(r"[*_`~]{1,3}", "", t)
    t = re.sub(r"(?m)^[ \t]*(\[[^\]\n]*\]|\([^)\n]*\))[ \t]*$", "", t)  # stage directions on their own line
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


def _rate(engine: str, wpm: float | None) -> str | None:
    if wpm is None:
        return None
    if not 80 <= wpm <= 400:
        raise EngineError("Rate is words per minute, from 80 to 400")
    if engine in ("say", "espeak"):
        return str(int(round(wpm)))
    if engine == "piper":
        return f"{max(0.4, min(2.5, 170.0 / wpm)):.3f}"  # length_scale: lower is faster
    if engine == "sapi":
        return str(int(max(-10, min(10, round((wpm - 180) / 15)))))
    if engine == "elevenlabs":
        return f"{max(0.7, min(1.2, wpm / 170.0)):.2f}"
    return None


def _pick_piper_model(voice: str | None, voices_dir: str | None) -> Path:
    models = piper_models(voices_dir)
    if not models:
        raise EngineError("No Piper voice models found. Put .onnx and .onnx.json files in ~/.local/share/piper/voices.")
    if voice:
        for m in models:
            if voice in (m.stem, m.name, str(m)):
                return m
        if Path(voice).is_file():
            return Path(voice)
        raise EngineError(f"Piper voice {voice} not found")
    return models[0]


def generate(text: str, out: Path, *, voice: str | None = None, rate: float | None = None,
             engine: str = "auto", voices_dir: str | None = None) -> dict[str, Any]:
    if not text.strip():
        raise EngineError("Give the narration some text")
    if len(text) > MAX_CHARS:
        raise EngineError(f"Narration text is limited to {MAX_CHARS} characters per call. Split the script.")
    if engine == "auto":
        engines = available_engines(voices_dir)
        if not engines:
            raise EngineError("No local speech engine found. macOS has `say`; on Linux install espeak-ng or piper; "
                              "Windows uses SAPI voices.")
        engine = engines[0]
    if engine not in (*LOCAL_ENGINES, "elevenlabs"):
        raise EngineError(f"Unknown narration engine {engine}")
    out.parent.mkdir(parents=True, exist_ok=True)
    progress(5, f"Speaking with {engine}")
    with tempfile.TemporaryDirectory(prefix="vibe-narration-") as tmpd:
        tmp = Path(tmpd)
        script = tmp / "script.txt"
        script.write_text(text, encoding="utf-8")
        mapped = _rate(engine, rate)
        if engine == "say":
            exe = _bin("say")
            if not exe:
                raise EngineError("macOS `say` is not available on this computer")
            raw = tmp / "raw.aiff"
            cmd = [exe, "-f", str(script), "-o", str(raw)]
            if voice:
                cmd += ["-v", voice]
            if mapped:
                cmd += ["-r", mapped]
            proc = run(cmd, check=False, timeout=900)
            if proc.returncode != 0:
                msg = (proc.stderr or proc.stdout or "").strip()
                raise EngineError(f"say failed: {msg[:300] or 'unknown error'}")
        elif engine == "espeak":
            exe = espeak_bin()
            if not exe:
                raise EngineError("eSpeak NG is not installed (apt install espeak-ng)")
            raw = tmp / "raw.wav"
            cmd = [exe, "-f", str(script), "-w", str(raw)]
            if voice:
                cmd += ["-v", voice]
            if mapped:
                cmd += ["-s", mapped]
            run(cmd, timeout=900)
        elif engine == "piper":
            exe = _bin("piper")
            if not exe:
                raise EngineError("Piper is not installed (pip install piper-tts)")
            model = _pick_piper_model(voice, voices_dir)
            voice = model.stem
            raw = tmp / "raw.wav"
            cmd = [exe, "--model", str(model), "--output_file", str(raw)]
            if mapped:
                cmd += ["--length_scale", mapped]
            proc = subprocess.run(cmd, input=text, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  timeout=900)
            if proc.returncode != 0:
                raise EngineError(f"piper failed: {(proc.stderr or '')[-300:]}")
        elif engine == "sapi":
            exe = powershell_bin()
            if not exe:
                raise EngineError("Windows SAPI voices need PowerShell")
            raw = tmp / "raw.wav"
            ps = tmp / "speak.ps1"
            ps.write_text(
                "param([string]$TextFile, [string]$OutFile, [string]$Voice, [string]$Rate)\n"
                "Add-Type -AssemblyName System.Speech\n"
                "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer\n"
                "if ($Voice) { $s.SelectVoice($Voice) }\n"
                "if ($Rate) { $s.Rate = [int]$Rate }\n"
                "$s.SetOutputToWaveFile($OutFile)\n"
                "$s.Speak([System.IO.File]::ReadAllText($TextFile))\n"
                "$s.Dispose()\n", encoding="utf-8")
            run([exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(ps),
                 "-TextFile", str(script), "-OutFile", str(raw), "-Voice", voice or "", "-Rate", mapped or ""],
                timeout=900)
        else:
            if not voice:
                raise EngineError("Pick an ElevenLabs voice id (vibe_narration_voices with includeCloud)")
            body: dict[str, Any] = {"text": text, "model_id": os.environ.get("VIBE_ELEVENLABS_MODEL", "eleven_multilingual_v2")}
            if mapped:
                body["voice_settings"] = {"speed": float(mapped)}
            raw = tmp / "raw.mp3"
            raw.write_bytes(_eleven_request(f"/text-to-speech/{voice}?output_format=mp3_44100_128", body, "audio/mpeg"))
        if not raw.exists() or raw.stat().st_size < 64:
            raise EngineError(f"{engine} produced no audio")
        progress(80, "Writing 48 kHz WAV")
        ffmpeg(["-i", str(raw), "-vn", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s24le", str(out)])
    info = probe(out)
    progress(100, "Narration ready")
    return {"outputPath": str(out), "engine": engine, "voice": voice, "rateWpm": rate, "durationSec": round(info["durationSec"], 3),
            "sampleRate": info.get("sampleRate"), "channels": info.get("channels"), "chars": len(text),
            "cloud": engine == "elevenlabs"}


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    v = sub.add_parser("voices")
    v.add_argument("--include-cloud", action="store_true")
    v.add_argument("--voices-dir")
    g = sub.add_parser("generate")
    g.add_argument("--text")
    g.add_argument("--text-file")
    g.add_argument("--out", required=True)
    g.add_argument("--voice")
    g.add_argument("--rate", type=float)
    g.add_argument("--engine", default="auto", choices=["auto", *LOCAL_ENGINES, "elevenlabs"])
    g.add_argument("--voices-dir")
    args = ap.parse_args()
    try:
        if args.cmd == "voices":
            emit(list_voices(args.include_cloud, args.voices_dir))
            return
        if bool(args.text) == bool(args.text_file):
            raise EngineError("Pass --text or --text-file")
        if args.text_file:
            src = Path(args.text_file)
            if not src.is_file():
                raise EngineError(f"Script not found: {src}")
            text = clean_script(src.read_text(encoding="utf-8", errors="replace"),
                                markdown=src.suffix.lower() in (".md", ".markdown"))
        else:
            text = clean_script(args.text)
        emit(generate(text, Path(args.out), voice=args.voice, rate=args.rate, engine=args.engine,
                      voices_dir=args.voices_dir))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
