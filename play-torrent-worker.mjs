#!/usr/bin/env node
/**
 * Structured-event worker wrapping the installed WebTorrent library.
 *
 * Policies:
 * - Single active playback (new Play replaces old player).
 * - Playback always has full bandwidth priority while < 100% downloaded.
 * - FIFO sequential download queue (one file downloading at a time).
 * - Download requests never interrupt active playback.
 * - Playback preempts the download queue (paused item stays at front).
 * - Closing player keeps worker alive if downloadQueue is non-empty.
 * - Stop aborts playback and pauses swarm WITHOUT clearing the queue.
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
  try {
    const mod = await import("webtorrent");
    return mod.default || mod;
  } catch {}

  const candidates = [];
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
const META_CACHE_DIR = path.join(CACHE_DIR, ".meta");

const CONFIG_DIR = path.join(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
  "play-torrent"
);
const TRACKERS_CONFIG_PATH = path.join(CONFIG_DIR, "trackers.json");

// Always-on WebTorrent WSS trackers (kept hardcoded so users can't remove them by mistake)
const ALWAYS_ON_WSS_TRACKERS = [
  "wss://tracker.openwebtorrent.com",
  "wss://tracker.webtorrent.dev",
];

// Minimal built-in fallback if trackers.json does not exist yet
const DEFAULT_FALLBACK_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
];

function loadConfiguredTrackers() {
  const out = [];
  let loadedFromFile = false;
  try {
    if (fs.existsSync(TRACKERS_CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(TRACKERS_CONFIG_PATH, "utf8"));
      if (raw && typeof raw === "object") {
        loadedFromFile = true;
        const lists = raw.lists || {};
        for (const entry of Object.values(lists)) {
          if (entry && entry.enabled && Array.isArray(entry.trackers)) {
            for (const tr of entry.trackers) {
              if (typeof tr === "string" && tr.trim()) out.push(tr.trim());
            }
          }
        }
        if (Array.isArray(raw.custom)) {
          for (const tr of raw.custom) {
            if (typeof tr === "string" && tr.trim()) out.push(tr.trim());
          }
        }
      }
    }
  } catch {}
  if (!loadedFromFile) {
    out.push(...DEFAULT_FALLBACK_TRACKERS);
  }
  out.push(...ALWAYS_ON_WSS_TRACKERS);
  return [...new Set(out)];
}

function extractInfoHashAndTrackers(rawTarget) {
  const s = (rawTarget || "").trim();
  const trackers = [];
  let infoHash = null;

  if (/^[0-9a-fA-F]{40}$/.test(s)) {
    infoHash = s.toLowerCase();
  } else if (/^magnet:/i.test(s)) {
    const qIdx = s.indexOf("?");
    if (qIdx !== -1) {
      const params = new URLSearchParams(s.slice(qIdx + 1));
      for (const xt of params.getAll("xt")) {
        const m = /^urn:btih:([0-9a-fA-F]{40})$/i.exec(xt);
        if (m) {
          infoHash = m[1].toLowerCase();
          break;
        }
      }
      for (const tr of params.getAll("tr")) {
        if (tr) trackers.push(tr);
      }
    }
  }
  return { infoHash, trackers };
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

// Scheduler state
let playingIndex = null;
let activeDownloadIndex = null;
let downloadQueue = []; // FIFO array of file indices
let completedIndices = new Set();
let interactedIndices = new Set();
let bodySelectedIndices = new Set();
let candidateIndices = [];
let pausedByUser = false;

let lastSeekRatio = null;
let shuttingDown = false;
let switchingPlayer = false;
let ipcSocketPath = null;
let vlcHttpPort = null;
let vlcHttpPassword = null;
let pendingLaunchFn = null;
let pendingSubTimer = null;
let playSessionId = 0;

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
          clearTimeout(timer);
          sock.end();
          resolve(false);
        }
      });
    } catch {
      resolve(false);
    }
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
            resolve(res.statusCode === 200 && !/Error loading/i.test(body));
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

function allFilePiecesComplete(torrent, file) {
  if (!torrent || !file || !torrent.bitfield || !torrent.pieceLength || !file.length) {
    return false;
  }
  const bf = torrent.bitfield;
  const pieceLen = torrent.pieceLength;
  const startPiece = Math.floor((file.offset || 0) / pieceLen);
  const endPiece = Math.floor(((file.offset || 0) + Math.max(0, file.length - 1)) / pieceLen);
  for (let p = startPiece; p <= endPiece; p++) {
    if (!bf.get(p)) return false;
  }
  return true;
}

function isFileComplete(file, torrent = null) {
  if (!file) return false;
  if (file.length <= 0) return true;
  if (file.downloaded >= file.length || file.progress >= 1) return true;
  return torrent ? allFilePiecesComplete(torrent, file) : false;
}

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
    if (subBase === mainStem || subBase.startsWith(mainStem + ".")) return true;
    if (epCode && subLow.includes(epCode)) return true;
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

function downloadFileToDisk(file, timeoutMs = 120000) {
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

function stopPlayerOnly() {
  switchingPlayer = true;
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
  playingIndex = null;
  setTimeout(() => {
    switchingPlayer = false;
  }, 300).unref();
}

function pauseSwarm(torrent) {
  try {
    if (torrent && typeof torrent.pause === "function") torrent.pause();
  } catch {}
}

function resumeSwarm(torrent) {
  try {
    if (torrent && torrent.paused && typeof torrent.resume === "function") {
      torrent.resume();
    }
  } catch {}
}

function emitQueueState(torrent) {
  const fileProgress = {};
  for (const idx of candidateIndices) {
    const f = torrent.files[idx];
    if (!f) continue;
    fileProgress[idx] = completedIndices.has(idx)
      ? 1
      : f.length > 0
      ? Math.min(1, f.downloaded / f.length)
      : 0;
  }
  emit({
    event: "queue_state",
    playingIndex,
    activeIndex: activeDownloadIndex,
    queue: [...downloadQueue],
    queueMeta: downloadQueue.map((idx) => {
      const f = torrent.files[idx];
      return { index: idx, name: f ? f.name : `#${idx}`, length: f ? f.length : 0 };
    }),
    completed: [...completedIndices],
    interacted: [...interactedIndices],
    paused: pausedByUser,
    fileProgress,
  });
}

function getEdgeRanges(torrent, file) {
  if (!torrent || !file || !torrent.pieceLength || !file.length) return null;
  const pieceLen = torrent.pieceLength;
  const startPiece = Math.floor((file.offset || 0) / pieceLen);
  const endPiece = Math.floor(((file.offset || 0) + Math.max(0, file.length - 1)) / pieceLen);
  const totalPieces = endPiece - startPiece + 1;
  const headCount = Math.min(totalPieces, Math.max(2, Math.ceil(totalPieces * 0.03)));
  const tailCount = Math.min(totalPieces, Math.max(2, Math.ceil(totalPieces * 0.01)));
  const headEnd = Math.min(endPiece, startPiece + headCount - 1);
  const tailStart = Math.max(startPiece, endPiece - tailCount + 1);
  // If edges meet or overlap (tiny file), just select the whole file directly
  if (headEnd + 1 >= tailStart) {
    return { single: true, startPiece, endPiece };
  }
  return { single: false, startPiece, headEnd, tailStart, endPiece };
}

function areEdgesComplete(torrent, file) {
  const ranges = getEdgeRanges(torrent, file);
  if (!ranges || ranges.single) return true;
  const bf = torrent.bitfield;
  if (!bf || typeof bf.get !== "function") return false;
  for (let p = ranges.startPiece; p <= ranges.headEnd; p++) {
    if (!bf.get(p)) return false;
  }
  for (let p = ranges.tailStart; p <= ranges.endPiece; p++) {
    if (!bf.get(p)) return false;
  }
  return true;
}

function selectOnlyFileAndSubs(torrent, file) {
  const matchedSubs = subtitle ? [] : findMatchingSubtitles(torrent, file).slice(0, 8);
  const fileIndex = torrent.files.indexOf(file);
  // Deselect all files FIRST (including video) so no old/adjacent interval interferes
  torrent.files.forEach((f) => {
    if (!matchedSubs.includes(f)) f.deselect();
  });
  matchedSubs.forEach((sf) => sf.select());

  const ranges = getEdgeRanges(torrent, file);
  if (!ranges || ranges.single || areEdgesComplete(torrent, file)) {
    // Tiny file or edges already done: select entire video (rarest-first)
    file.select();
    if (ranges) {
      try {
        torrent.select(ranges.startPiece, ranges.endPiece, 1);
      } catch {}
    }
    if (fileIndex >= 0) bodySelectedIndices.add(fileIndex);
  } else {
    // Stage 1: ONLY select disjoint head (3%) and tail (1%) so WebTorrent's
    // Selections.concatenate() cannot merge them into a single sequential range.
    if (fileIndex >= 0) bodySelectedIndices.delete(fileIndex);
    try {
      torrent.select(ranges.startPiece, ranges.headEnd, 2);
      torrent.select(ranges.tailStart, ranges.endPiece, 2);
    } catch {
      file.select();
    }
  }
  return matchedSubs;
}

function reconcileScheduler(torrent, allowBackgroundSubFetch = true) {
  if (!torrent) return;

  // Refresh completed flags (using bitfield truth as fallback for shared boundary pieces)
  for (const idx of candidateIndices) {
    const f = torrent.files[idx];
    if (f && isFileComplete(f, torrent) && !completedIndices.has(idx)) {
      completedIndices.add(idx);
      emit({ event: "done", name: f.name, index: idx });
    }
  }

  // Stage 2: Once head (3%) + tail (1%) are complete, expand active download to full body
  if (
    !pausedByUser &&
    activeDownloadIndex !== null &&
    !completedIndices.has(activeDownloadIndex) &&
    !bodySelectedIndices.has(activeDownloadIndex)
  ) {
    const af = torrent.files[activeDownloadIndex];
    if (af && areEdgesComplete(torrent, af)) {
      bodySelectedIndices.add(activeDownloadIndex);
      af.select();
      const ranges = getEdgeRanges(torrent, af);
      if (ranges) {
        try {
          torrent.select(ranges.startPiece, ranges.endPiece, 1);
        } catch {}
      }
      emit({ event: "log", message: `Edges ready (head 3% + tail 1%) — fetching body: ${af.name}` });
    }
  }

  // Strip completed items from queue
  downloadQueue = downloadQueue.filter((idx) => !completedIndices.has(idx));

  if (pausedByUser) {
    activeDownloadIndex = null;
    pauseSwarm(torrent);
    emitQueueState(torrent);
    return;
  }

  // Priority:
  // 1. Currently playing file (if not 100% done)
  // 2. Front of FIFO downloadQueue
  let nextIdx = null;
  if (playingIndex !== null && !completedIndices.has(playingIndex)) {
    nextIdx = playingIndex;
  } else if (downloadQueue.length > 0) {
    nextIdx = downloadQueue[0];
  }

  if (nextIdx === null) {
    activeDownloadIndex = null;
    pauseSwarm(torrent);
    emitQueueState(torrent);
    return;
  }

  if (activeDownloadIndex !== nextIdx) {
    const file = torrent.files[nextIdx];
    activeDownloadIndex = nextIdx;
    const matchedSubs = selectOnlyFileAndSubs(torrent, file);
    resumeSwarm(torrent);

    if (playingIndex !== nextIdx) {
      // It's a queue download taking over
      lastSeekRatio = null;
      emit({
        event: "downloading",
        file: file.name,
        index: nextIdx,
        subCount: matchedSubs.length,
      });
      if (allowBackgroundSubFetch && matchedSubs.length > 0) {
        Promise.all(matchedSubs.map((sf) => downloadFileToDisk(sf, 120000))).then((paths) => {
          const ready = paths.filter(Boolean);
          if (ready.length > 0 && activeDownloadIndex === nextIdx) {
            emit({ event: "subtitles", files: ready.map((p) => path.basename(p)) });
          }
        });
      }
    }
  }

  emitQueueState(torrent);
}

async function startPlayback(torrent, index) {
  const file = torrent.files[index];
  if (!file) {
    emit({ event: "error", message: `Invalid file index: ${index}` });
    return;
  }

  // Stop previous player & clear any paused-by-user state
  stopPlayerOnly();
  pausedByUser = false;
  const mySession = ++playSessionId;

  // If this file was waiting in the download queue, remove it so it won't re-queue after playing
  downloadQueue = downloadQueue.filter((i) => i !== index);
  interactedIndices.add(index);
  playingIndex = index;
  lastSeekRatio = 0.0;

  // Force scheduler to prioritize this playback file immediately
  if (!completedIndices.has(index)) {
    activeDownloadIndex = index;
    const matchedSubs = selectOnlyFileAndSubs(torrent, file);
    resumeSwarm(torrent);
    emitQueueState(torrent);

    launchWithSubtitles(torrent, file, index, matchedSubs, mySession);
  } else {
    // Already 100% downloaded on disk! Don't interrupt background download queue!
    const matchedSubs = subtitle ? [] : findMatchingSubtitles(torrent, file).slice(0, 8);
    const localSubs = matchedSubs
      .map((sf) => path.join(CACHE_DIR, sf.path))
      .filter((p) => fs.existsSync(p));
    reconcileScheduler(torrent);
    launchPlayer(file, index, subtitle ? [subtitle] : localSubs, mySession, true);
  }
}

function openVlcUriViaMpris(vlcPid, uri, timeoutMs = 4500) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const candidates = [
      `org.mpris.MediaPlayer2.vlc.instance${vlcPid}`,
      "org.mpris.MediaPlayer2.vlc",
    ];
    const attempt = () => {
      for (const dest of candidates) {
        try {
          execFileSync(
            "gdbus",
            [
              "call",
              "--session",
              "--dest",
              dest,
              "--object-path",
              "/org/mpris/MediaPlayer2",
              "--method",
              "org.mpris.MediaPlayer2.Player.OpenUri",
              uri,
            ],
            { stdio: "ignore", timeout: 1000 }
          );
          resolve(true);
          return;
        } catch {}
      }
      if (Date.now() < deadline) {
        setTimeout(attempt, 180);
      } else {
        resolve(false);
      }
    };
    setTimeout(attempt, 250);
  });
}

function getMimeType(fileName) {
  const ext = path.extname(fileName || "").toLowerCase();
  const map = {
    ".mp4": "video/mp4",
    ".m4v": "video/x-m4v",
    ".mkv": "video/x-matroska",
    ".webm": "video/webm",
    ".avi": "video/x-msvideo",
    ".mov": "video/quicktime",
    ".ts": "video/mp2t",
    ".wmv": "video/x-ms-wmv",
  };
  return map[ext] || "application/octet-stream";
}

function launchPlayer(file, index, subPaths, mySession, fromLocal = false, needsLiveSubHttp = false) {
  if (mySession !== playSessionId) return;
  clearPendingLaunch();

  const contentType = getMimeType(file.name);

  server = http.createServer((req, res) => {
    const total = file.length;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      const start = m && m[1] ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      if (total > 0 && playingIndex === index) {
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
        "Content-Type": contentType,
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
        "Content-Type": contentType,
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
    if (mySession !== playSessionId) {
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
    if (player === "vlc" && needsLiveSubHttp) {
      try {
        vlcHttpPort = await pickFreePort();
        vlcHttpPassword = crypto.randomBytes(12).toString("hex");
      } catch {
        vlcHttpPort = null;
        vlcHttpPassword = null;
      }
    }

    if (subPaths.length > 0 && !subtitle) {
      emit({ event: "subtitles", files: subPaths.map((p) => path.basename(p)) });
    }

    emit({
      event: "playing",
      file: file.name,
      index,
      player,
      url,
      fromLocal,
    });

    let args;
    if (player === "mpv") {
      args = ["--really-quiet", "--loop=no", `--input-ipc-server=${ipcSocketPath}`];
      for (const sp of subPaths) args.push(`--sub-file=${sp}`);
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
      // Do NOT pass url on CLI: launching VLC bare lets it emit MPRIS CanPlay: true
      // before playback starts, fixing KDE Connect's greyed-out Play/Pause button.
    }

    const bin = player === "mpv" ? "mpv" : "vlc";
    let useMprisOpenUri = false;
    if (player === "vlc") {
      try {
        execFileSync("which", ["gdbus"], { stdio: "ignore" });
        useMprisOpenUri = true;
      } catch {
        args.push(url);
      }
    }

    const proc = spawn(bin, args, { stdio: "ignore" });
    playerProc = proc;
    if (useMprisOpenUri) {
      openVlcUriViaMpris(proc.pid, url).then((ok) => {
        if (!ok && playerProc === proc) {
          emit({
            event: "status",
            message: "Could not send stream URL to VLC via MPRIS — check VLC D-Bus setting.",
          });
        }
      });
    }
    proc.on("error", (err) => {
      emit({ event: "error", message: `Failed to launch ${bin}: ${err.message}` });
    });
    proc.on("exit", () => {
      if (switchingPlayer || playerProc !== proc) return;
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
      playingIndex = null;
      lastSeekRatio = null;
      emit({ event: "player_closed", player });
      // Keep worker alive if there are queued downloads!
      reconcileScheduler(activeTorrent);
    });
  });
}

function launchWithSubtitles(torrent, file, index, matchedSubs, mySession) {
  if (subtitle) {
    launchPlayer(file, index, [subtitle], mySession);
    return;
  }
  if (matchedSubs.length === 0) {
    launchPlayer(file, index, [], mySession);
    return;
  }

  let launched = false;
  let injectedCount = 0;
  const readySubPaths = [];

  const doLaunch = (subs, needHttp = false) => {
    if (launched || mySession !== playSessionId) return;
    launched = true;
    launchPlayer(file, index, subs, mySession, false, needHttp);
  };

  emit({
    event: "status",
    message: `Loading ${matchedSubs.length} subtitle${matchedSubs.length === 1 ? "" : "s"}…`,
  });

  pendingLaunchFn = () => doLaunch([], true);
  pendingSubTimer = setTimeout(() => {
    if (!launched && mySession === playSessionId) {
      emit({ event: "subtitle_timeout", count: matchedSubs.length });
    }
  }, 8000);

  const subPromises = matchedSubs.map((sf, idx) =>
    downloadFileToDisk(sf, 120000).then(async (subPath) => {
      if (!subPath || mySession !== playSessionId) return;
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
          emit({ event: "subtitle_added_live", file: path.basename(subPath), player });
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
    if (!launched && mySession === playSessionId) {
      doLaunch(readySubPaths.filter(Boolean), false);
    }
  });
}

function enqueueDownload(torrent, index) {
  const file = torrent.files[index];
  if (!file) {
    emit({ event: "error", message: `Invalid file index: ${index}` });
    return;
  }
  if (isFileComplete(file)) {
    completedIndices.add(index);
    emit({ event: "status", message: `Already downloaded: ${file.name}` });
    emitQueueState(torrent);
    return;
  }
  // If already queued while paused by Stop, resume the queue immediately
  if (playingIndex === index || downloadQueue.includes(index)) {
    if (pausedByUser) {
      pausedByUser = false;
      reconcileScheduler(torrent);
    } else {
      emitQueueState(torrent);
    }
    return;
  }

  pausedByUser = false;
  interactedIndices.add(index);
  downloadQueue.push(index);
  const pos = downloadQueue.length;
  emit({
    event: "queued",
    file: file.name,
    index,
    position: pos,
  });
  reconcileScheduler(torrent);
}

function stopAllPreserveQueue(torrent) {
  pausedByUser = true;
  stopPlayerOnly();
  activeDownloadIndex = null;
  if (torrent) {
    torrent.files.forEach((f) => f.deselect());
    pauseSwarm(torrent);
    emitQueueState(torrent);
  }
  emit({ event: "all_paused" });
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (statsTimer) clearInterval(statsTimer);
  stopPlayerOnly();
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
    if (cmd.stop_all) {
      stopAllPreserveQueue(activeTorrent);
      return;
    }
    if (cmd.resume_queue && activeTorrent) {
      pausedByUser = false;
      reconcileScheduler(activeTorrent);
      return;
    }
    if (cmd.queue_clear && activeTorrent) {
      downloadQueue = [];
      emit({ event: "status", message: "Download queue cleared." });
      reconcileScheduler(activeTorrent);
      return;
    }
    if (typeof cmd.queue_remove === "number" && activeTorrent) {
      const idx = cmd.queue_remove;
      downloadQueue = downloadQueue.filter((i) => i !== idx);
      reconcileScheduler(activeTorrent);
      return;
    }
    if (typeof cmd.queue_move === "number" && typeof cmd.dir === "number" && activeTorrent) {
      const pos = downloadQueue.indexOf(cmd.queue_move);
      const nextPos = pos + (cmd.dir < 0 ? -1 : 1);
      if (pos !== -1 && nextPos >= 0 && nextPos < downloadQueue.length) {
        const tmp = downloadQueue[nextPos];
        downloadQueue[nextPos] = downloadQueue[pos];
        downloadQueue[pos] = tmp;
        reconcileScheduler(activeTorrent);
      }
      return;
    }
    if (typeof cmd.select === "number" && activeTorrent) {
      if (cmd.play === false) {
        enqueueDownload(activeTorrent, cmd.select);
      } else {
        startPlayback(activeTorrent, cmd.select);
      }
    }
  } catch {}
});

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(META_CACHE_DIR, { recursive: true });

let addSource = target;
const { infoHash: hintHash, trackers: magnetTrackers } = extractInfoHashAndTrackers(target);
const configuredTrackers = loadConfiguredTrackers();
const mergedTrackers = [...new Set([...magnetTrackers, ...configuredTrackers])];
const addOpts = { path: CACHE_DIR, announce: mergedTrackers };
let usedMetaCache = false;
const seenTrackerWarnings = new Set();

if (hintHash) {
  const metaPath = path.join(META_CACHE_DIR, `${hintHash}.torrent`);
  if (fs.existsSync(metaPath)) {
    try {
      addSource = fs.readFileSync(metaPath);
      usedMetaCache = true;
      emit({ event: "status", message: "Loaded metadata from cache." });
    } catch {}
  }
}

if (!usedMetaCache) {
  emit({ event: "status", message: "Fetching torrent metadata…" });
}

if (client.dht) {
  client.dht.once("ready", () => {
    emit({ event: "log", message: "DHT ready." });
  });
  client.dht.on("error", (err) => {
    emit({ event: "log", message: `DHT warning: ${err?.message || String(err)}` });
  });
}

client.add(addSource, addOpts, (torrent) => {
  activeTorrent = torrent;
  torrent.files.forEach((f) => f.deselect());
  emit({
    event: "log",
    message: `Announcing to ${Array.isArray(torrent.announce) ? torrent.announce.length : mergedTrackers.length} trackers.`,
  });
  torrent.on("warning", (err) => {
    const msg = (err?.message || String(err)).trim();
    if (!msg || seenTrackerWarnings.has(msg) || seenTrackerWarnings.size >= 5) return;
    seenTrackerWarnings.add(msg);
    emit({ event: "log", message: `Tracker/peer warning: ${msg.slice(0, 120)}` });
  });

  // Persist immutable .torrent metadata for instant future loads
  if (!usedMetaCache && torrent.infoHash && torrent.torrentFile) {
    try {
      const savePath = path.join(META_CACHE_DIR, `${torrent.infoHash.toLowerCase()}.torrent`);
      fs.writeFileSync(savePath, torrent.torrentFile);
    } catch {}
  }

  const videoExts = new Set([".mp4", ".mkv", ".avi", ".mov", ".webm", ".m4v", ".ts", ".wmv"]);
  const indexed = torrent.files.map((f, index) => ({ file: f, index }));
  const videoFiles = indexed.filter(({ file }) =>
    videoExts.has(path.extname(file.name).toLowerCase())
  );
  const candidates = videoFiles.length ? videoFiles : indexed;
  candidateIndices = candidates.map((c) => c.index);

  // Pre-mark already-completed files from cache
  for (const { file, index } of candidates) {
    if (isFileComplete(file)) completedIndices.add(index);
  }

  emit({
    event: "ready",
    name: torrent.name,
    total: torrent.length,
    infoHash: torrent.infoHash,
  });

  pauseSwarm(torrent);

  emit({
    event: "files",
    files: candidates.map(({ file, index }) => ({
      index,
      path: file.path,
      length: file.length,
    })),
  });
  emitQueueState(torrent);

function computeFileSwarmHealth(torrent, file) {
  const wires = torrent.wires || [];
  if (!file || !torrent.pieceLength || !file.length) {
    return { seeders: 0, leechers: 0, availability: 0, peerInfo: new Map() };
  }
  const pieceLen = torrent.pieceLength;
  const startPiece = Math.floor((file.offset || 0) / pieceLen);
  const endPiece = Math.floor(((file.offset || 0) + Math.max(0, file.length - 1)) / pieceLen);
  const totalPieces = Math.max(1, endPiece - startPiece + 1);
  const localBf = torrent.bitfield;

  // Track which pieces exist across local client + all connected peers
  const covered = new Uint8Array(totalPieces);
  let coveredCount = 0;
  if (localBf && typeof localBf.get === "function") {
    for (let i = 0; i < totalPieces; i++) {
      if (localBf.get(startPiece + i)) {
        covered[i] = 1;
        coveredCount++;
      }
    }
  }

  let seeders = 0;
  let leechers = 0;
  let hasWebSeed = false;
  const peerInfo = new Map();

  for (const w of wires) {
    const wType = (w.type || "").toLowerCase();
    if (wType === "webseed") {
      hasWebSeed = true;
      seeders++;
      peerInfo.set(w, { role: "S", peerPct: 100 });
      continue;
    }

    const pp = w.peerPieces;
    let have = 0;
    if (pp && typeof pp.get === "function") {
      for (let i = 0; i < totalPieces; i++) {
        if (pp.get(startPiece + i)) {
          have++;
          if (!covered[i]) {
            covered[i] = 1;
            coveredCount++;
          }
        }
      }
    }
    const pct = Math.round((have / totalPieces) * 100);
    if (have >= totalPieces) {
      seeders++;
      peerInfo.set(w, { role: "S", peerPct: 100 });
    } else {
      leechers++;
      peerInfo.set(w, { role: "L", peerPct: pct });
    }
  }

  const availability = hasWebSeed
    ? 100
    : Math.round((coveredCount / totalPieces) * 1000) / 10;

  return { seeders, leechers, availability, peerInfo };
}

  statsTimer = setInterval(() => {
    reconcileScheduler(torrent);

    const displayIdx =
      activeDownloadIndex !== null ? activeDownloadIndex : playingIndex;
    const targetFile = displayIdx !== null ? torrent.files[displayIdx] : null;
    const total = targetFile ? targetFile.length : 0;
    const downloaded = targetFile ? targetFile.downloaded : 0;
    const progress =
      displayIdx !== null && completedIndices.has(displayIdx)
        ? 1
        : total > 0
        ? Math.min(1, downloaded / total)
        : 0;
    const isActive = activeDownloadIndex !== null && !pausedByUser;

    const health = isActive && targetFile
      ? computeFileSwarmHealth(torrent, targetFile)
      : { seeders: 0, leechers: 0, availability: displayIdx !== null && completedIndices.has(displayIdx) ? 100 : 0, peerInfo: new Map() };

    const peersList = !isActive
      ? []
      : (torrent.wires || []).slice(0, 50).map((w) => {
          const info = health.peerInfo.get(w) || { role: "L", peerPct: 0 };
          return {
            type: (w.type || "peer").toUpperCase(),
            role: info.role,
            peerPct: info.peerPct,
            addr: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort || 0}` : "webseed",
            downloaded: w.downloaded || 0,
            down: typeof w.downloadSpeed === "function" ? w.downloadSpeed() : 0,
            up: typeof w.uploadSpeed === "function" ? w.uploadSpeed() : 0,
          };
        });

    const isComplete = displayIdx !== null && completedIndices.has(displayIdx);
    const pieceMap =
      targetFile === null
        ? []
        : isComplete
        ? [1]
        : computePieceMap(torrent, targetFile, 160);

    emit({
      event: "stats",
      progress,
      down: isActive ? torrent.downloadSpeed : 0,
      up: isActive ? torrent.uploadSpeed : 0,
      peers: isActive ? torrent.numPeers : 0,
      seeders: health.seeders,
      leechers: health.leechers,
      availability: isComplete ? 100 : health.availability,
      downloaded,
      total,
      wireCount: isActive ? (torrent.wires || []).length : 0,
      peerList: peersList,
      pieceMap,
      seekPos: isComplete || displayIdx !== playingIndex ? null : lastSeekRatio,
    });
  }, 1000);
});
