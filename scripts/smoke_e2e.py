#!/usr/bin/env python3
"""Real FFmpeg + live server end-to-end smoke test for Vibe Edit.

1. Synthesizes an 8-second 1280x720 30fps talking-head test clip with FFmpeg
   (spoken-band harmonic bursts separated by dead air and room tone).
2. Runs engine.cut_engine, engine.audio_master, engine.color_grade, and
   engine.qa_checks directly and asserts numeric quality targets.
3. Boots @vibe-edit/server on an ephemeral localhost port, exercises key HTTP
   routes (health, setup, library, project creation, first-cut job, circled
   feedback note with PNG, lock-cut mastering job), and tears down cleanly.
"""

from __future__ import annotations

import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent

# Valid 1x1 mint PNG data URL for annotation upload verification
TINY_PNG_DATA_URL = (
    "data:image/png;base64,"
    + base64.b64encode(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc`\xf8\xcf\xc0"
        b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
    ).decode("ascii")
)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def http_json(url: str, method: str = "GET", payload: Any = None) -> Any:
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def wait_for_job(base_url: str, job_id: str, timeout_sec: float = 90.0) -> dict[str, Any]:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        res = http_json(f"{base_url}/api/jobs/{job_id}")
        job = res.get("job", res)
        if job.get("status") == "succeeded":
            return job
        if job.get("status") == "failed":
            raise RuntimeError(f"Job {job_id} failed: {job.get('error')} | logs={job.get('logs')}")
        time.sleep(0.35)
    raise TimeoutError(f"Timed out waiting for job {job_id}")


def generate_synthetic_clip(out_path: Path) -> None:
    """Create an 8s 1280x720 30fps MP4 with two speech-like tone phrases and dead air."""
    # Phrase 1: 0.8s-2.6s, Silence: 2.6s-4.4s (1.8s dead air), Phrase 2: 4.4s-6.8s, Tail silence: 6.8s-8.0s
    aeval = (
        "0.002*sin(2*PI*60*t)"
        "+(between(t,0.8,2.6)+between(t,4.4,6.8))"
        "*(0.16*sin(2*PI*220*t)+0.10*sin(2*PI*440*t)+0.06*sin(2*PI*880*t))"
    )
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1280x720:rate=30:duration=8",
        "-f",
        "lavfi",
        "-i",
        f"aevalsrc='{aeval}':s=48000:d=8",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        str(out_path),
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run_engine_checks(src_mp4: Path, workdir: Path) -> None:
    print("1/2 Running direct Python media engine checks (cut -> audio -> color -> QA)...")
    env = {**os.environ, "VIBE_EDIT_TRANSCRIBER": "acoustic", "PYTHONPATH": str(ROOT)}

    cut_dir = workdir / "cut_out"
    cut_proc = subprocess.run(
        [sys.executable, "-m", "engine.cut_engine", "cut", str(src_mp4), "--level", "tight", "--out", str(cut_dir)],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    cut_res = json.loads(cut_proc.stdout)
    cut_video = Path(cut_res["outputPath"])
    assert cut_video.exists(), f"Missing cut video: {cut_video}"
    cut_dur = float(cut_res.get("outputDurationSec", cut_res.get("durationSec", 99.0)))
    assert cut_dur < 7.2, f"Expected dead air trimmed, got {cut_dur}s"
    print(f"   cut_engine OK: 8.0s -> {cut_dur:.2f}s (joins={cut_res['joinMetrics']['joins']})")

    mastered_mp4 = workdir / "mastered.mp4"
    audio_proc = subprocess.run(
        [sys.executable, "-m", "engine.audio_master", str(cut_video), "--mic", "dynamic", "--out", str(mastered_mp4)],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    audio_res = json.loads(audio_proc.stdout)
    lufs = float(audio_res["integratedLufs"])
    peak = float(audio_res["truePeakDbtp"])
    assert abs(lufs - (-16.0)) <= 1.0, f"Loudness out of bounds: {lufs} LUFS"
    assert peak <= -1.0, f"True peak too hot: {peak} dBTP"
    print(f"   audio_master OK: {lufs:.2f} LUFS, {peak:.2f} dBTP (denoiser={audio_res['denoiser']})")

    graded_mp4 = workdir / "graded.mp4"
    color_proc = subprocess.run(
        [sys.executable, "-m", "engine.color_grade", str(mastered_mp4), "--level", "normal", "--out", str(graded_mp4)],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    color_res = json.loads(color_proc.stdout)
    assert graded_mp4.exists(), "Missing graded output"
    print(f"   color_grade OK: level={color_res['level']}, lumaDelta={color_res['meanLumaDelta']}")

    qa_proc = subprocess.run(
        [sys.executable, "-m", "engine.qa_checks", str(graded_mp4), "--mic", "dynamic"],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    qa_res = json.loads(qa_proc.stdout)
    assert qa_res["passed"] is True, f"QA failed unexpectedly: {qa_res}"
    print(f"   qa_checks OK: passed={qa_res['passed']}, drift={qa_res['lipSyncMaxDriftFrames']}fr")


def run_server_checks(src_mp4: Path, workspace_dir: Path) -> None:
    cli_js = ROOT / "packages" / "server" / "dist" / "cli.js"
    assert cli_js.exists(), f"Build @vibe-edit/server first ({cli_js} missing)"

    port = free_port()
    base_url = f"http://127.0.0.1:{port}"
    print(f"2/2 Running live @vibe-edit/server E2E checks on {base_url}...")

    env = {
        **os.environ,
        "VIBE_EDIT_TRANSCRIBER": "acoustic",
        "VIBE_EDIT_HOME": str(workspace_dir),
    }
    proc = subprocess.Popen(
        ["node", str(cli_js), "serve", "--port", str(port), "--no-open"],
        cwd=ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        # Wait for health
        deadline = time.time() + 15.0
        healthy = False
        while time.time() < deadline:
            try:
                h = http_json(f"{base_url}/api/health")
                if h.get("ok"):
                    healthy = True
                    break
            except Exception:
                time.sleep(0.25)
        if not healthy:
            out, err = proc.communicate(timeout=2)
            raise RuntimeError(f"Server failed to become healthy.\nSTDOUT: {out}\nSTDERR: {err}")

        tools = http_json(f"{base_url}/api/setup/tools")
        assert len(tools["tools"]) >= 3, "Expected detected tool list"
        agents = http_json(f"{base_url}/api/setup/agents")
        assert len(agents["agents"]) >= 3, "Expected detected agent list"
        templates = http_json(f"{base_url}/api/library/templates")
        assert len(templates["templates"]) >= 20, f"Expected 24 templates, got {len(templates['templates'])}"
        styles = http_json(f"{base_url}/api/library/styles")
        assert len(styles["styles"]) >= 2, "Expected 2 starter styles"

        created = http_json(
            f"{base_url}/api/projects",
            method="POST",
            payload={
                "name": "Smoke Test Project",
                "sourceVideoPath": str(src_mp4),
                "config": {"micProfile": "dynamic", "cutLevel": "tight", "colorGrade": "light"},
            },
        )
        proj = created["project"]
        pid = proj["id"]
        print(f"   created project {pid} ({proj['sourceWidth']}x{proj['sourceHeight']})")

        fc = http_json(f"{base_url}/api/projects/{pid}/first-cut", method="POST", payload={})
        wait_for_job(base_url, fc["job"]["id"])

        proj_after_cut = http_json(f"{base_url}/api/projects/{pid}")["project"]
        assert proj_after_cut["activeVersionId"], "Expected activeVersionId after first cut"
        vid = proj_after_cut["activeVersionId"]

        note_res = http_json(
            f"{base_url}/api/projects/{pid}/notes",
            method="POST",
            payload={
                "versionId": vid,
                "tab": "motion",
                "timestampSec": 1.0,
                "text": "Smoke test circled note",
                "category": "motion",
                "marks": [{"id": "m1", "kind": "circle", "color": "#72DFA5", "points": [{"x": 0.2, "y": 0.2}, {"x": 0.5, "y": 0.5}]}],
                "annotatedPngDataUrl": TINY_PNG_DATA_URL,
            },
        )
        assert note_res["note"].get("annotatedFrameUrl"), "Expected saved annotation PNG URL"

        lock = http_json(
            f"{base_url}/api/projects/{pid}/lock-cut",
            method="POST",
            payload={"micProfile": "dynamic", "colorGrade": "light"},
        )
        wait_for_job(base_url, lock["job"]["id"])
        final_proj = http_json(f"{base_url}/api/projects/{pid}")["project"]
        assert final_proj["cutLocked"] is True, "Expected cutLocked === true"
        assert final_proj.get("audioMetrics"), "Expected audioMetrics after lock-cut"

        # Verify v1.1 features: Sample Project, Shareable .vibe-kit, VTT & WAV stem exports
        sample_proj = http_json(f"{base_url}/api/projects/sample", method="POST", payload={})["project"]
        assert len(sample_proj["words"]) >= 10, "Expected pre-seeded words on sample project"
        kit_res = http_json(f"{base_url}/api/library/kits/clean-studio-dark?projectId={pid}")
        assert kit_res["kit"]["format"] == "vibe-kit", "Expected vibe-kit export payload"
        # The acoustic fixture deliberately has no transcript. Export real cues
        # from the sample, then verify content so a header-only file cannot pass.
        sample_id = sample_proj["id"]
        vtt_job = http_json(f"{base_url}/api/projects/{sample_id}/export", method="POST", payload={"format": "vtt"})
        wait_for_job(base_url, vtt_job["job"]["id"])
        sample_files = http_json(f"{base_url}/api/projects/{sample_id}/exports")["exports"]
        vtt = next(e for e in sample_files if e["name"].endswith(".vtt"))
        with urllib.request.urlopen(f"{base_url}{vtt['url']}", timeout=15) as download:
            cues = download.read().decode()
            assert cues.startswith("WEBVTT") and "-->" in cues and "Field" in cues, "Missing sample caption cues"
        wav_job = http_json(f"{base_url}/api/projects/{pid}/export", method="POST", payload={"format": "wav_stem"})
        wait_for_job(base_url, wav_job["job"]["id"])
        exports_res = http_json(f"{base_url}/api/projects/{pid}/exports")
        exp_names = [e["name"] for e in exports_res["exports"] + sample_files]
        assert any(n.endswith(".vtt") for n in exp_names), f"Missing .vtt in exports list: {exp_names}"
        assert any(n.endswith(".wav") for n in exp_names), f"Missing .wav in exports list: {exp_names}"
        first_url = exports_res["exports"][0]["url"]
        with urllib.request.urlopen(f"{base_url}{first_url}", timeout=15) as dl_resp:
            assert dl_resp.status == 200 and len(dl_resp.read()) > 0, "Expected non-empty export download"

        print(
            f"   live server E2E OK: versions={len(final_proj['versions'])}, "
            f"LUFS={final_proj['audioMetrics']['integratedLufs']:.2f}, notes={len(final_proj['notes'])}, "
            f"sampleWords={len(sample_proj['words'])}, exports={len(exp_names)}, vtt+wav+vibe-kit=OK"
        )
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="vibe-edit-e2e-") as tmp:
        tmp_path = Path(tmp)
        src_mp4 = tmp_path / "synthetic_talking_head.mp4"
        generate_synthetic_clip(src_mp4)
        run_engine_checks(src_mp4, tmp_path / "engine")
        run_server_checks(src_mp4, tmp_path / "workspace")
    print("ALL VIBE EDIT E2E SMOKE CHECKS PASSED.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
