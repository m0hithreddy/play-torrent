#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="symlink"
if [[ "${1:-}" == "--copy" ]]; then
  MODE="copy"
fi

BIN_DIR="$HOME/.local/bin"
APP_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons"

mkdir -p "$BIN_DIR" "$APP_DIR" "$ICON_DIR"

place_file() {
  local src="$1"
  local dst="$2"
  rm -f "$dst"
  if [[ "$MODE" == "symlink" ]]; then
    ln -s "$src" "$dst"
  else
    cp -a "$src" "$dst"
  fi
}

place_file "$REPO_DIR/play-torrent" "$BIN_DIR/play-torrent"
place_file "$REPO_DIR/play-torrent-worker.mjs" "$BIN_DIR/play-torrent-worker.mjs"
place_file "$REPO_DIR/play-torrent.desktop" "$APP_DIR/play-torrent.desktop"
place_file "$REPO_DIR/play-torrent.svg" "$ICON_DIR/play-torrent.svg"

chmod +x "$REPO_DIR/play-torrent" "$REPO_DIR/play-torrent-worker.mjs"
update-desktop-database "$APP_DIR" 2>/dev/null || true

echo "Installed Play Torrent ($MODE mode)."
