#!/usr/bin/env node
/**
 * Structured-event worker wrapping the installed WebTorrent library.
 * - Emits one JSON object per line on stdout (no ANSI/TUI redraws).
 * - For multi-video torrents, waits for {"select": <index>} on stdin.
 */
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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

const CACHE_DIR = path.join(
  process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  "play-torrent"
);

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
let ipcSocketPath = null;
let vlcHttpPort = null;
let vlcHttpPassword = null;
let lastSeekRatio = null;
let pendingLaunchFn = null;
let pendingSubTimer = null;
let streamSessionId = 0;

function computePieceMap(torrent, file, buckets = 160) {
  if (!torrent || !file || !torrent.bitfield || !torrent.pieceLength || !file.length) {
    return null;
  }
  const bf = torrent.bitfield;
  const pieceLen = torrent.pieceLength;
  const startPiece = Math.floor((file.offset || 0) / pieceLen);
  const endPiece = Math.floor(((file.offset || 0) + Math.max(0, file.length - 1)) / pieceLen);
  const totalPieces = Math.max(1, endPiece - startPiece + 1);
  const count = Math.min(buckets, totalPieces);
  const out = new Array(count);

  for (let i = 0; i < count; i++) {
    const p0 = startPiece + Math.floor((i * totalPieces) / count);
    const p1 = startPiece + Math.floor(((i + 1) * totalPieces) / count);
    const end = Math.max(p0 + 1, p1);
    let have = 0;
    for (let p = p0; p < end; p++) {
      if (bf.get(p)) have++;
    }
    out[i] = Math.round((have / (end - p0)) * 100) / 100;
  }
  return out;
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const tmp = net.createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const { port } = tmp.address();
      tmp.close(() => resolve(port));
    });
    tmp.on("error", reject);
  });
}

function injectVlcSubtitleHttp(port, password, subPath) {
  return new Promise((resolve) => {
    if (!port || !password) {
      resolve(false);
      return;
    }
    try {
      const val = encodeURIComponent(pathToFileURL(subPath).href);
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: `/requests/status.xml?command=addsubtitle&val=${val}`,
          auth: `:${password}`,
          timeout: 3000,
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => {
            const ok = res.statusCode === 200 && !/Error loading/i.test(body);
            resolve(ok);
          });
        }
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    } catch {
      resolve(false);
    }
  });
}

function cleanupIpcSocket() {
  if (ipcSocketPath) {
    try {
      fs.unlinkSync(ipcSocketPath);
    } catch {}
    ipcSocketPath = null;
  }
}

function clearPendingLaunch() {
  if (pendingSubTimer) {
    clearTimeout(pendingSubTimer);
    pendingSubTimer = null;
  }
  pendingLaunchFn = null;
}

function injectSubtitleLive(sockPath, playerName, subPath, selectTrack = true) {
  return new Promise((resolve) => {
    if (!sockPath || !fs.existsSync(sockPath)) {
      resolve(false);
      return;
    }
    try {
      const sock = net.createConnection(sockPath);
      const timer = setTimeout(() => {
        try {
          sock.destroy();
        } catch {}
        resolve(false);
      }, 2000);
      sock.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      sock.on("connect", () => {
        if (playerName === "mpv") {
          const payload = JSON.stringify({
            command: ["sub-add", subPath, selectTrack ? "select" : "auto"],
          });
          sock.write(payload + "\n", () => {
            clearTimeout(timer);
            sock.end();
            resolve(true);
          });
        } else {
          // VLC unix RC interface
          sock.write(`addsubtitle ${subPath}\n`, () => {
            clearTimeout(timer);
            setTimeout(() => {
              try {
                sock.end();
              } catch {}
              resolve(true);
            }, 150);
          });
        }
      });
    } catch {
      resolve(false);
    }
  });
}

