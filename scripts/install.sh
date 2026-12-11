#!/usr/bin/env sh
set -eu

REPO_URL="https://github.com/paytonbilodeau/vibe-edit.git"
INSTALL_DIR="${VIBE_EDIT_DIR:-$HOME/.local/share/vibe-edit}"
BIN_DIR="${VIBE_EDIT_BIN_DIR:-$HOME/.local/bin}"

say() {
  printf '%s\n' "$*"
}

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    say "Missing required tool: $1"
    say "Install $1 first, then re-run this script."
    exit 1
  fi
}

need git
need node
need npm
need python3

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  say "Vibe Edit requires Node.js 20 or newer (found $(node -v))."
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1; then
  say "Note: ffmpeg was not found on PATH. Install it (e.g. 'brew install ffmpeg') before rendering."
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  say "Updating Vibe Edit in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" fetch --quiet origin main
  git -C "$INSTALL_DIR" checkout --quiet main
  git -C "$INSTALL_DIR" pull --ff-only --quiet origin main
else
  say "Cloning Vibe Edit into $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

say "Installing dependencies and building Vibe Edit..."
(
  cd "$INSTALL_DIR"
  npm install --no-audit --no-fund
  npm run build
)

cat > "$BIN_DIR/vibe-edit" <<EOF
#!/usr/bin/env sh
exec node "$INSTALL_DIR/packages/server/dist/cli.js" "\$@"
EOF
chmod +x "$BIN_DIR/vibe-edit"

say ""
say "Vibe Edit is installed."
case ":${PATH:-}:" in
  *":$BIN_DIR:"*)
    say "Run 'vibe-edit' to start Studio, or 'vibe-edit doctor' to check your local tools."
    ;;
  *)
    say "Add $BIN_DIR to your PATH:"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
    say "Then run 'vibe-edit' to start Studio."
    ;;
esac
