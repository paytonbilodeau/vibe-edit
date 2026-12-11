#!/usr/bin/env python3
"""Regression guard for artifacts/vibe-edit-feedback (JSX source + standalone HTML bundle).

Prevents previously fixed bugs (light-mode flash, cancelled save fallbacks,
light-mode swatch/mark contrast, Claude dictation/downloads permissions, or
accidental external CDN tags) from silently regressing across multi-agent edits.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ART = ROOT / "artifacts" / "vibe-edit-feedback"
JSX = ART / "VibeEditFeedback.jsx"
HTML = ART / "index.html"


def main() -> int:
    errors: list[str] = []
    jsx = JSX.read_text(encoding="utf-8")
    html = HTML.read_text(encoding="utf-8")

    jsx_checks = [
        ('host.use("downloads")' in jsx or 'claude.use("downloads")' in jsx,
         "Missing Claude downloads capability hook"),
        ('window.claude.use("dictation")' in jsx,
         "Missing Claude dictation capability hook for Hold V"),
        (jsx.count('outcome === "declined"') >= 2,
         "Cancelled save dialog guard (outcome === 'declined') must exist in both PNG and JSON save paths"),
        ("useState(() =>" in jsx and 'vibe-edit-feedback-theme' in jsx,
         "Theme must initialize lazily in useState(() => ...) before first paint to prevent dark flash"),
        ("document.documentElement.style.backgroundColor" in jsx,
         "Root document backgroundColor must track light/dark theme"),
        ("swatchIdle" in jsx and "border-[#B8B2AD]" in jsx,
         "Missing light-mode visible border token (swatchIdle) for white markup swatch"),
        ("markCount" in jsx and "text-[#3F7F5E]" in jsx,
         "Missing light-mode contrast token (markCount) for mark count label"),
        ("compareView" in jsx and "safeGuide" in jsx and "markRangeIn" in jsx and "EDITOR_MODES" in jsx,
         "Missing v1.2 features (wipe compare, safe guides, I/O range, AI/Human editor mode toggle)"),
        ("scarlet" not in jsx.lower(),
         "Competitor brand name must not appear in VibeEditFeedback.jsx"),
        ("\u2014" not in jsx,
         "Em dash found in VibeEditFeedback.jsx"),
    ]
    for ok, msg in jsx_checks:
        if not ok:
            errors.append(f"JSX: {msg}")

    ext_tags = re.findall(r"<(?:script|link)[^>]*(?:src|href)=['\"]https?://", html, re.I)
    html_checks = [
        (len(ext_tags) == 0, f"External CDN tags found in index.html: {ext_tags}"),
        ('rel="icon"' in html and "data:image/svg+xml" in html,
         "Missing inline VE SVG favicon in index.html"),
        ("dictation" in html and "downloads" in html and "declined" in html,
         "index.html bundle looks stale (missing dictation/downloads/declined handlers)"),
        ("#B8B2AD" in html or "184 178 173" in html or "b8b2ad" in html.lower(),
         "index.html bundle looks stale (missing light-mode white swatch border)"),
        ("scarlet" not in html.lower(),
         "Competitor brand name must not appear in index.html"),
    ]
    for ok, msg in html_checks:
        if not ok:
            errors.append(f"HTML: {msg}")

    if errors:
        print("Feedback artifact regression guard FAILED:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1

    print(f"Feedback artifact regression guard passed (JSX {len(jsx):,} chars, HTML {len(html):,} bytes).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
