# Third-Party Notices & Licensing Transparency

Vibe Edit itself is licensed under the **MIT License** (`LICENSE`). It integrates with or invokes optional external open-source and user-installed tools under their own terms:

## Permissive Core Integrations
- **HyperFrames (`heygen-com/hyperframes`)**: Apache License 2.0 (HTML/GSAP deterministic motion engine and open component registry).
- **Whisper (`mlx-whisper` / `faster-whisper` / `whisper.cpp`)**: MIT License.
- **Silero VAD (`snakers4/silero-vad`)**: MIT License.
- **wav2vec2 Forced Alignment (`WAV2VEC2_ASR_BASE_960H`)**: MIT / Apache-2.0 compatible.
- **DeepFilterNet (`Rikorose/DeepFilterNet`)**: Dual MIT / Apache-2.0 License.
- **RNNoise (`xiph/rnnoise`)**: BSD-3-Clause License.
- **Earshot (`Leonxlnx/earshot`)**: MIT License (CPU-only procedural & recorded sound effects).
- **Architectural Inspiration**: Open workflow patterns studied from MIT-licensed projects including Scarlet (`Forward-Future/scarlet`) and V2 (`agentnativeinc/v2`). Vibe Edit is a clean-room independent implementation.

## External User-Installed Tools (Not Bundled)
- **FFmpeg / FFprobe**: Invoked as an external user-installed CLI binary. FFmpeg builds compiled with `libx264`/`libx265` are governed by the GPLv3; LGPL builds are also supported.
- **Remotion (`remotion-dev/remotion`)**: Optional user-installed motion renderer supported by Vibe Edit skills and render bridges. Remotion uses a source-available dual license that is free for individuals, non-profits, and companies with up to 3 employees, and requires a paid Remotion Company License for companies with 4 or more employees. Review Remotion's license before commercial team use.
- **Tesseract (`mirage-hq/Tesseract`)**: **Not bundled, wrapped, or derived in Vibe Edit.** Users who wish to explore Tesseract may independently evaluate Mirage's Terms and install it separately from Mirage's official repository.
- **Auphonic**: Optional bring-your-own API key integration for users who already pay for Auphonic presets.
