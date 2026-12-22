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
- **Three.js (`mrdoob/three.js`)**: MIT License (optional user-installed WebGL 3D library).
- **Playwright (`microsoft/playwright`)**: Apache License 2.0 (optional user-installed deterministic HTML/3D renderer).
- **OpenCV (`opencv/opencv-python`)**: Apache License 2.0 (optional user-installed face-anchored framing).
- **Pillow (`python-pillow/Pillow`)**: HPND License (optional user-installed image utilities).
- **yt-dlp (`yt-dlp/yt-dlp`)**: Unlicense (optional user-installed reference media utility).
- **Independent implementation**: Vibe Edit's source is written for this project and released under the MIT License. Some methods were informed by studying other open-source video editors released under the MIT License. No source files from those projects are included.

## Portable release

The release archive includes compiled JavaScript and its production npm dependencies. Dependency licenses accompany the modules in `node_modules`. The lockfile identifies the exact versions. The speech check uses original text synthesized with [eSpeak NG](https://github.com/espeak-ng/espeak-ng). No speech synthesizer or weights ship in the archive.

Setup can fetch [Node.js](https://nodejs.org/), [Python standalone builds](https://github.com/astral-sh/python-build-standalone) and [Linux FFmpeg builds](https://github.com/FFmpeg-Builds/FFmpeg-Builds) for the current user. See the [pinned sources](scripts/prerequisites.json) and each distribution's licenses. These programs run separately. Optional tool downloads and model weights have their own terms.

## External tools
- **FFmpeg / FFprobe**: Invoked as external programs and never bundled. Vibe Edit uses the build already on the computer. When none can draw captions, setup can download FFmpeg and FFprobe 9.0.2 after the user approves the plan, and checks each archive against a pinned SHA-256: the macOS builds published at [ffmpeg.martin-riedl.de](https://ffmpeg.martin-riedl.de/) and, on Windows x64, the Essentials build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) (mirror: [GitHub release 9.0.2](https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2)). Those builds are licensed under the GNU GPL version 3 or later. FFmpeg builds compiled with `libx264`/`libx265` are governed by the GPLv3; LGPL builds are also supported. [FFmpeg source and licensing](https://ffmpeg.org/legal.html).
- **Blender (`blender.org`)**: Optional user-installed external CLI application licensed under the GNU GPL-3.0. Invoked out-of-process only when the user renders a `.blend` or Python `bpy` scene.
- **Remotion (`remotion-dev/remotion`)**: Optional user-installed motion renderer supported by Vibe Edit skills and render bridges. Remotion uses a source-available dual license that is free for individuals, non-profits, and companies with up to 3 employees, and requires a paid Remotion Company License for companies with 4 or more employees. Review Remotion's license before commercial team use.
- **DaVinci Resolve**: Optional external proprietary NLE (free tier available) that imports Vibe Edit FCPXML, OTIO, CMX 3600 EDL, and `.cube` LUT exports.
- **Auphonic**: Optional bring-your-own API key integration for users who already pay for Auphonic presets.
