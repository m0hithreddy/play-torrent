# Play Torrent

A lightweight native GTK 4 desktop app for streaming torrents and magnet links directly into **VLC** or **mpv** using `webtorrent`.

## Features
- Drag-and-drop `.torrent` files or paste `magnet:` links
- Registers in the GNOME app launcher and as an handler for `.torrent` / `magnet:`
- Multi-video torrents show an inline directory tree — nothing downloads until you select a file
- Automatic swarm pause when idle (awaiting selection) or once the active video hits 100%
- Structured JSON worker (no ANSI scraping / flickering)
- Progress bar, fixed-width speed/peer stats, collapsible timestamped Log and live Peers table
- Responsive layout: compact 1-column stack, auto-expanding Log/Peers when maximized, and 2-column bottom split (`Files` | `Log` + `Peers`) on wide screens with multi-file torrents
- Optional subtitle file (`.srt`, `.vtt`, `.ass`) and upload speed cap (kB/s)

## Requirements
- Linux with Python 3, GTK 4 (`python3-gi`), and `vlc` or `mpv`
- Node.js + `webtorrent-cli` installed (currently resolved from nvm path in `play-torrent` and `play-torrent-worker.mjs`)

## Files
- `play-torrent` — GTK 4 GUI application
- `play-torrent-worker.mjs` — WebTorrent Node worker emitting JSON events on stdout
- `play-torrent.desktop` — GNOME launcher entry and MIME handler
- `play-torrent.svg` — Application icon
- `install.sh` — Installs into `~/.local/` via symlinks (default) or `--copy`

## Install
```bash
./install.sh          # symlink mode (live edits apply immediately)
./install.sh --copy   # copy mode (standalone files in ~/.local/)
```
