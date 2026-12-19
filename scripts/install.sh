#!/usr/bin/env sh
# Install Vibe Edit for this user: clone, build, write the launcher AI apps run, and add `vibe-edit` to PATH.
# Nothing here needs sudo. Every tool it asks for is free.
#
# Overrides: VIBE_EDIT_DIR (install folder), VIBE_EDIT_BIN_DIR (where the vibe-edit command goes),
# VIBE_EDIT_REPO_URL and VIBE_EDIT_REF (install another copy or branch, for example a local clone).
set -eu

REPO_URL="${VIBE_EDIT_REPO_URL:-https://github.com/paytonbilodeau/vibe-edit.git}"
REF="${VIBE_EDIT_REF:-main}"
INSTALL_DIR="${VIBE_EDIT_DIR:-$HOME/.local/share/vibe-edit}"
BIN_DIR="${VIBE_EDIT_BIN_DIR:-$HOME/.local/bin}"
OS="$(uname -s 2>/dev/null || echo unknown)"

say() {
  printf '%s\n' "$*"
}

has_brew() {
  command -v brew >/dev/null 2>&1 || [ -x /opt/homebrew/bin/brew ] || [ -x /usr/local/bin/brew ]
}

# The one command that installs a missing tool on this computer.
fix_for() {
  case "$OS:$1" in
    Darwin:git) say "  xcode-select --install" ;;
    Darwin:node|Darwin:npm)
      if command -v brew >/dev/null 2>&1; then say "  brew install node"
      else
        say "  open https://nodejs.org/en/download"
        say "Choose the LTS macOS installer (.pkg). It includes npm."
      fi ;;
    Darwin:python3)
      if has_brew; then say "  brew install python@3.12"; else say "  Download Python 3.12 from https://www.python.org/downloads/"; fi ;;
    Darwin:ffmpeg)
      if has_brew; then
        say "  brew install ffmpeg-full"
        say "This full build includes the caption and title filters Vibe Edit uses."
      else
        say "  Install Homebrew from https://brew.sh, then run: brew install ffmpeg-full"
      fi ;;
    Linux:git) say "  sudo apt install git        (Fedora: sudo dnf install git)" ;;
    Linux:node|Linux:npm)
      if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
        say '  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm install 22'
      elif command -v fnm >/dev/null 2>&1; then say "  fnm install 22 && fnm use 22"
      else say "  Follow the Linux instructions for Node.js LTS and npm at https://nodejs.org/en/download"
      fi ;;
    Linux:python3) say "  sudo apt install python3 python3-venv        (Fedora: sudo dnf install python3)" ;;
    Linux:ffmpeg) say "  sudo apt install ffmpeg        (Fedora: sudo dnf install ffmpeg)" ;;
    *:ffmpeg) say "  Download a full FFmpeg build from https://ffmpeg.org/download.html" ;;
    *) say "  Install $1, then run this script again." ;;
  esac
}

stop() {
  say ""
  say "$1"
  say "Fix:"
  fix_for "$2"
  say "Then run this script again."
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || stop "Vibe Edit needs $1, and it is not installed." "$1"
}

need git
need node
need npm
need python3

if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 6) ? 0 : 1)'; then
  stop "Vibe Edit needs Node.js 22.6 or newer (found $(node -v))." node
fi

if ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
  stop "Vibe Edit needs Python 3.10 or newer to start (found $(python3 --version 2>&1)). Setup then builds its own 3.12 or 3.11 environment." python3
fi

# FFmpeg and ffprobe. Homebrew's full build is keg-only, so look there as well as on PATH.
FFMPEG=""
FFPROBE=""
for dir in /opt/homebrew/opt/ffmpeg-full/bin /usr/local/opt/ffmpeg-full/bin; do
  if [ -x "$dir/ffmpeg" ] && [ -x "$dir/ffprobe" ]; then
    FFMPEG="$dir/ffmpeg"
    FFPROBE="$dir/ffprobe"
    break
  fi
done
[ -n "$FFMPEG" ] || FFMPEG="$(command -v ffmpeg 2>/dev/null || true)"
[ -n "$FFPROBE" ] || FFPROBE="$(command -v ffprobe 2>/dev/null || true)"
if [ -z "$FFMPEG" ] && [ -z "$FFPROBE" ]; then
  stop "Vibe Edit needs FFmpeg and ffprobe, and neither is installed." ffmpeg
elif [ -z "$FFMPEG" ]; then
  stop "Vibe Edit needs FFmpeg. ffprobe is installed ($FFPROBE) but ffmpeg is not." ffmpeg
elif [ -z "$FFPROBE" ]; then
  stop "Vibe Edit needs ffprobe, which comes with FFmpeg. ffmpeg is installed ($FFMPEG) but ffprobe is not." ffmpeg
fi
FILTERS="$("$FFMPEG" -hide_banner -filters 2>/dev/null || true)"
MISSING=""
for f in ass subtitles drawtext; do
  printf '%s\n' "$FILTERS" | grep -Eq "^ *[A-Z.|]+ +$f +" || MISSING="$MISSING $f"
done
if [ -n "$MISSING" ]; then
  say "Note: $FFMPEG has no$MISSING filter, so captions and titles cannot render with it."
  say "Nothing to do now. The next step, vibe-edit setup, offers a full FFmpeg build and uses it for every job."
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  say "Updating Vibe Edit in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" fetch --quiet origin "$REF"
  git -C "$INSTALL_DIR" checkout --quiet "$REF"
  git -C "$INSTALL_DIR" pull --ff-only --quiet origin "$REF"
else
  say "Cloning Vibe Edit into $INSTALL_DIR..."
  git clone --quiet --depth 1 --branch "$REF" "$REPO_URL" "$INSTALL_DIR"
fi

say "Installing dependencies and building Vibe Edit..."
(
  cd "$INSTALL_DIR"
  npm install --no-audit --no-fund
  npm run build
)

CLI="$INSTALL_DIR/packages/server/dist/cli.js"
if [ ! -f "$CLI" ]; then
  say "The build did not produce $CLI. Run 'npm run build' in $INSTALL_DIR to see the error."
  exit 1
fi

# The launcher finds Node each time it starts, so AI apps keep working after Node updates.
LAUNCHER="$(node "$CLI" launcher --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).path))')"

q() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
{
  printf '#!/bin/sh\n'
  printf '# Vibe Edit command. Runs the launcher, which finds Node and starts Vibe Edit.\n'
  printf 'L=%s\n' "$(q "$LAUNCHER")"
  printf 'if [ -x "$L" ]; then exec "$L" "$@"; fi\n'
  printf 'exec node %s "$@"\n' "$(q "$CLI")"
} > "$BIN_DIR/vibe-edit"
chmod +x "$BIN_DIR/vibe-edit"

say ""
say "Vibe Edit is installed."
say "Launcher for AI apps: $LAUNCHER"
case ":${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *)
    say "Add $BIN_DIR to your PATH:"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac
say ""
say "Next: vibe-edit setup"
say "It shows what it will do first: install the free core (a full FFmpeg, a managed Python, the speech model),"
say "connect the AI apps it finds, add the core skills, and run a first cut on the sample."
