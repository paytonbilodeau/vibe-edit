# Contributing to Vibe Edit

Small, focused fixes and clear bug reports are the easiest to review and merge. For large new features, open an issue first so we can agree on the simplest design before writing code.

## Local Development

```bash
git clone https://github.com/paytonbilodeau/vibe-edit.git
cd vibe-edit
npm install
npm run build
npm start
```

Before opening a pull request, run the full local check suite:

```bash
python3 scripts/privacy_guard.py
npm run typecheck
npm run build
npm run test
npm run test:e2e
```

If you touch the desktop shell in `apps/desktop/`, also verify:

```bash
cd apps/desktop/src-tauri && cargo check
```

## Guidelines

- Keep changes small, direct, and easy to read.
- Do not commit `package-lock.json` (macOS/Linux optional Rollup/Tailwind binaries differ across platforms).
- Keep all editing workflows 100% local-first with zero required paid APIs and zero telemetry.
- Never commit private footage, credentials, API keys, or proprietary third-party code.
