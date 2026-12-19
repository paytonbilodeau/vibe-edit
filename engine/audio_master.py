"""Free local dialogue mastering by microphone type, ending at an exact target LUFS (default -16).

Chain: -6 dB headroom + pre-denoise high-pass filter + optional mouth de-click + automatic
50/60 Hz mains hum notch -> measured adaptive denoise (DeepFilterNet3 `deep-filter` if installed,
else RNNoise `arnndn` when model supplied, else FFmpeg `afftdn`) -> mic EQ & de-esser / dynamics
-> measured constant gain -> lookahead limiter at -2 dBFS -> 48 kHz mono AAC -> verify (loudness,
true peak, post-master noise floor, hiss floor & SNR).

Loudness rule: loudnorm is used ONLY to measure. The output stage is a deterministic
`volume=<gain>dB` computed from the measurement, followed by a limiter. The encoded file is
measured again and the gain corrected (max 3 passes) until it sits within +/-0.5 LU of target.

Profiles: no_mic, wireless, dynamic, shotgun, podcast, broadcast, off.
Optional: Auphonic (bring your own key) when AUPHONIC_API_KEY is set and --use-auphonic is given.

Usage:  python3 -m engine.audio_master INPUT --mic shotgun --out OUTPUT.(mp4|m4a) [--target -16]
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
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
    "no_mic": {
        "hpf": 80, "eq": [(300, -2.0), (3200, 1.5)], "deess": False, "declick": False, "nr": 14,
        "dynaudnorm": True, "comp": "acompressor=threshold=-22dB:ratio=2:attack=15:release=160:makeup=1",
    },
    "wireless": {
        "hpf": 80, "eq": [(200, -2.0), (3800, 1.5)], "deess": True, "declick": True, "nr": 10,
        "dynaudnorm": False, "comp": "acompressor=threshold=-20dB:ratio=2.5:attack=10:release=120:makeup=1",
    },
    "dynamic": {
        "hpf": 65, "eq": [(140, -1.5), (4000, 1.5)], "deess": False, "declick": False, "nr": 8,
        "dynaudnorm": False, "comp": "acompressor=threshold=-20dB:ratio=2:attack=12:release=140:makeup=1",
        "bypass_floor_dbfs": -55.0,
    },
    "shotgun": {
        "hpf": 70, "eq": [(280, -1.5), (3000, 1.5)], "deess": False, "declick": False, "nr": 11,
        "dynaudnorm": False, "comp": "acompressor=threshold=-21dB:ratio=2.5:attack=10:release=130:makeup=1",
    },
    "podcast": {
        "hpf": 65, "eq": [(120, 1.2), (260, -1.8), (3500, 1.6)], "deess": True, "declick": True, "nr": 9,
        "dynaudnorm": False, "comp": "acompressor=threshold=-21dB:ratio=2.2:attack=12:release=140:makeup=1.2",
        "bypass_floor_dbfs": -56.0,
    },
    "broadcast": {
        "hpf": 75, "eq": [(250, -2.0), (3600, 2.2), (8500, 1.2)], "deess": True, "declick": True, "nr": 11,
        "dynaudnorm": False, "comp": "acompressor=threshold=-19dB:ratio=2.8:attack=8:release=110:makeup=1.5",
    },
    "off": {
        "hpf": 0, "eq": [], "deess": False, "declick": False, "nr": 0, "dynaudnorm": False, "comp": "",
    },
}


def hpf_filter(profile: str) -> str:
    hpf = PROFILES[profile]["hpf"]
    return f"highpass=f={hpf}:poles=2" if hpf else ""


def detect_mains_hum(wav: Path, tmp: Path) -> int | None:
    """Detect strong 50 Hz or 60 Hz electrical hum in the recording; returns frequency or None."""
    try:
        small = tmp / "hum_probe.wav"
        ffmpeg(["-ss", "0", "-t", "6", "-i", str(wav), "-vn", "-ac", "1", "-ar", "8000",
                "-c:a", "pcm_s16le", str(small)])
        raw, sr = sounddet.read_wav_int16(small)
    except Exception:
        return None
    from array import array
    samples = array("h")
    samples.frombytes(raw)
    # Inspect up to 6 seconds using Goertzel power at 42, 50, 60, 70 Hz
    n = min(len(samples), sr * 6)
    if n < sr // 2:
        return None

    def goertzel_db(freq: float) -> float:
        w = 2.0 * math.pi * freq / sr
        coeff = 2.0 * math.cos(w)
        s1 = s2 = 0.0
        for x in samples[:n]:
            s0 = (x / 32768.0) + coeff * s1 - s2
            s2, s1 = s1, s0
        power = max(1e-18, (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (n * n))
        return 10.0 * math.log10(power)

    p42, p50, p60, p70 = goertzel_db(42.0), goertzel_db(50.0), goertzel_db(60.0), goertzel_db(70.0)
    ref = max(p42, p70)
    if p60 - ref >= 10.0 and p60 > -58.0 and p60 >= p50 + 2.0:
        return 60
    if p50 - ref >= 10.0 and p50 > -58.0 and p50 >= p60 + 2.0:
        return 50
    return None


def hum_notch_filter(hum_hz: int | None) -> str:
    if hum_hz not in (50, 60):
        return ""
    return (f"equalizer=f={hum_hz}:t=q:w=12:g=-14,"
            f"equalizer=f={hum_hz * 2}:t=q:w=14:g=-9")


def eq_chain(profile: str, include_hpf: bool = False, *, declick: bool = False, dereverb: bool = False,
             hum_hz: int | None = None) -> str:
    p = PROFILES[profile]
    parts = []
    if include_hpf and p["hpf"]:
        parts.append(f"highpass=f={p['hpf']}:poles=2")
    if hum_hz:
        parts.append(hum_notch_filter(hum_hz))
    if declick and "adeclick" in filters():
        parts.append("adeclick=w=40:o=75:t=2.5")
    if dereverb:
        # Gentle downward expansion + midrange room-resonance control without pumping speech
        parts.append("equalizer=f=420:t=q:w=1.4:g=-1.8,agate=threshold=-42dB:ratio=1.6:attack=8:release=140:range=-8dB")
    parts += [f"equalizer=f={f}:t=q:w=1.0:g={g}" for f, g in p["eq"]]
    if p["deess"]:
        parts.append("deesser=i=0.35:m=0.5:f=0.5:s=o")
    if p["dynaudnorm"]:
        parts.append("dynaudnorm=f=250:g=15:p=0.9:m=8")
    if p["comp"]:
        parts.append(p["comp"])
    return ",".join(parts) or "anull"


def noise_floor(wav: Path, tmp: Path, tag: str = "floor") -> float:
    small = extract_wav(wav, tmp / f"{tag}.wav", 24000)
    return sounddet.detect_wav(small)[0]["roomToneMedianDbfs"]


def measure_noise_floors(wav: Path, tmp: Path, tag: str = "floor") -> dict[str, float]:
    """Measure full-band room tone, >4 kHz hiss floor, and speech median in a single decode."""
    full_wav = tmp / f"{tag}_full.wav"
    hf_wav = tmp / f"{tag}_hf.wav"
    ffmpeg([
        "-i", str(wav),
        "-filter_complex",
        "[0:a:0]aformat=channel_layouts=mono,aresample=24000,asplit=2[a][b];"
        "[b]highpass=f=4000,highpass=f=4000[h]",
        "-map", "[a]", "-c:a", "pcm_s16le", str(full_wav),
        "-map", "[h]", "-c:a", "pcm_s16le", str(hf_wav),
    ])
    full_res, full_dbs = sounddet.detect_wav(full_wav)
    hf_res, _ = sounddet.detect_wav(hf_wav)
    speech_dbfs = sounddet.percentile(full_dbs, 90) if full_dbs else sounddet.FLOOR_DB
    return {
        "roomToneDbfs": round(float(full_res["roomToneMedianDbfs"]), 2),
        "hissDbfs": round(float(hf_res["roomToneMedianDbfs"]), 2),
        "speechDbfs": round(float(speech_dbfs), 2),
    }


def adaptive_nr(profile: str, pre_lufs: float, target: float) -> int:
    """Scale noise reduction gently when quiet recordings need heavy gain boost to hit target LUFS."""
    base_nr = int(PROFILES[profile]["nr"])
    if base_nr <= 0 or pre_lufs == float("-inf"):
        return base_nr
    expected_boost = max(0.0, target - (pre_lufs + 6.0))
    if expected_boost <= 10.0:
        return base_nr
    extra = int(min(4.0, round((expected_boost - 10.0) * 0.5)))
    return min(20, base_nr + extra)


def compute_measured_denoise(
    profile: str,
    floors: dict[str, float],
    pre_lufs: float,
    target: float,
    *,
    target_room_dbfs: float = -60.0,
    target_hiss_dbfs: float = -64.0,
    max_nr_db: int = 20,
) -> dict[str, Any]:
    """Predict post-leveling room tone and hiss floors and compute safe noise reduction."""
    p = PROFILES[profile]
    base_nr = int(p["nr"])
    room_db = float(floors["roomToneDbfs"])
    hiss_db = float(floors["hissDbfs"])
    speech_db = float(floors["speechDbfs"])
    if base_nr <= 0 or pre_lufs == float("-inf"):
        return {
            "nrDb": 0,
            "noiseFloorDbfs": max(-80.0, min(-20.0, room_db + 3.0)),
            "expectedGainDb": 0.0,
            "projectedRoomDbfs": room_db,
            "projectedHissDbfs": hiss_db,
            "requiredDb": 0.0,
            "bypass": True,
        }
    expected_gain = target - pre_lufs
    proj_room = round(room_db + expected_gain, 2)
    proj_hiss = round(hiss_db + expected_gain, 2)
    required_db = round(max(0.0, proj_room - target_room_dbfs, proj_hiss - target_hiss_dbfs), 2)
    clean_bypass = (
        p.get("bypass_floor_dbfs") is not None
        and room_db < float(p["bypass_floor_dbfs"])
        and required_db <= 0.0
    )
    if clean_bypass:
        nr_db = 0
    else:
        scaled = adaptive_nr(profile, pre_lufs, target)
        needed = int(min(max_nr_db, round(required_db))) if required_db > 0 else 0
        nr_db = min(max_nr_db, max(scaled, needed))
    raw_nf = room_db + 6.0
    if speech_db > room_db + 4.0:
        raw_nf = min(raw_nf, speech_db - 4.0)
    nf = round(max(-80.0, min(-20.0, raw_nf)), 1)
    return {
        "nrDb": nr_db,
        "noiseFloorDbfs": nf,
        "expectedGainDb": round(expected_gain, 2),
        "projectedRoomDbfs": proj_room,
        "projectedHissDbfs": proj_hiss,
        "requiredDb": required_db,
        "bypass": nr_db <= 0,
    }


def denoise(src: Path, dst: Path, profile: str, floor_db: float, nr_override: int | None = None,
            nf_override: float | None = None) -> str:
    """Write the denoised signal to dst and return the denoiser id used."""
    p = PROFILES[profile]
    nr = p["nr"] if nr_override is None else nr_override
    if not nr or (nr_override is None and p.get("bypass_floor_dbfs") is not None and floor_db < p["bypass_floor_dbfs"]):
        ffmpeg(["-i", str(src), "-c:a", "pcm_f32le", str(dst)])
        return "bypass"
    deep = which("deep-filter")
    if deep and os.environ.get("VIBE_NO_DEEPFILTER") != "1":
        out_dir = dst.parent / "df_out"
        out_dir.mkdir(exist_ok=True)
        pcm = dst.parent / "df_in.wav"
        ffmpeg(["-i", str(src), "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", str(pcm)])
        for extra in (["--atten-lim-db", str(nr + 8)], []):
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
    nf = nf_override if nf_override is not None else max(-80.0, min(-20.0, floor_db + 3.0))
    ffmpeg(["-i", str(src), "-af", f"afftdn=nr={nr}:nf={nf:.1f}:tn=1", "-c:a", "pcm_f32le", str(dst)])
    return "ffmpeg_afftdn"


def _encode(src: Path, dst: Path, gain_db: float) -> None:
    ffmpeg(["-i", str(src), "-af", f"volume={gain_db:.3f}dB,{LIMITER},aresample=48000",
            "-ac", "1", "-ar", "48000", *audio_encoder_args("320k"), "-vn", str(dst)])


def loudness_stage(processed: Path, out_audio: Path, target: float) -> tuple[float, dict[str, float], int]:
    """Measure, apply exact constant gain + limiter, re-measure the encode, correct."""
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

def mux_master(video: Path, audio: Path, out: Path) -> None:
    picture = probe(video)
    duration = picture.get("videoDuration") or picture["durationSec"]
    ffmpeg(["-i", str(video), "-t", str(duration), "-i", str(audio), "-map", "0:v:0", "-map", "1:a:0",
            "-c", "copy", "-movflags", "+faststart", str(out)])


def master(src: Path, out: Path, mic: str = "shotgun", target: float = TARGET_LUFS, video: Path | None = None,
           use_auphonic: bool = False, *, declick: bool | None = None, dereverb: bool = False) -> dict[str, Any]:
    if mic not in PROFILES:
        raise EngineError(f"unknown mic profile {mic!r}; use one of {sorted(PROFILES)}")
    info = probe(src)
    if not info["hasAudio"]:
        raise EngineError("input has no audio")
    video_src = video or (src if info["hasVideo"] else None)
    out.parent.mkdir(parents=True, exist_ok=True)
    hum_hz: int | None = None
    with tempfile.TemporaryDirectory(prefix="vibe-master-") as tmpd:
        tmp = Path(tmpd)
        pre = tmp / "pre.wav"
        hpf = hpf_filter(mic)
        key = os.environ.get("AUPHONIC_API_KEY")
        hpf_before_denoise = bool(hpf and not (use_auphonic and key))
        pre_af = f"volume=-6dB,{hpf}" if hpf_before_denoise else "volume=-6dB"
        progress(8, "Headroom, high-pass, and mono 48 kHz")
        ffmpeg(["-i", str(src), "-vn", "-ac", "1", "-ar", "48000", "-af", pre_af, "-c:a", "pcm_f32le", str(pre)])
        chain = ""
        effective_nr = int(PROFILES[mic]["nr"])
        if use_auphonic and key:
            progress(20, "Uploading to Auphonic")
            ext_src = tmp / "auphonic_in.wav"
            ffmpeg(["-i", str(src), "-vn", "-c:a", "pcm_s24le", str(ext_src)])
            processed_raw = auphonic_master(ext_src, tmp / "auphonic_out.wav", key)
            processed = tmp / "proc.wav"
            ffmpeg(["-i", str(processed_raw), "-ac", "1", "-ar", "48000", "-c:a", "pcm_f32le", str(processed)])
            pre_floors = measure_noise_floors(pre, tmp, "floor_pre")
            denoiser, floor, hiss_pre = "auphonic", pre_floors["roomToneDbfs"], pre_floors["hissDbfs"]
            denoise_plan = {"projectedRoomDbfs": floor, "projectedHissDbfs": hiss_pre}
        else:
            progress(15, "Measuring room tone, hiss, hum, and gain headroom")
            pre_floors = measure_noise_floors(pre, tmp, "floor_pre")
            floor, hiss_pre = pre_floors["roomToneDbfs"], pre_floors["hissDbfs"]
            hum_hz = detect_mains_hum(src, tmp) if mic != "off" else None
            pre_lufs = measure_loudness(pre)["integratedLufs"]
            denoise_plan = compute_measured_denoise(mic, pre_floors, pre_lufs, target)
            effective_nr = int(denoise_plan["nrDb"])
            progress(30, "Denoising")
            den = tmp / "den.wav"
            denoiser = denoise(
                pre, den, mic, floor,
                nr_override=effective_nr,
                nf_override=float(denoise_plan["noiseFloorDbfs"]),
            )
            progress(55, "Mic EQ and dynamics")
            use_declick = PROFILES[mic]["declick"] if declick is None else declick
            eq_str = eq_chain(mic, include_hpf=False, declick=use_declick, dereverb=dereverb, hum_hz=hum_hz)
            chain = f"{hpf} -> [{denoiser}] -> {eq_str}" if hpf_before_denoise else eq_str
            processed = tmp / "proc.wav"
            ffmpeg(["-i", str(den), "-af", eq_str, "-c:a", "pcm_f32le", str(processed)])
        progress(70, "Exact gain to target loudness")
        audio_out = tmp / "master.m4a"
        gain, final, passes = loudness_stage(processed, audio_out, target)
        post_floors = measure_noise_floors(audio_out, tmp, "floor_post")
        post_floor = post_floors["roomToneDbfs"]
        post_hiss = post_floors["hissDbfs"]
        progress(90, "Writing deliverable")
        encoded_duration = probe(audio_out)["audioDuration"]
        if video_src and out.suffix.lower() in (".mp4", ".mov", ".m4v"):
            mux_master(video_src, audio_out, out)
        elif out.suffix.lower() == ".m4a":
            shutil.move(audio_out, out)
        else:
            ffmpeg(["-i", str(audio_out), "-c:a", "copy", "-vn", str(out)])
    oinfo = probe(out)
    # A shorter picture may have trimmed the AAC. Only reuse the measurement for the full stream.
    verify = final if oinfo["audioDuration"] == encoded_duration else measure_loudness(out)
    passed = abs(verify["integratedLufs"] - target) <= TOLERANCE_LU and verify["truePeakDbtp"] <= -1.0
    snr_db = round(verify["integratedLufs"] - post_floor, 2)
    result = {
        "integratedLufs": round(verify["integratedLufs"], 2),
        "truePeakDbtp": round(verify["truePeakDbtp"], 2),
        "sampleRate": oinfo.get("sampleRate", 0),
        "channels": oinfo.get("channels", 0),
        "profile": mic,
        "denoiser": denoiser,
        "humNotchHz": hum_hz,
        "targetLufs": target,
        "gainDb": round(gain, 3),
        "loudnessPasses": passes,
        "noiseFloorDbfs": round(floor, 2),
        "hissFloorDbfs": round(hiss_pre, 2),
        "projectedNoiseFloorDbfs": round(float(denoise_plan["projectedRoomDbfs"]), 2),
        "projectedHissFloorDbfs": round(float(denoise_plan["projectedHissDbfs"]), 2),
        "postNoiseFloorDbfs": round(post_floor, 2),
        "postHissFloorDbfs": round(post_hiss, 2),
        "snrDb": snr_db,
        "hpfBeforeDenoise": hpf_before_denoise,
        "effectiveNrDb": effective_nr,
        "chain": chain,
        "passed": passed,
        "outputPath": str(out),
    }
    progress(100, "Master verified" if passed else "Master outside tolerance")
    return result


def main() -> None:
    from engine.common import install_cancel_handler
    install_cancel_handler()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("--mic", default="shotgun", choices=sorted(PROFILES))
    ap.add_argument("--out", required=True)
    ap.add_argument("--target", type=float, default=TARGET_LUFS)
    ap.add_argument("--video", help="video to mux under the master (defaults to the input's own video)")
    ap.add_argument("--mux-only", action="store_true", help="join an already mastered AAC track to --video")
    ap.add_argument("--use-auphonic", action="store_true")
    ap.add_argument("--declick", action="store_true")
    ap.add_argument("--dereverb", action="store_true")
    args = ap.parse_args()
    try:
        if args.mux_only:
            if not args.video:
                raise EngineError("--mux-only needs --video")
            mux_master(Path(args.video), Path(args.input), Path(args.out))
            emit({"outputPath": args.out})
            return
        emit(master(Path(args.input), Path(args.out), args.mic, args.target,
                    Path(args.video) if args.video else None, args.use_auphonic,
                    declick=True if args.declick else None, dereverb=args.dereverb))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
    except Exception as exc:
        cause = " ".join(str(exc).split()) or type(exc).__name__
        raise SystemExit(f"ERROR Could not master the sound. Check the inputs and try again. {cause}") from None


if __name__ == "__main__":
    main()
