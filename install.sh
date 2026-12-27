#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MISSING=()

# 1. Python 3
if ! command -v python3 >/dev/null 2>&1; then
  MISSING+=("python3 (e.g. sudo apt install python3)")
fi

# 2. GTK 4 + PyGObject bindings
if command -v python3 >/dev/null 2>&1; then
  if ! python3 -c "import gi; gi.require_version('Gtk', '4.0'); from gi.repository import Gtk" >/dev/null 2>&1; then
    MISSING+=("GTK 4 Python bindings (e.g. sudo apt install python3-gi gir1.2-gtk-4.0)")
  fi
fi

# 3. Node.js >= 18 (prefer ~/.nvm over outdated system node)
NODE_BIN=""
check_node_ver() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local major
  major="$("$bin" -p "process.versions.node.split('.')[0]" 2>/dev/null || true)"
  [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 18 ))
}

for candidate in $(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -r); do
  if check_node_ver "$candidate"; then
    NODE_BIN="$candidate"
    break
  fi
done
if [[ -z "$NODE_BIN" ]] && command -v node >/dev/null 2>&1; then
  if check_node_ver "$(command -v node)"; then
    NODE_BIN="$(command -v node)"
  fi
fi
if [[ -z "$NODE_BIN" ]]; then
  MISSING+=("Node.js >= 18 (https://nodejs.org or nvm)")
fi

# 4. webtorrent library (via webtorrent or webtorrent-cli)
FOUND_WEBTORRENT=0
if [[ -n "$NODE_BIN" ]]; then
  NODE_DIR="$(dirname "$NODE_BIN")"
  if [[ -x "$NODE_DIR/npm" ]]; then
    GLOBAL_ROOT="$("$NODE_DIR/npm" root -g 2>/dev/null || true)"
    if [[ -n "$GLOBAL_ROOT" ]] && { [[ -f "$GLOBAL_ROOT/webtorrent/index.js" ]] || [[ -f "$GLOBAL_ROOT/webtorrent-cli/node_modules/webtorrent/index.js" ]]; }; then
      FOUND_WEBTORRENT=1
    fi
  fi
  if [[ "$FOUND_WEBTORRENT" -eq 0 ]]; then
    for candidate in \
      "$HOME"/.nvm/versions/node/*/lib/node_modules/webtorrent/index.js \
      "$HOME"/.nvm/versions/node/*/lib/node_modules/webtorrent-cli/node_modules/webtorrent/index.js; do
      if [[ -f "$candidate" ]]; then
        FOUND_WEBTORRENT=1
        break
      fi
    done
  fi
fi
if [[ "$FOUND_WEBTORRENT" -eq 0 ]]; then
  MISSING+=("webtorrent-cli (e.g. npm install -g webtorrent-cli)")
fi

# 5. Media player (VLC or mpv)
if ! command -v vlc >/dev/null 2>&1 && ! command -v mpv >/dev/null 2>&1; then
  MISSING+=("VLC or mpv (e.g. sudo apt install vlc  # or mpv)")
fi

if [[ "${#MISSING[@]}" -gt 0 ]]; then
  echo "Warning: missing required dependencies for Play Torrent:" >&2
  for dep in "${MISSING[@]}"; do
    echo "  - $dep" >&2
  done
  echo >&2
  echo "Please install the missing dependencies above and re-run ./install.sh." >&2
  exit 1
fi

BIN_DIR="$HOME/.local/bin"
APP_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons"

mkdir -p "$BIN_DIR" "$APP_DIR" "$ICON_DIR"

cp -a "$REPO_DIR/play-torrent" "$BIN_DIR/play-torrent"
cp -a "$REPO_DIR/play-torrent-worker.mjs" "$BIN_DIR/play-torrent-worker.mjs"
cp -a "$REPO_DIR/play-torrent.svg" "$ICON_DIR/play-torrent.svg"

# Substitute __HOME__ placeholder with the current user's home directory
sed "s|__HOME__|$HOME|g" "$REPO_DIR/play-torrent.desktop" > "$APP_DIR/play-torrent.desktop"

chmod +x "$BIN_DIR/play-torrent" "$BIN_DIR/play-torrent-worker.mjs"
update-desktop-database "$APP_DIR" 2>/dev/null || true

cat <<'EOF'
Installed Play Torrent successfully.

Optional tip — Custom DNS (AdGuard DNS):
  If your ISP filters tracker domains or you want ad-blocking DNS, you can
  configure AdGuard DNS via NetworkManager (usually no sudo needed):

  1. Find your active connection name:
     nmcli -t -f NAME,TYPE,DEVICE connection show --active

  2. Set AdGuard DNS (replace "Wired connection 1" with your connection name):
     nmcli connection modify "Wired connection 1" ipv4.dns "94.140.14.14 94.140.15.15" ipv4.ignore-auto-dns yes
     nmcli connection up "Wired connection 1"
     resolvectl flush-caches

  3. Revert back to automatic DHCP DNS anytime:
     nmcli connection modify "Wired connection 1" ipv4.dns "" ipv4.ignore-auto-dns no
     nmcli connection up "Wired connection 1"
EOF