function stopPlaybackOnly() {
  switchingFile = true;
  clearPendingLaunch();
  if (playerProc && !playerProc.killed) {
    try {
      playerProc.kill("SIGTERM");
    } catch {}
  }
  playerProc = null;
  vlcHttpPort = null;
  vlcHttpPassword = null;
  cleanupIpcSocket();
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
  clearPendingLaunch();
  if (statsTimer) clearInterval(statsTimer);
  try {
    if (playerProc && !playerProc.killed) playerProc.kill("SIGTERM");
  } catch {}
  cleanupIpcSocket();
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

function findMatchingSubtitles(torrent, mainFile) {
  const subExts = new Set([".srt", ".vtt", ".ass", ".sub"]);
  const allSubs = torrent.files.filter((f) =>
    subExts.has(path.extname(f.name).toLowerCase())
  );
  if (!allSubs.length) return [];

  const mainDir = path.dirname(mainFile.path.replace(/\\/g, "/"));
  const mainStem = path
    .basename(mainFile.name, path.extname(mainFile.name))
    .toLowerCase();
  const epMatch = mainStem.match(/s\d{1,2}e\d{1,2}/i);
  const epCode = epMatch ? epMatch[0].toLowerCase() : null;

  const matched = allSubs.filter((sub) => {
    const normSub = sub.path.replace(/\\/g, "/");
    const subDir = path.dirname(normSub);
    const subLow = normSub.toLowerCase();
    const subBase = path.basename(sub.name, path.extname(sub.name)).toLowerCase();

    // Exact or prefix stem match (e.g. Movie.en.srt or Show.S01E01.eng.srt)
    if (subBase === mainStem || subBase.startsWith(mainStem + ".")) return true;
    // Episode-code match for season packs (e.g. Subs/Show.S01E01/English.srt)
    if (epCode && subLow.includes(epCode)) return true;
    // Same folder or direct Subs/Subtitles subfolder (only reliable when single-video or named generally)
    if (
      subDir === mainDir ||
      subDir === path.posix.join(mainDir, "Subs") ||
      subDir === path.posix.join(mainDir, "Subtitles") ||
      subDir === path.posix.join(mainDir, "subs") ||
      subDir === path.posix.join(mainDir, "subtitles")
    ) {
      return !epCode;
    }
    return false;
  });

  // Sort English first (preferring non-SDH/forced when possible), then alphabetically
  const score = (f) => {
    const s = f.path.toLowerCase();
    const isEng = /(^|[^a-z])(en|eng|english)([^a-z]|$)/.test(s);
    const isExtra = /(sdh|forced|cc|commentary)/.test(s);
    if (isEng && !isExtra) return 0;
    if (isEng) return 1;
    return 2;
  };

  return matched.sort((a, b) => score(a) - score(b) || a.path.localeCompare(b.path));
}

function downloadFileToDisk(file, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const outPath = path.join(CACHE_DIR, file.path);
    const done = (ok) => {
      clearTimeout(timer);
      resolve(ok && fs.existsSync(outPath) ? outPath : null);
    };
    const timer = setTimeout(() => done(false), timeoutMs);

    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const ws = fs.createWriteStream(outPath);
      const rs = file.createReadStream();
      rs.on("error", () => done(false));
      ws.on("error", () => done(false));
      ws.on("finish", () => done(true));
      rs.pipe(ws);
    } catch {
      done(false);
    }
  });
}

