# Vibe Edit — Upstream Ecosystem Radar

Last verified sync: `2026-12-11 02:19 UTC` (automated weekly CI-gated check).

Vibe Edit monitors leading open-source video editing and audio projects every week so new rendering improvements, SFX packs, and UX lessons flow into our roadmap cleanly without breaking `main`.

| Repository | Role in Vibe Edit | Latest Release | Head Commit | Stars |
| --- | --- | --- | --- | ---: |
| [`Forward-Future/scarlet`](https://github.com/Forward-Future/scarlet) | Open desktop editor UX, canvas feedback, MCP ergonomics | `v0.1.1321` | `dd022fae96` | 1,869 |
| [`agentnativeinc/v2`](https://github.com/agentnativeinc/v2) | Content-addressed edit versioning, annotation framing, agent bridge | `untagged` | `3db4d922e3` | 750 |
| [`heygen-com/hyperframes`](https://github.com/heygen-com/hyperframes) | Apache-2.0 HTML/CSS/GSAP/Canvas deterministic video engine & registry | `v0.10.33` | `c3cf6da1ea` | 98,408 |
| [`Leonxlnx/earshot`](https://github.com/Leonxlnx/earshot) | MIT open-source SFX catalog for selective voice-safe accents | `v1.0.0` | `7a7f7c5c70` | 6,882 |
| [`Rikorose/DeepFilterNet`](https://github.com/Rikorose/DeepFilterNet) | Free local Rust neural denoiser for 4-mic audio mastering | `v0.5.6` | `7b14b895fe` | 5,212 |

## Latest Upstream Highlights

### `Forward-Future/scarlet` (`v0.1.1321` · `dd022fae96`)
- **Latest default-branch commit:** Merge pull request #1483 from Forward-Future/codex/scarlet-website-readme-57ad
- **Release notes excerpt:** Download the DMG for your Mac’s chip (Apple Silicon or Intel), the Setup EXE or MSI for Windows x64, or the DEB for Ubuntu 24.04 x86-64. The macOS apps are signed with Developer ID and notarized by Apple. Both Windows in
- **License / compatibility check:** MIT / Open (safe to study / integrate under open-source terms)

### `agentnativeinc/v2` (`untagged` · `3db4d922e3`)
- **Latest default-branch commit:** docs(verify-v2): recipes match what v2 does today (#36)
- **License / compatibility check:** Open Source (safe to study / integrate under open-source terms)

### `heygen-com/hyperframes` (`v0.10.33` · `c3cf6da1ea`)
- **Latest default-branch commit:** perf(studio-server): eliminate sync fs calls and O(N) prefix walks in preview pipeline (#9934)
- **Release notes excerpt:** # HyperFrames v0.10.33 Released on 2026-12-10. Single-file snapshots now serve only the files the page names, and seeking the player cancels a held play. WebM, HDR, audio mixing, and Google Font fetches also run faster i
- **License / compatibility check:** Apache-2.0 (safe to study / integrate under open-source terms)

### `Leonxlnx/earshot` (`v1.0.0` · `7a7f7c5c70`)
- **Latest default-branch commit:** release: 1.0.0 (#51)
- **Release notes excerpt:** earshot makes sound effects for a coding agent, which cannot hear them. Until now earshot listened. 1.0 makes the sounds too: the agent asks in words, and earshot renders a new take of a design from its catalogue, on you
- **License / compatibility check:** MIT (safe to study / integrate under open-source terms)

### `Rikorose/DeepFilterNet` (`v0.5.6` · `7b14b895fe`)
- **Latest default-branch commit:** Update license section to include model weights
- **Release notes excerpt:** Fixes #421 and #293
- **License / compatibility check:** MIT / Apache-2.0 (safe to study / integrate under open-source terms)

## Automation Safety Rules
- This file is updated automatically by `.github/workflows/weekly-upstream-sync.yml`.
- Every update must pass TypeScript build, Node tests, Python engine tests, real FFmpeg E2E smoke test, and `scripts/privacy_guard.py` before pushing to `main`.
- Proprietary editors with restrictive non-compete or anti-wrapper terms are excluded from automated ingestion.
