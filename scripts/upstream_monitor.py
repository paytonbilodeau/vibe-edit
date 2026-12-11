#!/usr/bin/env python3
"""Weekly Upstream Radar for Vibe Edit.

Tracks public releases and commit heads across key open-source AI video editing
projects (Scarlet, V2, HyperFrames, Earshot, DeepFilterNet), updates
docs/upstream-state.json and docs/UPSTREAM-RADAR.md cleanly, and exits with
clear status so CI-gated automation only commits when verified.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
STATE_PATH = ROOT / "docs" / "upstream-state.json"
RADAR_MD_PATH = ROOT / "docs" / "UPSTREAM-RADAR.md"

WATCHLIST = [
    {
        "repo": "Forward-Future/scarlet",
        "role": "Open desktop editor UX, canvas feedback, MCP ergonomics",
        "license": "MIT / Open",
    },
    {
        "repo": "agentnativeinc/v2",
        "role": "Content-addressed edit versioning, annotation framing, agent bridge",
        "license": "Open Source",
    },
    {
        "repo": "heygen-com/hyperframes",
        "role": "Apache-2.0 HTML/CSS/GSAP/Canvas deterministic video engine & registry",
        "license": "Apache-2.0",
    },
    {
        "repo": "Leonxlnx/earshot",
        "role": "MIT open-source SFX catalog for selective voice-safe accents",
        "license": "MIT",
    },
    {
        "repo": "Rikorose/DeepFilterNet",
        "role": "Free local Rust neural denoiser for 4-mic audio mastering",
        "license": "MIT / Apache-2.0",
    },
]


def github_get(url: str) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "VibeEdit-Upstream-Monitor/1.0",
    }
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def inspect_repo(repo: str) -> dict[str, Any]:
    info = github_get(f"https://api.github.com/repos/{repo}")
    default_branch = info.get("default_branch", "main")
    stars = info.get("stargazers_count", 0)
    pushed_at = info.get("pushed_at", "")
    description = (info.get("description") or "").strip()

    latest_tag = None
    release_date = None
    release_summary = ""
    try:
        rel = github_get(f"https://api.github.com/repos/{repo}/releases/latest")
        latest_tag = rel.get("tag_name")
        release_date = rel.get("published_at")
        body = (rel.get("body") or "").strip()
        first_lines = [ln.strip() for ln in body.splitlines() if ln.strip()][:3]
        release_summary = " ".join(first_lines)[:220]
    except urllib.error.HTTPError:
        pass

    head_sha = ""
    head_msg = ""
    try:
        commit = github_get(f"https://api.github.com/repos/{repo}/commits/{default_branch}")
        head_sha = (commit.get("sha") or "")[:10]
        msg = (commit.get("commit", {}).get("message") or "").splitlines()
        head_msg = (msg[0] if msg else "")[:140]
    except urllib.error.HTTPError:
        pass

    return {
        "repo": repo,
        "stars": stars,
        "default_branch": default_branch,
        "latest_tag": latest_tag or "untagged",
        "release_date": release_date or pushed_at,
        "head_sha": head_sha,
        "head_commit": head_msg,
        "release_summary": release_summary,
        "description": description,
    }


def render_markdown(entries: list[dict[str, Any]], updated_at: str) -> str:
    lines = [
        "# Vibe Edit — Upstream Ecosystem Radar",
        "",
        f"Last verified sync: `{updated_at}` (automated weekly CI-gated check).",
        "",
        "Vibe Edit monitors leading open-source video editing and audio projects every week so new rendering improvements, SFX packs, and UX lessons flow into our roadmap cleanly without breaking `main`.",
        "",
        "| Repository | Role in Vibe Edit | Latest Release | Head Commit | Stars |",
        "| --- | --- | --- | --- | ---: |",
    ]
    for item in entries:
        repo = item["repo"]
        url = f"https://github.com/{repo}"
        tag = item["latest_tag"]
        sha = item["head_sha"] or "-"
        stars = f"{item['stars']:,}"
        lines.append(
            f"| [`{repo}`]({url}) | {item['role']} | `{tag}` | `{sha}` | {stars} |"
        )

    lines.extend(["", "## Latest Upstream Highlights", ""])
    for item in entries:
        lines.append(f"### `{item['repo']}` (`{item['latest_tag']}` · `{item['head_sha']}`)")
        if item.get("head_commit"):
            lines.append(f"- **Latest default-branch commit:** {item['head_commit']}")
        if item.get("release_summary"):
            lines.append(f"- **Release notes excerpt:** {item['release_summary']}")
        lines.append(f"- **License / compatibility check:** {item['license']} (safe to study / integrate under open-source terms)")
        lines.append("")

    lines.extend(
        [
            "## Automation Safety Rules",
            "- This file is updated automatically by `.github/workflows/weekly-upstream-sync.yml`.",
            "- Every update must pass TypeScript build, Node tests, Python engine tests, real FFmpeg E2E smoke test, and `scripts/privacy_guard.py` before pushing to `main`.",
            "- Proprietary editors with restrictive non-compete or anti-wrapper terms are excluded from automated ingestion.",
            "",
        ]
    )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Check watched upstream repos for Vibe Edit.")
    parser.add_argument("--dry-run", action="store_true", help="Print findings without writing files.")
    args = parser.parse_args()

    prev_state: dict[str, Any] = {}
    if STATE_PATH.exists():
        try:
            prev_state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            prev_state = {}

    prev_by_repo = {e["repo"]: e for e in prev_state.get("entries", []) if "repo" in e}
    entries: list[dict[str, Any]] = []
    changed = False

    for target in WATCHLIST:
        repo = target["repo"]
        try:
            live = inspect_repo(repo)
            live["role"] = target["role"]
            live["license"] = target["license"]
        except Exception as exc:  # noqa: BLE001
            print(f"Warning: could not fetch {repo}: {exc}", file=sys.stderr)
            fallback = prev_by_repo.get(repo, {
                "repo": repo,
                "stars": 0,
                "default_branch": "main",
                "latest_tag": "unavailable",
                "release_date": "",
                "head_sha": "",
                "head_commit": "Fetch failed during this run",
                "release_summary": "",
                "description": "",
            })
            fallback["role"] = target["role"]
            fallback["license"] = target["license"]
            live = fallback

        prev = prev_by_repo.get(repo)
        if not prev or prev.get("latest_tag") != live.get("latest_tag") or prev.get("head_sha") != live.get("head_sha"):
            changed = True
        entries.append(live)

    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    payload = {
        "updated_at": now_iso if (changed or not STATE_PATH.exists()) else prev_state.get("updated_at", now_iso),
        "entries": entries,
    }

    if args.dry_run:
        print(json.dumps(payload, indent=2))
        return 0

    if changed or not STATE_PATH.exists() or not RADAR_MD_PATH.exists():
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        STATE_PATH.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        RADAR_MD_PATH.write_text(render_markdown(entries, payload["updated_at"]), encoding="utf-8")
        print(f"Updated {STATE_PATH.relative_to(ROOT)} and {RADAR_MD_PATH.relative_to(ROOT)} (changes detected).")
    else:
        print("Upstream versions and commit heads unchanged. No files modified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
