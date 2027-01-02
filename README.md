# Play Torrent

A lightweight native **GTK 4** desktop app for streaming and downloading torrents and magnet links directly into **VLC** or **mpv** using `webtorrent`.

![Play Torrent streaming Big Buck Bunny in VLC](docs/screenshots/01-streaming-vlc.png)

## Features
- **Unified `Load` flow** — drag-and-drop a `.torrent` file, paste a `magnet:` link, or open links straight from your browser. Every torrent fetches metadata, pauses the swarm immediately, and shows its full directory tree before downloading a single byte.
- **Metadata caching** — immutable `.torrent` metadata is cached in `~/.cache/play-torrent/.meta/` by infohash for instant repeat loads.
- **FIFO sequential download queue** — queue multiple files (`Download`), promote/demote/remove/clear them in the **`Queue (N)`** panel, with active playback always getting full bandwidth priority.
- **Play-ready edge-first downloads** — downloads the **first 3%** and **last 1%** of each file first (disjoint Stage 1 selection so opening frames and MP4 `moov` index land up front), then automatically expands to fetch the remaining body in Stage 2.
- **Real-time piece-map progress bar** — shows downloaded, partial, missing, and seek/stream positions (`ⓘ` colored legend popover).
- **Live per-file swarm health** — tracks Seeders, Leechers, and combined availability (`% avail`) for the **selected file only** (not just the whole torrent), with per-peer `S`/`L` completion tags in the Peers table.
- **Built-in `Trackers` manager** — toggle **`ngosang/trackerslist (best)`** (auto-refreshes every 24h via an exact in-app timer while open, no cron/daemon) with read-only preview and add/remove custom trackers.
- **Auto sidecar subtitles** — detects `.srt` / `.vtt` / `.ass` / `.sub` files (English default, multi-language supported), offers a manual **Launch without subtitles** button on slow fetches, and hot-injects late subtitles live (mpv IPC / VLC HTTP).
- **Top-level `Cache` manager** — live tab size (`Cache (2.4 GB)`), grouped by torrent name with nested folder tree, accurate partial % from allocated disk blocks, direct local play (`▶` or double-click), per-file delete, per-torrent full wipe (including `.meta`), and `Clear All`.
- **Responsive light UI** — compact 1-column stack normally, auto-expanding Log/Peers when maximized, 50/50 split (`Files` | `Queue` + `Log` + `Peers`) on wide screens.
- **KDE Connect / MPRIS friendly** — launches VLC bare and sends the stream URL via `OpenUri` so Play/Pause stays in sync.
- **Smart Stop / Resume** — `Stop` pauses playback and swarm while preserving your queue, turning into `Resume` until cleared.
- **GNOME integration** — registers in the app launcher and as a handler for `.torrent` files and `magnet:` links.

## Screenshots

### Open magnet links directly from your browser
![Open Play Torrent dialog from Chrome](docs/screenshots/02-browser-open.png)

### Multi-file tree, sequential download queue & live peers
![Multi-file directory tree with sequential Queue and live Peers](docs/screenshots/03-multi-file-queue.png)

### Top-level Cache manager
![Cache manager with accordions, progress bars, and direct local playback](docs/screenshots/04-cache-manager.png)

### Trackers manager
![Trackers tab with ngosang daily auto-refresh and custom trackers](docs/screenshots/05-trackers-manager.png)

## Requirements
- Linux with **Python 3** (stdlib only) and **GTK 4** (`python3-gi`, `gir1.2-gtk-4.0`)
- **Node.js ≥ 18** + **`webtorrent`** (or `webtorrent-cli`) installed globally (resolved dynamically from `PATH`, `npm root -g`, or `~/.nvm`)
- **VLC** and/or **mpv**
- Optional: `desktop-file-utils` (`update-desktop-database`) and `gdbus` (for VLC MPRIS `OpenUri` support)

## Install
`install.sh` verifies all required dependencies first, copies files into `~/.local/`, and refreshes your desktop database (no `sudo` required):

```bash
./install.sh
```

> **Note:** On Ubuntu/Debian, installing `webtorrent-cli` with `npm` may hit a broken `ip-set` preinstall script (`only-allow pnpm`). If so:
> ```bash
> npm install -g webtorrent-cli --ignore-scripts
> cd "$(npm root -g)/webtorrent-cli/node_modules/node-datachannel" && npm run install
> ```

## Uninstall
```bash
rm -f ~/.local/bin/play-torrent ~/.local/bin/play-torrent-worker.mjs \
      ~/.local/share/applications/play-torrent.desktop \
      ~/.local/share/icons/play-torrent.svg
update-desktop-database ~/.local/share/applications 2>/dev/null || true
# Optional: remove downloaded cache and metadata
rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/play-torrent"
```

## Files
- `play-torrent` — GTK 4 GUI application
- `play-torrent-worker.mjs` — WebTorrent Node worker emitting structured JSON events
- `play-torrent.desktop` — GNOME launcher entry and MIME handler template
- `play-torrent.svg` — Application icon
- `install.sh` — Dependency checker and user-space installer

## Contributing & Support
This is a personal project built primarily for my own workflow, so GitHub Issues are disabled. I'll mainly be working on fixes and enhancements that matter to my own use case.

You are very welcome to **fork** this repository and customize, improve, or maintain your own version under the [MIT License](LICENSE).

## License
[MIT](LICENSE)
