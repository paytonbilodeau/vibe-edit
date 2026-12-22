#!/usr/bin/env python3
"""Deterministic privacy, secret, and license-boundary guard for Vibe Edit.

Checks known patterns before release. Manual privacy review is still required.
1. Zero leaked API keys, tokens, or personal machine paths.
2. Zero private paid-community style recipes or private lessons.
3. Zero bundled or wrapped proprietary third-party editor code.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SKIP_DIRS = {
    ".git",
    "node_modules",
    "dist",
    "target",
    ".vibe-edit",
    "__pycache__",
    ".venv",
    "venv",
    "build",
}

TEXT_EXTENSIONS = {
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".rs",
    ".json",
    ".md",
    ".yml",
    ".yaml",
    ".toml",
    ".html",
    ".css",
    ".sh",
    ".ps1",
    ".svg",
}

FORBIDDEN_PATTERNS: list[tuple[str, re.Pattern[str], set[str]]] = [
    (
        "Hardcoded local user home directory path",
        re.compile(r"(?:/Users/[a-zA-Z0-9._-]+/(?:Desktop|Documents|Developer)/|C:\\\\Users\\\\[a-zA-Z0-9._-]+\\\\)", re.IGNORECASE),
        {"scripts/privacy_guard.py"},
    ),
    (
        "Secret or API token pattern",
        re.compile(
            r"(?:sk-ant-[a-zA-Z0-9_-]{12,}|sk-proj-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AIzaSy[a-zA-Z0-9_-]{20,})"
        ),
        {"scripts/privacy_guard.py"},
    ),
    (
        "Private key header",
        re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
        {"scripts/privacy_guard.py"},
    ),
    (
        "Proprietary third-party editor wrapper or file format",
        re.compile(r"\.tsrct|tesseract-motion|tesseract-video|tesseract-3d|mirage\.app", re.IGNORECASE),
        {"scripts/privacy_guard.py"},
    ),
]


def scan_repo() -> list[str]:
    violations: list[str] = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fname in filenames:
            path = Path(dirpath) / fname
            if path.suffix.lower() not in TEXT_EXTENSIONS:
                continue
            rel = path.relative_to(ROOT).as_posix()
            try:
                content = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for label, pattern, allowlist in FORBIDDEN_PATTERNS:
                if rel in allowlist:
                    continue
                for idx, line in enumerate(content.splitlines(), start=1):
                    if pattern.search(line):
                        violations.append(f"{rel}:{idx}: [{label}]")
    return violations


def main() -> int:
    violations = scan_repo()
    if violations:
        print("PRIVACY / LICENSE GUARD FAILED:", file=sys.stderr)
        for v in violations:
            print(f"  - {v}", file=sys.stderr)
        return 1
    print("Privacy, secret, and license-boundary guard passed (0 violations).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
