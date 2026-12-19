"""Prepare one working source without changing the original recording."""
import argparse
import sys
import tempfile
import wave
from array import array
from pathlib import Path
from statistics import median

from engine.audio_tools import sync_audio, _ncc_locate
from engine.common import EngineError, emit, extract_wav, ffmpeg, install_cancel_handler, log, probe

RATE = 4000
NO_MATCH = "No confident microphone match. Choose audio from the same take with shared sound near both ends."


def fit(points, duration, fps):
    """Estimate the clock slope from independent matches, ignoring isolated outliers."""
    slopes = [(b-a)/(y-x) for x, a, _ in points for y, b, _ in points if y-x >= duration*.25]
    if not slopes:
        raise EngineError(NO_MATCH)
    slope = median(slopes)
    intercept = median(a-t*slope for t, a, _ in points)
    good = [p for p in points if abs(p[1]-intercept-slope*p[0]) <= .005]
    if len(good) < 2 or good[-1][0]-good[0][0] < duration*.25:
        raise EngineError(NO_MATCH)
    drift = abs(slope)*duration
    if drift > .5/fps:
        raise EngineError(f"Microphone drift is {drift*1000:.1f} ms over this recording, more than half a frame. "
                          "Convert the audio to the recording's clock first.")
    return median(p[1] for p in good), median(p[2] for p in good), drift


def measure(camera, mic, duration, fps, folder):
    coarse = sync_audio(camera, mic)
    # The envelope has 20 ms steps. Refine around its offset with short waveform matches.
    # A half-bucket delay on steady noise can defeat the envelope, so also try nearby starts.
    center = round(coarse.get("offsetSec", 0)*RATE)
    reach = round(RATE*(.15 if coarse.get("matchedWindows", 0) >= 2 else .65))
    ref = extract_wav(camera, folder/"ref.wav", RATE)
    other = extract_wav(mic, folder/"other.wav", RATE)
    points = []
    with wave.open(str(ref)) as a, wave.open(str(other)) as b:
        length = min(a.getnframes()-center, b.getnframes())
        width = round(.12*RATE)
        for i in range(9):
            pos = round((length-width)*(i+.5)/9)
            lo = max(0, pos+center-reach)
            if pos < 0 or pos+width > b.getnframes() or lo+width > a.getnframes():
                continue
            a.setpos(lo)
            b.setpos(pos)
            target = array("h", a.readframes(width+2*reach))
            sample = array("h", b.readframes(width))
            hit = _ncc_locate(sample, target)
            if hit:
                index, confidence = hit
                points.append((pos/RATE, (lo+index-pos)/RATE, confidence))
    return fit(points, duration, fps)


def prepare(src, folder, track, mic):
    info = probe(src)
    streams = [s for s in info["raw"]["streams"] if s["codec_type"] == "audio"]
    if not info["hasVideo"]:
        raise EngineError("Choose a recording with a picture track.")
    if not 0 <= track < len(streams):
        raise EngineError(f"Audio track {track} does not exist. Choose a recording with that track (numbered from 0).")
    output = folder/"source.mp4"
    args = ["-i", str(src)]
    result = {"sourceVideoPath": str(output), "audioTrack": track}
    if mic:
        if not mic.is_file() or not probe(mic)["hasAudio"]:
            raise EngineError("Choose a local microphone file with an audio stream.")
        duration, fps = info["videoDuration"], info["fps"]
        if not duration or not fps:
            raise EngineError("Cannot check drift. Choose a recording with a known length and frame rate.")
        camera = folder/"camera.wav"
        ffmpeg([*args, "-map", f"0:a:{track}", "-af", "aresample=48000:async=1:min_hard_comp=0.01:first_pts=0",
                "-c:a", "pcm_s16le", str(camera)])
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            offset, confidence, drift = measure(camera, mic, duration, fps, Path(tmp))
        samples = round(offset*48000)
        shift = f"adelay={samples}S:all=1" if samples >= 0 else f"atrim=start_sample={-samples}"
        args += ["-i", str(mic), "-map", "0:v:0", "-map", "1:a:0", "-af",
                 f"aresample=48000:async=1:first_pts=0,{shift},asetpts=N/SR/TB,apad,atrim=duration={duration}"]
        result["audioSync"] = dict(cameraPath=str(camera), offsetSec=offset, confidence=confidence,
                                   driftMs=round(1000*drift, 3))
    else:
        args += ["-map", "0:v:0", "-map", f"0:a:{track}"]
    ffmpeg([*args, "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-ar", "48000", str(output)])
    return result


if __name__ == "__main__":
    install_cancel_handler()
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--track", type=int, default=0)
    parser.add_argument("--mic", type=Path)
    args = parser.parse_args()
    try:
        emit(prepare(args.source, args.folder, args.track, args.mic))
    except EngineError as exc:
        log(f"ERROR {exc}")
        sys.exit(1)
