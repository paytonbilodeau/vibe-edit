#!/bin/sh
# Fetch the exact tested engine. No shell profile, Git, npm or administrator access needed.
# Usage: sh install.sh --client codex   (or --client cli, with --basic to defer speech)
set -eu
umask 077
RELEASE="v4.0.0"
ARCHIVE_SHA256="805e7d01330e734437f82342dd43bd5bd61d3e7621f6bf7db18e3d57d75798f1"
DIR="${VIBE_EDIT_DIR:-$HOME/.local/share/vibe-edit-agent}"
case "$DIR" in /*) ;; *) echo 'Choose an absolute VIBE_EDIT_DIR.' >&2; exit 1;; esac
if [ -L "$DIR" ]; then echo 'The install folder is a link. Set VIBE_EDIT_DIR to a dedicated local folder.' >&2; exit 1; fi
mkdir -p "$DIR"
stage=$(mktemp -d "$DIR/.install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
fail() { printf '%s\n' "$*" >&2; exit 1; }
digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1"
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 < "$1"
  else openssl dgst -sha256 -r < "$1"; fi
}
check() {
  actual=$(digest "$1") || fail 'Install sha256sum, shasum or OpenSSL for download verification.'
  [ "${actual%% *}" = "$2" ] || fail "Checksum mismatch for ${1##*/}. Nothing from this archive was run. Download the installer and archive again."
}
fetch() {
  curl -q --proto '=https' --proto-redir '=https' --fail --silent --show-error --location --max-filesize 268435456 \
    --connect-timeout 20 --max-time 900 --retry 2 --output "$2" "$1" ||
    fail "Could not download $1. Check network access and retry."
}
# A local archive is subject to exactly the same pin. This is also the CI path.
if [ -n "${VIBE_EDIT_ARCHIVE:-}" ]; then
  cp "$VIBE_EDIT_ARCHIVE" "$stage/runtime.tgz"
else
  fetch "https://github.com/paytonbilodeau/vibe-edit/releases/download/$RELEASE/vibe-edit-runtime.tar.gz" "$stage/runtime.tgz"
fi
check "$stage/runtime.tgz" "$ARCHIVE_SHA256"
mkdir "$stage/runtime"
tar -xzf "$stage/runtime.tgz" -C "$stage/runtime"
unset NODE_OPTIONS NODE_PATH PYTHONPATH PYTHONHOME VIRTUAL_ENV VIBE_EDIT_REPO VIBE_EDIT_URL
node_ok() {
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=6?0:1)' >/dev/null 2>&1
}
NODE=$(command -v node || true)
if [ -z "$NODE" ] || ! node_ok "$NODE"; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) target=darwin-arm64; hash=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
    Darwin-x86_64) target=darwin-x64; hash=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    Linux-aarch64|Linux-arm64) target=linux-arm64; hash=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    Linux-x86_64) target=linux-x64; hash=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    *) fail 'Install Node.js 22.6 or later on this platform, then retry.' ;;
  esac
  nodeDir="$DIR/node-v24.24.0-$target"
  NODE="$nodeDir/bin/node"
  [ ! -L "$nodeDir" ] || fail 'Unexpected link in private Node directory.'
  if [ ! -e "$nodeDir" ]; then
    fetch "https://nodejs.org/dist/v24.24.0/node-v24.24.0-$target.tar.gz" "$stage/node.tgz"
    check "$stage/node.tgz" "$hash"
    tar -xzf "$stage/node.tgz" -C "$stage"
    mv "$stage/node-v24.24.0-$target" "$nodeDir"
  fi
  node_ok "$NODE" || fail "Cannot run the private Node.js runtime. Install Node.js 22.6 or later and retry."
fi
"$NODE" "$stage/runtime/scripts/bootstrap.mjs" "$DIR" "$ARCHIVE_SHA256" "$RELEASE" "$@"
