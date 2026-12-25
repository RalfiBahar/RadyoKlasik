const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const NodeID3 = require("node-id3");
const md5 = require("md5");
const { RECORDINGS_DIR, THUMBNAILS_DIR } = require("../config/appData");
const logger = require("../logger");

// The programme recorder (one at a time), shared by the legacy /recording
// routes (EJS admin dashboard) and the panel's /api/v1/recordings. It runs
// record.js against our own Icecast mix; when it finishes, the MP3 is tagged
// (ID3 + artwork) and a Recording row is created — the past programmes the
// website and mobile app list.

const MAX_HOURS = Number(process.env.RECORDING_MAX_HOURS || 6);

function recordStreamUrl() {
  if (process.env.RECORD_STREAM_URL) return process.env.RECORD_STREAM_URL;
  const host = process.env.ICECAST_HOST || "icecast";
  const port = process.env.ICECAST_PORT || 8000;
  return `http://${host}:${port}/stream`;
}

// Synchronous so the file size recorded afterwards includes the embedded
// artwork (the async variant made the archive under-report sizes).
function addMetadata(filePath, title, artist, album, artworkPath) {
  logger.info("Adding metadata to file", { filePath, artworkPath });
  const result = NodeID3.write({ title, artist, album, APIC: artworkPath }, filePath);
  if (result instanceof Error) logger.error("Error writing ID3 tags:", result);
}

// Newest artwork in the thumbnails folder (the legacy default).
function newestArtwork() {
  const files = fs
    .readdirSync(THUMBNAILS_DIR)
    .filter((f) => fs.lstatSync(path.join(THUMBNAILS_DIR, f)).isFile());
  files.sort(
    (a, b) =>
      fs.statSync(path.join(THUMBNAILS_DIR, b)).mtime.getTime() -
      fs.statSync(path.join(THUMBNAILS_DIR, a)).mtime.getTime()
  );
  return files[0] || null;
}

function legacyArtist(date = new Date()) {
  return `Bant Yayini (${date.toLocaleDateString("en-GB").replace(/\//g, ".")})`;
}

let current = null; // { proc, startedAt, title, artist, artwork, startedBy }
let lastResult = null; // { ok, recordingId?, error?, at }
let maxTimer = null;

function broadcast() {
  try {
    require("../ws/studioSocket").broadcast("recorder:state", status());
  } catch (_) {
    // no WS in tests
  }
}

function isRecording() {
  return !!current;
}

function status() {
  return {
    recording: !!current,
    startedAt: current ? current.startedAt.toISOString() : null,
    elapsedSec: current ? Math.floor((Date.now() - current.startedAt) / 1000) : 0,
    title: current ? current.title : null,
    artist: current ? current.artist : null,
    artwork: current ? current.artwork : null,
    startedBy: current ? current.startedBy : null,
    scheduled: current?.scheduled || null,
    maxHours: MAX_HOURS,
    last: lastResult,
  };
}

