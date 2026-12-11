"""Free local dialogue mastering by microphone type, ending at an exact -16 LUFS.

Chain: -6 dB headroom -> denoise (DeepFilterNet3 `deep-filter` if installed, else FFmpeg
afftdn, or arnndn when an RNNoise model is supplied) -> mic EQ -> de-esser / dynamics ->
measured constant gain -> lookahead limiter at -2 dBFS -> 48 kHz mono AAC -> verify.

Loudness rule: loudnorm is used ONLY to measure. The output stage is a deterministic
`volume=<gain>dB` computed from the measurement, followed by a limiter. The encoded file is
measured again and the gain corrected (max 3 passes) until it sits within +/-0.5 LU of target.

Profiles: no_mic, wireless, dynamic, shotgun, off (off = no DSP, loudness and limiter only).
Optional: Auphonic (bring your own key) when AUPHONIC_API_KEY is set and --use-auphonic is given.

Usage:  python3 -m engine.audio_master INPUT --mic shotgun --out OUTPUT.(mp4|m4a) [--target -16]
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from engine import sounddet
from engine.common import (EngineError, audio_encoder_args, emit, extract_wav, ffmpeg, filters, log,
                           measure_loudness, probe, progress, run, which)

TARGET_LUFS = -16.0
TOLERANCE_LU = 0.5
LIMITER = "alimiter=limit=-2dB:attack=5:release=50:level=disabled:latency=true"

PROFILES: dict[str, dict[str, Any]] = {
    "no_mic": {"hpf": 80, "eq": [(300, -2.0), (3200, 1.5)], "deess": False, "nr": 14, "dynaudnorm": True,
               "comp": "acompressor=threshold=-22dB:ratio=2:attack=15:release=160:makeup=1"},
    "wireless": {"hpf": 80, "eq": [(200, -2.0), (3800, 1.5)], "deess": True, "nr": 10, "dynaudnorm": False,
                 "comp": "acompressor=threshold=-20dB:ratio=2.5:attack=10:release=120:makeup=1"},
    "dynamic": {"hpf": 65, "eq": [(140, -1.5), (4000, 1.5)], "deess": False, "nr": 8, "dynaudnorm": False,
                "comp": "acompressor=threshold=-20dB:ratio=2:attack=12:release=140:makeup=1",
                "bypass_floor_dbfs": -55.0},
    "shotgun": {"hpf": 70, "eq": [(280, -1.5), (3000, 1.5)], "deess": False, "nr": 11, "dynaudnorm": False,
                "comp": "acompressor=threshold=-21dB:ratio=2.5:attack=10:release=130:makeup=1"},
    "off": {"hpf": 0, "eq": [], "deess": False, "nr": 0, "dynaudnorm": False, "comp": ""},
}


def eq_chain(profile: str) -> str:
    p = PROFILES[profile]
    parts = []
    if p["hpf"]:
        parts.append(f"highpass=f={p['hpf']}:poles=2")
    parts += [f"equalizer=f={f}:t=q:w=1.0:g={g}" for f, g in p["eq"]]
    if p["deess"]:
        parts.append("deesser=i=0.35:m=0.5:f=0.5:s=o")
    if p["dynaudnorm"]:
        parts.append("dynaudnorm=f=250:g=15:p=0.9:m=8")
    if p["comp"]:
        parts.append(p["comp"])
    return ",".join(parts) or "anull"


def noise_floor(wav: Path, tmp: Path) -> float:
    small = extract_wav(wav, tmp / "floor.wav", 24000)
    return sounddet.detect_wav(small)[0]["roomToneMedianDbfs"]


def denoise(src: Path, dst: Path, profile: str, floor_db: float) -> str:
    """Write the denoised signal to dst and return the denoiser id used."""
    p = PROFILES[profile]
    if not p["nr"] or (p.get("bypass_floor_dbfs") is not None and floor_db < p["bypass_floor_dbfs"]):
        ffmpeg(["-i", str(src), "-c:a", "pcm_f32le", str(dst)])
        return "bypass"
    deep = which("deep-filter")
    if deep and os.environ.get("VIBE_NO_DEEPFILTER") != "1":
        out_dir = dst.parent / "df_out"
        out_dir.mkdir(exist_ok=True)
        pcm = dst.parent / "df_in.wav"
        ffmpeg(["-i", str(src), "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", str(pcm)])
        for extra in (["--atten-lim-db", str(p["nr"] + 8)], []):
            proc = run([deep, *extra, "-o", str(out_dir), str(pcm)], check=False)
            produced = out_dir / pcm.name
            if proc.returncode == 0 and produced.exists():
                ffmpeg(["-i", str(produced), "-c:a", "pcm_f32le", str(dst)])
                return "deepfilternet3"
        log("deep-filter failed; falling back to FFmpeg denoise")
    model = os.environ.get("VIBE_RNNOISE_MODEL")
    if model and Path(model).exists() and "arnndn" in filters():
        ffmpeg(["-i", str(src), "-af", f"arnndn=m='{model}':mix=0.85", "-c:a", "pcm_f32le", str(dst)])
        return "rnnoise_arnndn"
    nf = max(-80.0, min(-20.0, floor_db + 3.0))
    ffmpeg(["-i", str(src), "-af", f"afftdn=nr={p['nr']}:nf={nf:.1f}:tn=1", "-c:a", "pcm_f32le", str(dst)])
    return "ffmpeg_afftdn"


def _encode(src: Path, dst: Path, gain_db: float) -> None:
    ffmpeg(["-i", str(src), "-af", f"volume={gain_db:.3f}dB,{LIMITER},aresample=48000",
            "-ac", "1", "-ar", "48000", *audio_encoder_args("320k"), "-vn", str(dst)])


def loudness_stage(processed: Path, out_audio: Path, target: float) -> tuple[float, dict[str, float], int]:
    """Measure, apply exact constant gain + limiter, re-measure the encode, correct. Returns (gain, metrics, passes)."""
    first = measure_loudness(processed)
    if first["integratedLufs"] == float("-inf"):
        raise EngineError("input is silent; nothing to master")
    gain = target - first["integratedLufs"]
    final = first
    for passes in range(1, 4):
        _encode(processed, out_audio, gain)
        final = measure_loudness(out_audio)
        err = target - final["integratedLufs"]
        log(f"loudness pass {passes}: gain {gain:+.2f} dB -> {final['integratedLufs']:.2f} LUFS, "
            f"{final['truePeakDbtp']:.2f} dBTP")
        if abs(err) <= 0.2:
            return gain, final, passes
        gain += err
    return gain, final, 3


# --------------------------------------------------------------------------- Auphonic (BYO key)

def _multipart(fields: dict[str, str], file_field: str, file_path: Path) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    chunks = []
    for k, v in fields.items():
        chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode())
    chunks.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{file_field}\"; "
                  f"filename=\"{file_path.name}\"\r\nContent-Type: application/octet-stream\r\n\r\n".encode())
    chunks.append(file_path.read_bytes())
    chunks.append(f"\r\n--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def auphonic_master(src: Path, dst: Path, key: str, timeout_sec: int = 1800) -> Path:
    """Upload to Auphonic's simple API, wait for the production, download the first output."""
    fields = {"title": src.stem, "action": "start", "output_basename": src.stem + "_auphonic"}
    preset = os.environ.get("AUPHONIC_PRESET")
    if preset:
        fields["preset"] = preset
    else:
        fields.update({"loudnesstarget": "-16", "denoise": "true", "leveler": "true", "filtering": "true"})
    body, ctype = _multipart(fields, "input_file", src)
    headers = {"Authorization": f"Bearer {key}", "Content-Type": ctype}
    req = urllib.request.Request("https://auphonic.com/api/simple/productions.json", data=body, headers=headers)
    with urllib.request.urlopen(req, timeout=600) as resp:
        prod = json.loads(resp.read())["data"]
    uuid_ = prod["uuid"]
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        req = urllib.request.Request(f"https://auphonic.com/api/production/{uuid_}.json",
                                     headers={"Authorization": f"Bearer {key}"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read())["data"]
        if data.get("status_string") == "Done" or data.get("status") == 3:
            url = data["output_files"][0]["download_url"]
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
            with urllib.request.urlopen(req, timeout=600) as resp:
                dst.write_bytes(resp.read())
            return dst
        if data.get("status_string") == "Error" or data.get("status") == 2:
            raise EngineError(f"Auphonic production failed: {data.get('error_message')}")
        progress(40, f"Auphonic: {data.get('status_string', 'processing')}")
        time.sleep(10)
    raise EngineError("Auphonic production timed out")


# --------------------------------------------------------------------------- entry point

def master(src: Path, out: Path, mic: str = "shotgun", target: float = TARGET_LUFS, video: Path | None = None,
           use_auphonic: bool = False) -> dict[str, Any]:
    if mic not in PROFILES:
        raise EngineError(f"unknown mic profile {mic!r}; use one of {sorted(PROFILES)}")
    info = probe(src)
    if not info["hasAudio"]:
        raise EngineError("input has no audio")
    video_src = video or (src if info["hasVideo"] else None)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="vibe-master-") as tmpd:
        tmp = Path(tmpd)
        pre = tmp / "pre.wav"
        progress(8, "Headroom and mono 48 kHz")
        ffmpeg(["-i", str(src), "-vn", "-ac", "1", "-ar", "48000", "-af", "volume=-6dB", "-c:a", "pcm_f32le", str(pre)])
        key = os.environ.get("AUPHONIC_API_KEY")
        chain = ""
        if use_auphonic and key:
            progress(20, "Uploading to Auphonic")
            ext_src = tmp / "auphonic_in.wav"
            ffmpeg(["-i", str(src), "-vn", "-c:a", "pcm_s24le", str(ext_src)])
            processed_raw = auphonic_master(ext_src, tmp / "auphonic_out.wav", key)
            processed = tmp / "proc.wav"
            ffmpeg(["-i", str(processed_raw), "-ac", "1", "-ar", "48000", "-c:a", "pcm_f32le", str(processed)])
            denoiser, floor = "auphonic", noise_floor(pre, tmp)
        else:
            progress(15, "Measuring room tone")
            floor = noise_floor(pre, tmp)
            progress(30, "Denoising")
            den = tmp / "den.wav"
            denoiser = denoise(pre, den, mic, floor)
            progress(55, "Mic EQ and dynamics")
            chain = eq_chain(mic)
            processed = tmp / "proc.wav"
            ffmpeg(["-i", str(den), "-af", chain, "-c:a", "pcm_f32le", str(processed)])
        progress(70, "Exact gain to target loudness")
        audio_out = tmp / "master.m4a"
        gain, final, passes = loudness_stage(processed, audio_out, target)
        progress(90, "Writing deliverable")
        if video_src and out.suffix.lower() in (".mp4", ".mov", ".m4v"):
            ffmpeg(["-i", str(video_src), "-i", str(audio_out), "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy",
                    "-c:a", "copy", "-shortest", "-movflags", "+faststart", str(out)])
        else:
            ffmpeg(["-i", str(audio_out), "-c:a", "copy", "-vn", str(out)])
    verify = measure_loudness(out)
    oinfo = probe(out)
    passed = abs(verify["integratedLufs"] - target) <= TOLERANCE_LU and verify["truePeakDbtp"] <= -1.0
    result = {
        "integratedLufs": round(verify["integratedLufs"], 2),
        "truePeakDbtp": round(verify["truePeakDbtp"], 2),
        "sampleRate": oinfo.get("sampleRate", 0),
        "channels": oinfo.get("channels", 0),
        "profile": mic,
        "denoiser": denoiser,
        "targetLufs": target,
        "gainDb": round(gain, 3),
        "loudnessPasses": passes,
        "noiseFloorDbfs": round(floor, 2),
        "chain": chain,
        "passed": passed,
        "outputPath": str(out),
    }
    progress(100, "Master verified" if passed else "Master outside tolerance")
    return result


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("--mic", default="shotgun", choices=sorted(PROFILES))
    ap.add_argument("--out", required=True)
    ap.add_argument("--target", type=float, default=TARGET_LUFS)
    ap.add_argument("--video", help="video to mux under the master (defaults to the input's own video)")
    ap.add_argument("--use-auphonic", action="store_true")
    args = ap.parse_args()
    try:
        emit(master(Path(args.input), Path(args.out), args.mic, args.target,
                    Path(args.video) if args.video else None, args.use_auphonic))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
