#!/usr/bin/env node
/**
 * Structured-event worker wrapping the installed WebTorrent library.
 * - Emits one JSON object per line on stdout (no ANSI/TUI redraws).
 * - For multi-video torrents, waits for {"select": <index>} on stdin.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

async function loadWebTorrent() {
  // 1. Direct ESM resolution (local node_modules or NODE_PATH)
  try {
    const mod = await import("webtorrent");
    return mod.default || mod;
  } catch {}

  const candidates = [];

  // 2. Global npm prefix
  try {
    const globalRoot = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (globalRoot) {
      candidates.push(
        path.join(globalRoot, "webtorrent", "index.js"),
        path.join(globalRoot, "webtorrent-cli", "node_modules", "webtorrent", "index.js")
      );
    }
  } catch {}

  // 3. Fallback: scan ~/.nvm versions (newest first)
  const nvmDir = path.join(os.homedir(), ".nvm", "versions", "node");
  if (fs.existsSync(nvmDir)) {
    const versions = fs.readdirSync(nvmDir).sort().reverse();
    for (const ver of versions) {
      const base = path.join(nvmDir, ver, "lib", "node_modules");
      candidates.push(
        path.join(base, "webtorrent", "index.js"),
        path.join(base, "webtorrent-cli", "node_modules", "webtorrent", "index.js")
      );
    }
  }

  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const mod = await import(pathToFileURL(file).href);
      return mod.default || mod;
    }
  }

  throw new Error(
    "Could not locate the 'webtorrent' library. Install webtorrent or webtorrent-cli globally."
  );
}

const [, , target, player = "vlc", subtitle = "", uploadLimitArg = ""] = process.argv;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

if (!target) {
  emit({ event: "error", message: "No torrent target provided." });
  process.exit(1);
}

let WebTorrent;
try {
  WebTorrent = await loadWebTorrent();
} catch (err) {
  emit({ event: "error", message: err?.message || String(err) });
  process.exit(1);
}

const uploadLimit =
  uploadLimitArg && /^\d+$/.test(uploadLimitArg)
    ? parseInt(uploadLimitArg, 10) * 1024
    : -1;

const client = new WebTorrent({ uploadLimit });

let server = null;
let playerProc = null;
let statsTimer = null;
let activeTorrent = null;
let activeFile = null;
let completedFile = null;
let waitingForSelection = false;
let shuttingDown = false;
let switchingFile = false;

function stopPlaybackOnly() {
  switchingFile = true;
  if (playerProc && !playerProc.killed) {
    try {
      playerProc.kill("SIGTERM");
    } catch {}
  }
  playerProc = null;
  if (server) {
    try {
      server.close();
    } catch {}
    server = null;
  }
  setTimeout(() => {
    switchingFile = false;
  }, 300).unref();
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (statsTimer) clearInterval(statsTimer);
  try {
    if (playerProc && !playerProc.killed) playerProc.kill("SIGTERM");
  } catch {}
  try {
    if (server) server.close();
  } catch {}
  client.destroy(() => {
    emit({ event: "stopped" });
    process.exit(code);
  });
  setTimeout(() => process.exit(code), 1500).unref();
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

client.on("error", (err) => {
  emit({ event: "error", message: err?.message || String(err) });
  shutdown(1);
});

function startStreaming(torrent, file) {
  stopPlaybackOnly();

  waitingForSelection = false;
  completedFile = null;

  // Resume swarm if previously paused (waiting for selection or previous file finished)
  if (torrent.paused && typeof torrent.resume === "function") {
    torrent.resume();
  }

  // Select only the chosen file so bandwidth stays focused on it
  torrent.files.forEach((f) => {
    if (f === file) f.select();
    else f.deselect();
  });
  activeFile = file;

  server = http.createServer((req, res) => {
    const total = file.length;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m && m[1] ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": "application/octet-stream",
      });
      const stream = file.createReadStream({ start, end });
      stream.on("error", () => {});
      res.on("error", () => {});
      stream.pipe(res);
      req.on("close", () => stream.destroy());
    } else {
      res.writeHead(200, {
        "Accept-Ranges": "bytes",
        "Content-Length": total,
        "Content-Type": "application/octet-stream",
      });
      const stream = file.createReadStream();
      stream.on("error", () => {});
      res.on("error", () => {});
      stream.pipe(res);
      req.on("close", () => stream.destroy());
    }
  });

  const thisServer = server;
  thisServer.listen(0, "127.0.0.1", () => {
    const { port } = thisServer.address();
    const url = `http://127.0.0.1:${port}/${encodeURIComponent(file.name)}`;

    emit({
      event: "playing",
      file: file.name,
      player,
      url,
    });

    const args =
      player === "mpv"
        ? ["--really-quiet", "--loop=no", ...(subtitle ? [`--sub-file=${subtitle}`] : []), url]
        : ["--play-and-exit", "--quiet", ...(subtitle ? [`--sub-file=${subtitle}`] : []), url];

    const bin = player === "mpv" ? "mpv" : "vlc";
    const proc = spawn(bin, args, { stdio: "ignore" });
    playerProc = proc;
    proc.on("error", (err) => {
      emit({ event: "error", message: `Failed to launch ${bin}: ${err.message}` });
      shutdown(1);
    });
    proc.on("exit", () => {
      if (switchingFile || playerProc !== proc) return;
      emit({ event: "player_closed", player });
      shutdown(0);
    });
  });
}

// Listen for selection commands from the GTK app
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed || !activeTorrent) return;
  try {
    const cmd = JSON.parse(trimmed);
    if (typeof cmd.select === "number") {
      const file = activeTorrent.files[cmd.select];
      if (file) {
        startStreaming(activeTorrent, file);
      } else {
        emit({ event: "error", message: `Invalid file index: ${cmd.select}` });
      }
    }
  } catch {}
});

emit({ event: "status", message: "Fetching torrent metadata…" });

const outDir = "/tmp/webtorrent";
fs.mkdirSync(outDir, { recursive: true });

client.add(target, { path: outDir }, (torrent) => {
  activeTorrent = torrent;

  // Deselect everything first so multi-file torrents don't download unwanted data
  torrent.files.forEach((f) => f.deselect());

  emit({
    event: "ready",
    name: torrent.name,
    total: torrent.length,
    infoHash: torrent.infoHash,
  });

  const videoExts = new Set([".mp4", ".mkv", ".avi", ".mov", ".webm", ".m4v", ".ts", ".wmv"]);
  const indexed = torrent.files.map((f, index) => ({ file: f, index }));
  const videoFiles = indexed.filter(({ file }) =>
    videoExts.has(path.extname(file.name).toLowerCase())
  );
  const candidates = videoFiles.length ? videoFiles : indexed;

  statsTimer = setInterval(() => {
    const targetFile = activeFile;
    const total = targetFile ? targetFile.length : torrent.length;
    const downloaded = targetFile ? targetFile.downloaded : torrent.downloaded;
    const progress = total > 0 ? Math.min(1, downloaded / total) : torrent.progress;
    const isFileDone =
      targetFile && total > 0 && (downloaded >= total || targetFile.progress >= 1);

    if (isFileDone && targetFile !== completedFile) {
      completedFile = targetFile;
      try {
        if (typeof torrent.pause === "function") torrent.pause();
      } catch {}
      emit({ event: "done", name: targetFile.name });
    }

    const pausedNow =
      waitingForSelection || Boolean(completedFile && completedFile === targetFile);
    const peersList = pausedNow
      ? []
      : (torrent.wires || []).slice(0, 50).map((w) => ({
          type: (w.type || "peer").toUpperCase(),
          addr: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort || 0}` : "webseed",
          downloaded: w.downloaded || 0,
          down: typeof w.downloadSpeed === "function" ? w.downloadSpeed() : 0,
          up: typeof w.uploadSpeed === "function" ? w.uploadSpeed() : 0,
        }));

    emit({
      event: "stats",
      progress: completedFile && completedFile === targetFile ? 1 : progress,
      down: pausedNow ? 0 : torrent.downloadSpeed,
      up: pausedNow ? 0 : torrent.uploadSpeed,
      peers: pausedNow ? 0 : torrent.numPeers,
      downloaded,
      total,
      wireCount: pausedNow ? 0 : (torrent.wires || []).length,
      peerList: peersList,
    });
  }, 1000);

  torrent.on("done", () => {
    const doneTarget = activeFile || torrent;
    if (activeFile && completedFile === activeFile) return;
    completedFile = activeFile;
    try {
      if (typeof torrent.pause === "function") torrent.pause();
    } catch {}
    emit({ event: "done", name: doneTarget.name });
  });

  if (candidates.length === 1) {
    startStreaming(torrent, candidates[0].file);
  } else {
    waitingForSelection = true;
    try {
      if (typeof torrent.pause === "function") torrent.pause();
    } catch {}
    emit({
      event: "files",
      files: candidates.map(({ file, index }) => ({
        index,
        path: file.path,
        length: file.length,
      })),
    });
  }
});