// Start recording. Throws { code: "BUSY" } if one is already running.
function start({ title, artist, album = "", artwork, startedBy = null, scheduled = null, scheduledStart, onInterrupted } = {}) {
  if (current) {
    const err = new Error("Recording already in progress");
    err.code = "BUSY";
    throw err;
  }
  const startedAt = new Date();
  const proc = spawn("node", [path.join(__dirname, "..", "record.js"), recordStreamUrl()], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  current = {
    proc,
    startedAt,
    title: title || "Morning Delight",
    artist: artist || legacyArtist(startedAt),
    album,
    artwork: artwork || null,
    startedBy,
    scheduled,
  };
  const job = current;
  const programmes = require("./analytics/programmes");
  const planned = scheduled && scheduledStart ? programmes.occurrence(scheduled.slotId, scheduledStart) : null;
  const airingId = planned && !programmes.activeId()?.startsWith(planned)
    ? planned : programmes.activeId() || require("./liveSession").micAiring();

  proc.on("message", async (message) => {
    if (message.status === "finished") {
      try {
        const filePath = message.filePath;
        const fileName = path.basename(filePath);
        const artworkFile = job.artwork || newestArtwork();
        const artworkPath = artworkFile ? path.join(THUMBNAILS_DIR, artworkFile) : undefined;
        addMetadata(filePath, job.title, job.artist, job.album, artworkPath);
        const { Recording } = require("../models");
        const rec = await Recording.create({
          // Legacy id scheme (md5 of the file path), kept for compatibility.
          id: md5(filePath),
          filename: fileName,
          stream: `recording/recordings/${fileName}`,
          title: job.title,
          artist: job.artist,
          album: job.album,
          artwork: artworkFile ? `static/assets/thumbnails/${artworkFile}` : null,
          duration: Math.floor(message.duration),
          size: fs.statSync(filePath).size / (1024 * 1024),
          play_count: 0,
          airingId: airingId || null,
          date: new Date(),
        });
        lastResult = { ok: true, recordingId: rec.id, title: rec.title, at: new Date().toISOString() };
        logger.info("Recording processed and saved", { id: rec.id, fileName });
        // Upload to R2 in the background when RECORDINGS_STORAGE=r2; it stays
        // playable from disk until then (and if the upload fails).
        require("./recordingStorage")
          .afterRecorded(rec)
          .then(broadcast)
          .catch((err) => logger.error("Recording upload failed", { error: String(err) }));
      } catch (err) {
        lastResult = { ok: false, error: String(err), at: new Date().toISOString() };
        logger.error("Recording save failed", { error: String(err) });
      }
      broadcast();
    } else if (message.status === "error") {
      lastResult = { ok: false, error: message.error, at: new Date().toISOString() };
      logger.error("Recording process encountered an error", { error: message.error });
    }
  });

  proc.on("error", (err) => {
    lastResult = { ok: false, error: err.message, at: new Date().toISOString() };
    logger.error("Recording process failed", { error: err.message });
  });
  proc.on("close", async () => {
    // A previous recording can finish saving after the next one started.
    if (current === job) {
      current = null;
      clearTimeout(maxTimer);
      // stop() detaches the job first. Only an unexpected worker exit
      // (e.g. Icecast was still starting) should allow another attempt.
      try {
        await onInterrupted?.();
      } catch (err) {
        logger.error("Could not rearm interrupted recording", { error: String(err) });
      }
    }
    broadcast();
  });

  armStop(job);

  logger.info("Recording started", { title: current.title, startedBy });
  broadcast();
  return status();
}

// A scheduled stop survives a missed scheduler tick or a database outage.
// Always retain the recorder's safety limit, including after a slot edit.
function armStop(job) {
  const limit = job.startedAt.getTime() + MAX_HOURS * 3600000;
  const until = job.scheduled ? Math.min(limit, Date.parse(job.scheduled.endsAt)) : limit;
  clearTimeout(maxTimer);
  maxTimer = setTimeout(() => {
    if (current === job) stop();
  }, Math.max(0, until - Date.now()));
  maxTimer.unref?.();
}

function adjustScheduledEnd(endsAt) {
  if (!current?.scheduled || current.scheduled.endsAt === endsAt) return;
  current.scheduled.endsAt = endsAt;
  armStop(current);
  broadcast();
}

// Ask record.js to stop; the file is finalized + saved asynchronously.
function stop() {
  if (!current) {
    const err = new Error("No recording in progress");
    err.code = "IDLE";
    throw err;
  }
  if (current.proc.connected) current.proc.send("stop", err => {
    if (err) logger.warn("Recording process already closed", { error: err.message });
  });
  current = null; // matches the legacy route: idle as soon as stop is sent
  clearTimeout(maxTimer);
  broadcast();
  return status();
}

module.exports = {
  start,
  stop,
  status,
  isRecording,
  adjustScheduledEnd,
  recordStreamUrl,
  addMetadata,
  RECORDINGS_DIR,
  THUMBNAILS_DIR,
};
