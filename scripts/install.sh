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
case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
BIN_DIR="${VIBE_EDIT_BIN_DIR:-$HOME/.local/bin}"
OS="$(uname -s 2>/dev/null || echo unknown)"

say() {
  printf '%s\n' "$*"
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
      if command -v brew >/dev/null 2>&1; then say "  brew install python"
      else say "  open https://www.python.org/downloads/macos/  # Choose Python 3.12"; fi ;;
    Linux:git|Linux:python3|Linux:ffmpeg)
      if command -v dnf >/dev/null 2>&1; then say "  sudo dnf install $1"
      elif [ "$1" = python3 ]; then say "  sudo apt install python3 python3-venv"
      else say "  sudo apt install $1"; fi ;;
    Linux:node|Linux:npm)
      if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
        say '  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" && nvm install 22'
      elif command -v fnm >/dev/null 2>&1; then say "  fnm install 22 && fnm use 22"
      elif command -v xdg-open >/dev/null 2>&1; then say "  xdg-open https://nodejs.org/en/download  # Choose Linux and LTS"
      else say "  Follow the Linux instructions for Node.js LTS and npm at https://nodejs.org/en/download"
      fi ;;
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

# On Mac, setup can install its own verified pair after the user sees the plan.
if [ "$OS" = Darwin ]; then
  say "Setup checks FFmpeg and ffprobe after installation. No Homebrew needed for video tools."
else
  if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
    stop "Vibe Edit needs FFmpeg and ffprobe." ffmpeg
  fi
  if ! ffmpeg -version >/dev/null 2>&1 || ! ffprobe -version >/dev/null 2>&1; then
    stop "FFmpeg or ffprobe failed to start." ffmpeg
  fi
fi

# Build each revision separately. Existing installations and projects stay usable if any step fails.
remote="$(git ls-remote --exit-code --refs "$REPO_URL" "refs/heads/$REF" "refs/tags/$REF")" || {
  say "Could not find $REF. Check the repository and your connection, then try again."
  exit 1
}
revision="$(printf '%s\n' "$remote" | awk 'NR==1 {print $1}')"
printf '%s\n' "$revision" | grep -Eq '^[0-9a-f]{40,64}$' || exit 1
builds="$INSTALL_DIR/builds"
release="$builds/$revision"
mkdir -p "$builds" "$BIN_DIR"
stage=""
wrapper=""
cleanup() {
  if [ -n "$stage" ]; then rm -rf -- "$stage"; fi
  if [ -n "$wrapper" ]; then rm -f -- "$wrapper"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

check_build() {
  expected="$(node -p 'require(process.argv[1]).version' "$1/package.json")"
  actual="$(node "$1/packages/server/dist/cli.js" --version)"
  if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    say "The build reports $actual instead of $expected. Check the build output and run setup again."
    exit 1
  fi
}

if [ -d "$release" ]; then
  check_build "$release"
  say "Vibe Edit $expected is already built."
else
  stage="$(mktemp -d "$builds/.install.XXXXXXXX")"
  say "Building Vibe Edit in $stage..."
  git clone --quiet --depth 1 --branch "$REF" -- "$REPO_URL" "$stage"
  [ "$(git -C "$stage" rev-parse --verify "$REF")" = "$revision" ] || {
    say "The source changed during setup. Run the installer again."
    exit 1
  }
  (
    cd "$stage"
    npm install --no-audit --no-fund
    npm run build
  )
  check_build "$stage"
  # Rename on the same filesystem. Concurrent installs cannot nest one checkout inside another.
  node -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$stage" "$release"
  stage=""
fi

CLI="$release/packages/server/dist/cli.js"
# Prepare the command before switching the launcher that existing AI clients use.
launcher_path() {
  node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")).path;if(!p)process.exit(1);console.log(p)'
}
LAUNCHER="$(node "$CLI" launcher --dry-run --json | launcher_path)"
command_path="$BIN_DIR/vibe-edit"
if [ -d "$command_path" ]; then
  say "$command_path is a folder. Choose a different VIBE_EDIT_BIN_DIR."
  exit 1
fi
q() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
wrapper="$(mktemp "$BIN_DIR/.vibe-edit.XXXXXXXX")"
{
  printf '#!/bin/sh\n'
  printf '# Vibe Edit command. Runs the launcher, which finds Node and starts Vibe Edit.\n'
  printf 'L=%s\n' "$(q "$LAUNCHER")"
  printf 'if [ -x "$L" ]; then exec "$L" "$@"; fi\n'
  printf 'exec node %s "$@"\n' "$(q "$CLI")"
} > "$wrapper"
chmod 755 "$wrapper"
written="$(node "$CLI" launcher --json | launcher_path)"
[ "$written" = "$LAUNCHER" ] && [ -x "$LAUNCHER" ] || { say "Could not verify the launcher."; exit 1; }
if [ "$command_path" != "$LAUNCHER" ] && ! [ "$command_path" -ef "$LAUNCHER" ] &&
    ! { [ -x "$command_path" ] && cmp -s "$wrapper" "$command_path"; }; then
  mv -f "$wrapper" "$command_path"
  wrapper=""
fi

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