async function startStreaming(torrent, file, shouldPlay = true) {
  stopPlaybackOnly();
  const mySession = ++streamSessionId;

  waitingForSelection = false;
  completedFile = null;
  lastSeekRatio = shouldPlay ? 0.0 : null;

  // Resume swarm if previously paused (waiting for selection or previous file finished)
  if (torrent.paused && typeof torrent.resume === "function") {
    torrent.resume();
  }

  // Match sidecar subtitle files inside the torrent (skipped if user chose a manual subtitle)
  const matchedSubs = subtitle ? [] : findMatchingSubtitles(torrent, file).slice(0, 8);
  const selectedSet = new Set([file, ...matchedSubs]);

  // Select only the chosen video + its matched subtitles
  torrent.files.forEach((f) => {
    if (selectedSet.has(f)) f.select();
    else f.deselect();
  });
  activeFile = file;

  // Download-only mode: no HTTP server, no player launch; pauses automatically at 100%
  if (!shouldPlay) {
    emit({
      event: "downloading",
      file: file.name,
      subCount: matchedSubs.length,
    });
    if (matchedSubs.length > 0) {
      Promise.all(matchedSubs.map((sf) => downloadFileToDisk(sf, 120000))).then((paths) => {
        const ready = paths.filter(Boolean);
        if (ready.length > 0 && mySession === streamSessionId) {
          emit({
            event: "subtitles",
            files: ready.map((p) => path.basename(p)),
          });
        }
      });
    }
    return;
  }

  let launched = false;
  let injectedCount = 0;
  const readySubPaths = [];

  const launchPlayer = (subPaths) => {
    if (launched || mySession !== streamSessionId) return;
    launched = true;
    clearPendingLaunch();

    server = http.createServer((req, res) => {
      const total = file.length;
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        const start = m && m[1] ? parseInt(m[1], 10) : 0;
        const end = m && m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
        if (total > 0) {
          lastSeekRatio = Math.max(0, Math.min(1, start / total));
        }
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
    thisServer.listen(0, "127.0.0.1", async () => {
      if (mySession !== streamSessionId) {
        try {
          thisServer.close();
        } catch {}
        return;
      }
      const { port } = thisServer.address();
      const url = `http://127.0.0.1:${port}/${encodeURIComponent(file.name)}`;

      cleanupIpcSocket();
      ipcSocketPath = path.join(os.tmpdir(), `play-torrent-${player}-${process.pid}.sock`);

      vlcHttpPort = null;
      vlcHttpPassword = null;
      if (player === "vlc") {
        try {
          vlcHttpPort = await pickFreePort();
          vlcHttpPassword = crypto.randomBytes(12).toString("hex");
        } catch {
          vlcHttpPort = null;
          vlcHttpPassword = null;
        }
      }

      if (subPaths.length > 0 && !subtitle) {
        emit({
          event: "subtitles",
          files: subPaths.map((p) => path.basename(p)),
        });
      }

      emit({
        event: "playing",
        file: file.name,
        player,
        url,
      });

      let args;
      if (player === "mpv") {
        args = [
          "--really-quiet",
          "--loop=no",
          `--input-ipc-server=${ipcSocketPath}`,
        ];
        for (const sp of subPaths) {
          args.push(`--sub-file=${sp}`);
        }
        args.push(url);
      } else {
        args = ["--play-and-exit", "--quiet"];
        if (vlcHttpPort && vlcHttpPassword) {
          args.push(
            "--extraintf",
            "http",
            "--http-host",
            "127.0.0.1",
            "--http-port",
            String(vlcHttpPort),
            "--http-password",
            vlcHttpPassword
          );
        }
        if (subPaths.length > 0) {
          args.push(`--sub-file=${subPaths[0]}`);
          if (subPaths.length > 1) {
            const extras = subPaths.slice(1).map((sp) => pathToFileURL(sp).href).join("#");
            args.push(`--input-slave=${extras}`);
          }
        }
        args.push(url);
      }

      const bin = player === "mpv" ? "mpv" : "vlc";
      const proc = spawn(bin, args, { stdio: "ignore" });
      playerProc = proc;
      proc.on("error", (err) => {
        emit({ event: "error", message: `Failed to launch ${bin}: ${err.message}` });
        shutdown(1);
      });
      proc.on("exit", () => {
        if (switchingFile || playerProc !== proc) return;
        cleanupIpcSocket();
        emit({ event: "player_closed", player });
        shutdown(0);
      });
    });
  };

  if (subtitle) {
    launchPlayer([subtitle]);
    return;
  }

  if (matchedSubs.length === 0) {
    launchPlayer([]);
    return;
  }

  // Sidecar subtitles found: fetch them in background with generous timeout (120s).
  // After 8s, show manual "Launch without subtitles" button instead of auto-skipping.
  emit({
    event: "status",
    message: `Loading ${matchedSubs.length} subtitle${matchedSubs.length === 1 ? "" : "s"}…`,
  });

  pendingLaunchFn = () => launchPlayer([]);
  pendingSubTimer = setTimeout(() => {
    if (!launched && mySession === streamSessionId) {
      emit({
        event: "subtitle_timeout",
        count: matchedSubs.length,
      });
    }
  }, 8000);

  const subPromises = matchedSubs.map((sf, idx) =>
    downloadFileToDisk(sf, 120000).then(async (subPath) => {
      if (!subPath || mySession !== streamSessionId) return;
      readySubPaths[idx] = subPath;
      if (launched) {
        let ok = false;
        if (player === "mpv" && ipcSocketPath) {
          const selectNow = injectedCount === 0 && readySubPaths.filter(Boolean).length === 1;
          ok = await injectSubtitleLive(ipcSocketPath, player, subPath, selectNow);
        } else if (player === "vlc" && vlcHttpPort && vlcHttpPassword) {
          ok = await injectVlcSubtitleHttp(vlcHttpPort, vlcHttpPassword, subPath);
        }
        if (ok) {
          injectedCount += 1;
          emit({
            event: "subtitle_added_live",
            file: path.basename(subPath),
            player,
          });
        } else {
          emit({
            event: "status",
            message: `Subtitle ready: ${subPath} (add manually if player didn't pick it up)`,
          });
        }
      }
    })
  );

  Promise.all(subPromises).then(() => {
    if (!launched && mySession === streamSessionId) {
      launchPlayer(readySubPaths.filter(Boolean));
    }
  });
}

// Listen for selection / launch commands from the GTK app
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const cmd = JSON.parse(trimmed);
    if (cmd.launch_now && pendingLaunchFn) {
      pendingLaunchFn();
      return;
    }
    if (typeof cmd.select === "number" && activeTorrent) {
      const file = activeTorrent.files[cmd.select];
      if (file) {
        const shouldPlay = cmd.play !== false;
        startStreaming(activeTorrent, file, shouldPlay);
      } else {
        emit({ event: "error", message: `Invalid file index: ${cmd.select}` });
      }
    }
  } catch {}
});

emit({ event: "status", message: "Fetching torrent metadata…" });

const outDir = CACHE_DIR;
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

    const isComplete = Boolean(completedFile && completedFile === targetFile);
    const pieceMap = isComplete
      ? [1]
      : computePieceMap(torrent, targetFile, 160);

    emit({
      event: "stats",
      progress: isComplete ? 1 : progress,
      down: pausedNow ? 0 : torrent.downloadSpeed,
      up: pausedNow ? 0 : torrent.uploadSpeed,
      peers: pausedNow ? 0 : torrent.numPeers,
      downloaded,
      total,
      wireCount: pausedNow ? 0 : (torrent.wires || []).length,
      peerList: peersList,
      pieceMap,
      seekPos: isComplete ? null : lastSeekRatio,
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
});
