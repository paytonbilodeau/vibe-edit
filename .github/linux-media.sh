#!/usr/bin/env bash
# Use the same build as the Linux installer. Keep it local to this runner.
set -euo pipefail
pin=scripts/prerequisites.json
url=$(jq -er '."linux-x64".ffmpeg.url' "$pin")
sha=$(jq -er '."linux-x64".ffmpeg.sha256' "$pin")
[[ "$sha" =~ ^[0-9a-f]{64}$ ]]
dir=$(mktemp -d "$RUNNER_TEMP/vibe-media.XXXXXXXX")
cd "$dir"
curl -q --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 20 \
  --max-time 180 --retry 2 --output ffmpeg.tar.xz "$url"
printf '%s  ffmpeg.tar.xz\n' "$sha" | sha256sum -c -
tar -xf ffmpeg.tar.xz --strip-components 1
bin/ffprobe -version
bin/ffmpeg -hide_banner -filters > filters.txt
grep -w subtitles filters.txt
grep -w drawtext filters.txt
printf '%s\n' "$dir/bin" >> "$GITHUB_PATH"
