#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BIN_DIR="$HOME/.local/bin"
APP_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons"

mkdir -p "$BIN_DIR" "$APP_DIR" "$ICON_DIR"

cp -a "$REPO_DIR/play-torrent" "$BIN_DIR/play-torrent"
cp -a "$REPO_DIR/play-torrent-worker.mjs" "$BIN_DIR/play-torrent-worker.mjs"
cp -a "$REPO_DIR/play-torrent.desktop" "$APP_DIR/play-torrent.desktop"
cp -a "$REPO_DIR/play-torrent.svg" "$ICON_DIR/play-torrent.svg"

chmod +x "$BIN_DIR/play-torrent" "$BIN_DIR/play-torrent-worker.mjs"
update-desktop-database "$APP_DIR" 2>/dev/null || true

echo "Installed Play Torrent."
