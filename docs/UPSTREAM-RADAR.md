# Vibe Edit: Upstream Engine Radar

Last verified sync: `2026-12-19 12:36 UTC` (automated weekly CI-gated check).

Vibe Edit monitors leading open-source video editing and audio projects every week so new rendering improvements, SFX packs, and UX lessons flow into our roadmap cleanly without breaking `main`.

| Repository | Role in Vibe Edit | Latest Release | Head Commit | Stars |
| --- | --- | --- | --- | ---: |
| [`heygen-com/hyperframes`](https://github.com/heygen-com/hyperframes) | Apache-2.0 HTML/CSS/GSAP/Canvas deterministic video engine & registry | `v0.10.51` | `b1c7681ce1` | 110,368 |
| [`Leonxlnx/earshot`](https://github.com/Leonxlnx/earshot) | MIT open-source SFX catalog for selective voice-safe accents | `v1.0.0` | `7a7f7c5c70` | 7,470 |
| [`Rikorose/DeepFilterNet`](https://github.com/Rikorose/DeepFilterNet) | Free local Rust neural denoiser for 4-mic audio mastering | `v0.5.6` | `7b14b895fe` | 5,252 |
| [`SYSTRAN/faster-whisper`](https://github.com/SYSTRAN/faster-whisper) | MIT fast local Whisper speech-to-text for word-level cut timing | `v1.2.1` | `995f3adf91` | 27,615 |

## Latest Upstream Highlights

### `heygen-com/hyperframes` (`v0.10.51` · `b1c7681ce1`)
- **Latest default-branch commit:** fix(studio): a failed preview reload tells the host whose script threw first (#10494)
- **Release notes excerpt:** # HyperFrames v0.10.51 Released on 2026-12-19. Films with a video start quickly on iPhone.
- **License / compatibility check:** Apache-2.0 (safe to study / integrate under open-source terms)

### `Leonxlnx/earshot` (`v1.0.0` · `7a7f7c5c70`)
- **Latest default-branch commit:** release: 1.0.0 (#51)
- **Release notes excerpt:** earshot makes sound effects for a coding agent, which cannot hear them. Until now earshot listened. 1.0 makes the sounds too: the agent asks in words, and earshot renders a new take of a design from its catalogue, on you
- **License / compatibility check:** MIT (safe to study / integrate under open-source terms)

### `Rikorose/DeepFilterNet` (`v0.5.6` · `7b14b895fe`)
- **Latest default-branch commit:** Update license section to include model weights
- **Release notes excerpt:** Fixes #421 and #293
- **License / compatibility check:** MIT / Apache-2.0 (safe to study / integrate under open-source terms)

### `SYSTRAN/faster-whisper` (`v1.2.1` · `995f3adf91`)
- **Latest default-branch commit:** Fix overlaping timestamps in batched pipeline (#1755)
- **Release notes excerpt:** ## What's Changed * only merge when `clip_timestamps` are not provided by @MahmoudAshraf97 in https://github.com/SYSTRAN/faster-whisper/pull/1345 * Fix: Prevent <|nocaptions|> tokens in BatchedInferencePipeline by @mmich
- **License / compatibility check:** MIT (safe to study / integrate under open-source terms)

## Automation Safety Rules
- This file is updated automatically by `.github/workflows/weekly-upstream-sync.yml`.
- Every update must pass TypeScript build, Node tests, Python engine tests, real FFmpeg E2E smoke test, and `scripts/privacy_guard.py` before pushing to `main`.
- Proprietary editors with restrictive non-compete or anti-wrapper terms are excluded from automated ingestion.
