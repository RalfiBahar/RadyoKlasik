const { spawn } = require("child_process");
const { createHash } = require("crypto");
const path = require("path");
const { Op } = require("sequelize");
const { sequelize, Track } = require("../models");
const { TRACKS_DIR } = require("../config/storage");
const logger = require("../logger");

// Hash a deterministic PCM stream. The WAV header retains rate and channel
// layout. Ignore source metadata and cover art. Never buffer the decoded song.
function audioHash(file) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(process.env.FFMPEG_PATH || "ffmpeg", [
      // Remuxing an MP3 can add a Xing header with encoder-delay hints.
      // Decode the same samples even if only the trim metadata changed.
      "-nostdin", "-v", "error", "-xerror", "-threads", "1",
      "-flags2", "+skip_manual", "-i", file,
      "-map", "0:a:0", "-map_metadata", "-1", "-c:a", "pcm_s32le",
      "-fflags", "+bitexact", "-f", "wav", "pipe:1",
    ], { stdio: ["ignore", "pipe", "ignore"] });
    const digest = createHash("sha256");
    let bytes = 0;
    ffmpeg.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      digest.update(chunk);
    });
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      if (code !== 0 || bytes <= 68) return reject(new Error("Cannot decode audio for duplicate detection"));
      resolve(digest.digest("hex"));
    });
  });
}

// Process the old library one song at a time without delaying playout. Only
// uploads need to wait for this scan. Missing files are retried on restart.
let indexing;
function indexLibrary() {
  if (!indexing) {
    indexing = backfill().catch((err) => {
      indexing = undefined;
      throw err;
    });
  }
  return indexing;
}

async function backfill() {
  const tracks = await Track.findAll({
    where: { audioHash: null }, attributes: ["id", "filePath"], raw: true,
  });
  let skipped = 0;
  for (const track of tracks) {
    let digest;
    try {
      digest = await audioHash(path.join(TRACKS_DIR, path.basename(track.filePath)));
    } catch (err) {
      skipped++;
      logger.warn("Audio index skipped unreadable track", { id: track.id, error: err.message });
      continue;
    }
    await Track.update({ audioHash: digest }, {
      where: { id: track.id, audioHash: null }, silent: true,
    });
  }
  if (tracks.length) logger.info("Audio index complete", { indexed: tracks.length - skipped, skipped });
}

// A transaction-scoped lock serializes only uploads of the same sound. Two
// DJs can still upload different songs concurrently. Old duplicates stay valid.
async function insertOnce(fileHash, digest, create) {
  await indexLibrary();
  return sequelize.transaction(async (transaction) => {
    await sequelize.query("SELECT pg_advisory_xact_lock(hashtext(:digest))", {
      replacements: { digest }, transaction,
    });
    const match = await Track.findOne({
      where: { [Op.or]: [{ fileHash }, { audioHash: digest }] },
      order: [["createdAt", "ASC"], ["id", "ASC"]], transaction,
    });
    if (match) return { skipped: true, track: match };
    return { skipped: false, track: await create(transaction) };
  });
}

module.exports = { audioHash, indexLibrary, insertOnce };
