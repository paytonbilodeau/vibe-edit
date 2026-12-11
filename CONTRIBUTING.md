# Contributing to Vibe Edit

Contributions that make AI-backed video editing faster, simpler, or cleaner are welcome.

## Development Setup

```bash
git clone https://github.com/paytonbilodeau/vibe-edit.git
cd vibe-edit
npm install
npm run build
```

Run tests locally before opening a pull request:

```bash
python3 scripts/privacy_guard.py
npm run typecheck
npm run test
npm run test:e2e
```

## Adding Motion Graphics Templates

1. Author templates in `library/templates/` using pure HTML/CSS/SVG/Canvas or Apache-2.0 HyperFrames primitives that expose a deterministic `window.__vibeSeek(t)` (or `seek(t)`) timeline function.
2. Author at logical `1080p` (`1920x1080` or `1080x1920`) coordinates and read colors/fonts from the active `StyleTokens` object.
3. Verify the first frame (`t = 0.0s`) is never blank and text stays clear of platform safe zones.

## License & Scope Boundaries

- All new code contributed to Vibe Edit core must be MIT-compatible.
- Do not bundle, wrap, or reverse-engineer proprietary third-party video editors with restrictive non-compete terms.
- Never commit API keys, personal file paths, or copyrighted media assets.
