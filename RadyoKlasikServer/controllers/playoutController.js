const { Track, PlayHistory } = require("../models");
const path = require("node:path");
const { TRACKS_DIR, MEDIA_DIR } = require("../config/storage");
const rotation = require("../services/rotation");
const scheduler = require("../services/scheduler");
const nowPlaying = require("../services/nowPlaying");
const autopilot = require("../services/autopilot");
const queueSync = require("../services/queueSync");
const liveSession = require("../services/liveSession");
const icecastStatus = require("../services/icecastStatus");
const liquidsoap = require("../services/liquidsoapClient");
const { replaygainToLinear, annotateUri } = require("../services/playoutUri");
const logger = require("../logger");

const PLAY_SOURCES = ["autodj", "live", "request"];

// GET /api/v1/playout/next  (internal; called by Liquidsoap request.dynamic)
// Returns a single `annotate:` URI (text/plain) for the next track, or 404 +
// empty body when the library is empty OR autopilot is off (Liquidsoap then
// uses its fallback: queued items, else the emergency playlist).
exports.next = async (req, res) => {
  try {
    if (!autopilot.isEnabled()) {
      logger.info("playout/next: autopilot off, no rotation");
      return res.status(404).type("text/plain").send("");
    }
    const attributes = [
      "id",
      "title",
      "artist",
      "album",
      "type",
      "filePath",
      "duration",
      "replaygain",
    ];
    // Phase 7: the schedule decides the pool (a scheduled playlist or the
    // whole library); break cadence comes from station settings.
    const pools = await scheduler.rotationPools(attributes);

    const { item, kind } = rotation.takeNext(pools);
    if (!item) {
      logger.warn("playout/next: empty rotation (no tracks in library)");
      return res.status(404).type("text/plain").send("");
    }

    logger.info("playout/next selected", {
      id: item.id,
      kind,
      title: item.title,
    });
    return res.type("text/plain").send(annotateUri(item));
  } catch (err) {
    logger.error("playout/next failed", { error: String(err) });
    return res.status(500).type("text/plain").send("");
  }
};

// POST /api/v1/playout/metadata  (internal; called by Liquidsoap on_track)
// Caches now-playing and records a PlayHistory row for the track change.
exports.metadata = async (req, res) => {
  try {
    const body = req.body || {};
    const source = PLAY_SOURCES.includes(body.source) ? body.source : "autodj";
    const title = body.title || null;
    const artist = body.artist || null;
    const album = body.album || null;

    // Resolve the track (for artwork + a valid FK) when an id round-tripped.
    let trackId = body.track_id || body.trackId || null;
    let thumb = null;
    if (trackId) {
      const track = await Track.findByPk(trackId);
      if (track) {
        thumb = track.artworkPath ? `/media/${track.artworkPath}` : null;
      } else {
        trackId = null; // unknown id — avoid an FK violation on PlayHistory
      }
    }

    // While a live DJ is on air, the public now-playing reflects the LIVE show,
    // not the music bed playing underneath (voice-over) — so don't let an
    // autodj/request on_track clobber it. We still record PlayHistory for the
    // underlying track (analytics / track reports).
    let np = nowPlaying.get();
    if (liveSession.isOnAir() && source !== "live") {
      // Hold the public now-playing on the live show, but remember the music
      // bed track so a live drop can restore it instantly (Phase 4 failback).
      nowPlaying.setShadow({ title, artist, album, thumb, source, trackId });
    } else {
      np = nowPlaying.set({ title, artist, album, thumb, source, trackId });
    }

    if (source === "autodj" && trackId) rotation.markAired(trackId);
    require("../services/monitoring/metrics").trackChanges.inc({ source });

    await PlayHistory.create({ trackId, source, startedAt: new Date() });
    if (trackId) {
      Track.increment("playCount", { where: { id: trackId } }).catch((err) =>
        logger.warn("playCount increment failed", { error: String(err) })
      );
    }

    // Phase 3: advance the queue mirror. Demote the previously-playing queued
    // item to "done" and, if this track is a queued item (queue_item_id round-
    // tripped through Liquidsoap), flip it to "playing", then push the fresh
    // queue state to studio WS clients.
    const queueItemId = body.queue_item_id || body.queueItemId || null;
    try {
      await queueSync.markStarted(queueItemId);
      await queueSync.broadcastUpdate();
    } catch (err) {
      logger.warn("queue markStarted failed", { error: String(err) });
    }

    logger.info("nowplaying updated", { title, artist, source });
    return res.json({ ok: true, nowPlaying: np });
  } catch (err) {
    logger.error("playout/metadata failed", { error: String(err) });
    return res.status(500).json({ error: String(err) });
  }
};

// POST /api/v1/playout/harbor  (internal; called by Liquidsoap on_connect /
// on_disconnect of the live input.harbor). The authoritative signal that the
// live mic SOURCE is actually flowing, so the API can flip onAir, drive the
// live now-playing, and schedule auto-failback on disconnect.
exports.harbor = async (req, res) => {
  try {
    const event = (req.body && req.body.event) || null;
    if (event === "connect") {
      const state = await liveSession.onHarborConnected();
      return res.json({ ok: true, state });
    }
    if (event === "disconnect") {
      const state = liveSession.onHarborDisconnected();
      return res.json({ ok: true, state });
    }
    return res.status(400).json({ error: "event must be connect|disconnect" });
  } catch (err) {
    logger.error("playout/harbor failed", { error: String(err) });
    return res.status(500).json({ error: String(err) });
  }
};

// POST /api/v1/playout/airstate  (internal; called by Liquidsoap blank.detect)
// { silent: boolean } — true when the music bed has gone to genuine dead air
// (autopilot off + empty queue), false when audio resumes. Clears/restores the
// now-playing cache so the studio deck and public player empty on real silence.
// Ignored while a live DJ is on air: the public now-playing then reflects the
// live show, and the (muted) music bed underneath is not "off air".
exports.airstate = async (req, res) => {
  try {
    const silent = !!(req.body && req.body.silent);
    if (silent && liveSession.isOnAir()) {
      return res.json({ ok: true, ignored: "live on air" });
    }
    nowPlaying.setSilent(silent);
    try {
      await queueSync.broadcastUpdate();
    } catch (err) {
      logger.warn("airstate broadcast failed", { error: String(err) });
    }
    logger.info("playout/airstate", { silent });
    return res.json({ ok: true, silent });
  } catch (err) {
    logger.error("playout/airstate failed", { error: String(err) });
    return res.status(500).json({ error: String(err) });
  }
};

// GET /playout/nowplaying  (public; consumed by the web + mobile players)
// Exact shape the frontend expects: { album, artist, title, thumb }.
exports.nowplaying = async (req, res) => {
  let np = nowPlaying.get();
  if (!np) {
    try {
      np = await icecastStatus.recoverNowPlaying();
    } catch (err) {
      logger.warn("nowplaying recovery failed", { error: String(err) });
    }
  }
  return res.json({
    album: np ? np.album : null,
    artist: np ? np.artist : null,
    title: np ? np.title : null,
    thumb: np ? absoluteMediaUrl(req, np.thumb) : null,
  });
};

// Listener apps live on other origins (Vercel web, mobile), so a relative
// `/media/...` artwork path must be made absolute against the API's public URL.
function absoluteMediaUrl(req, thumb) {
  if (!thumb || !thumb.startsWith("/")) return thumb || null;
  const base =
    process.env.PUBLIC_API_URL ||
    `${req.get("x-forwarded-proto") || req.protocol}://${req.get("host")}`;
  return `${base.replace(/\/$/, "")}${thumb}`;
}

// GET /api/v1/playout/status  (operator; JWT-protected)
exports.status = async (req, res) => {
  let np = nowPlaying.get();
  if (!np) {
    try {
      np = await icecastStatus.recoverNowPlaying();
    } catch (err) {
      logger.warn("status nowplaying recovery failed", { error: String(err) });
    }
  }
  let listeners = null;
  try {
    // Icecast mounts + HLS clients (Phase 9).
    listeners = await require("../services/analytics/collector").liveListeners();
  } catch (_) {
    listeners = null;
  }

  return res.json({
    source: np ? np.source : "autodj",
    listeners,
    uptime: Math.floor(process.uptime()),
    currentTrack: np
      ? {
          title: np.title,
          artist: np.artist,
          album: np.album,
          trackId: np.trackId,
          startedAt: np.startedAt,
        }
      : null,
    autopilot: autopilot.isEnabled(),
  });
};

// The public metadata may be a live show. Only the mixer knows the music
// position, including pauses, seeks and two consecutive plays of one file.
async function sendDeck(res, command) {
  res.set("Cache-Control", "no-store");
  try {
    const reply = await liquidsoap.command(command);
    if (reply === "stale" || reply === "transition") {
      return res.status(409).json({
        error: reply === "stale" ? "The track changed. Try again." : "Wait for the crossfade to finish.",
      });
    }
    if (reply === "unavailable") {
      return res.status(422).json({ error: "That position is unavailable on this track." });
    }
    const deck = JSON.parse(reply);
    if (deck.active === false) return res.json(null);
    if (!deck.trackId || !Number.isSafeInteger(deck.key) || !Number.isFinite(deck.position)) {
      throw new Error("Invalid mixer response");
    }
    let song = nowPlaying.getMusic();
    if (song?.trackId !== deck.trackId) {
      // Recover artwork and title during API restarts or a metadata race.
      const track = await Track.findByPk(deck.trackId);
      song = track && {
        title: track.title, artist: track.artist, album: track.album,
        thumb: track.artworkPath ? `/media/${track.artworkPath}` : null,
      };
    }
    return res.json({ ...song, ...deck });
  } catch (err) {
    logger.warn("Music deck unavailable", { error: String(err) });
    return res.status(502).json({ error: "The music deck is unavailable." });
  }
}

exports.deck = (req, res) =>
  sendDeck(res, req.user.role === "guest" ? "deck.status" : "deck.status operator");

exports.controlDeck = (req, res) => {
  const { key, action, position } = req.body || {};
  if (!Number.isSafeInteger(key) || key <= 0 || !["pause", "resume", "seek"].includes(action)) {
    return res.status(400).json({ error: "A current play key and a deck action are required." });
  }
  const seek = action === "seek";
  if (seek && (!Number.isFinite(position) || position < 0)) {
    return res.status(400).json({ error: "A position in seconds is required." });
  }
  return sendDeck(res, `deck.control ${key} ${action}${seek ? " " + position.toFixed(3) : ""}`);
};

// Only accept a library id. Never forward client-provided URIs or titles to
// the mixer. A play key protects a later clip from a delayed stop request.
async function soundboard(res, command) {
  res.set("Cache-Control", "no-store");
  try {
    const reply = await liquidsoap.command(command);
    if (reply === "busy") return res.status(409).json({ error: "Another jingle is playing." });
    if (reply === "stale") return res.status(409).json({ error: "The jingle changed. Try again." });
    if (reply === "unavailable") return res.status(422).json({ error: "The jingle file is unavailable." });
    const state = JSON.parse(reply);
    if (state.active === false) return res.json(null);
    if (!state.trackId || !Number.isSafeInteger(state.key)) throw new Error("Invalid soundboard state");
    const track = await Track.findByPk(state.trackId, { attributes: ["title"] });
    return res.json({ ...state, title: track?.title || "Jingle" });
  } catch (err) {
    logger.warn("Soundboard unavailable", { error: String(err) });
    return res.status(502).json({ error: "The soundboard is unavailable." });
  }
}

exports.soundboardStatus = (req, res) => soundboard(res, "soundboard.status");
exports.controlSoundboard = async (req, res) => {
  const { action, key, trackId, volume = 0.8 } = req.body || {};
  try {
    if (liveSession.isActive() && !liveSession.canControl(req.user)) {
      return res.status(403).json({ error: "Another DJ owns the live session." });
    }
    if (action === "stop" && Number.isSafeInteger(key) && key > 0) {
      return soundboard(res, `soundboard.stop ${key}`);
    }
    if (action !== "play" || typeof trackId !== "string" ||
        !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(trackId) ||
        !Number.isFinite(volume) || volume <= 0 || volume > 1) {
      return res.status(400).json({ error: "Select a jingle and a volume between 1% and 100%." });
    }
    const access = await scheduler.liveAccess(req.user);
    if (!access.allowed) return res.status(403).json({ error: access.reason });
    const track = await Track.findByPk(trackId);
    if (!track || track.type !== "jingle") return res.status(404).json({ error: "Jingle not found." });
    const file = path.resolve(MEDIA_DIR, track.filePath);
    if (path.dirname(file) !== path.resolve(TRACKS_DIR) || /\s/.test(file)) {
      return res.status(422).json({ error: "Invalid jingle file." });
    }
    const level = (replaygainToLinear(track.replaygain) * volume).toFixed(4);
    return soundboard(res, `soundboard.play ${track.id} ${level} ${file}`);
  } catch (err) {
    logger.error("Jingle lookup failed", { error: String(err) });
    return res.status(500).json({ error: "Could not load this jingle." });
  }
};

// POST /api/v1/playout/skip  (operator; JWT) — skip the current track on air,
// whatever source (queue / AutoDJ / emergency) is playing.
exports.skip = async (req, res) => {
  try {
    const result = await queueSync.skipCurrent();
    logger.info("playout/skip", { result });
    return res.json({ ok: true });
  } catch (err) {
    logger.error("playout/skip failed", { error: String(err) });
    return res.status(502).json({ ok: false, error: String(err) });
  }
};

// POST /api/v1/playout/autopilot { enabled }  (operator; JWT)
// When disabled, AutoDJ rotation stops feeding the stream (GET /next 404s); the
// queue (and later live) still play, and the emergency failover holds the air
// when both are empty.
exports.autopilot = async (req, res) => {
  const body = req.body || {};
  if (typeof body.enabled !== "boolean") {
    return res.status(400).json({ error: "enabled (boolean) is required" });
  }
  await autopilot.set(body.enabled);
  // Mirror the flag into Liquidsoap so the emergency failover is gated to
  // automation only: OFF => the chain falls through to silence when nothing is
  // queued/live (instead of the emergency playlist). Best-effort.
  try {
    await autopilot.syncToLiquidsoap();
  } catch (err) {
    logger.warn("autopilot liquidsoap sync failed", { error: String(err) });
  }
  // Optionally cut the current AutoDJ track immediately when disabling so the
  // queue/failover takes over without waiting for the track to finish.
  if (!body.enabled && req.body.skipCurrent) {
    try {
      await queueSync.skipCurrent();
    } catch (err) {
      logger.warn("autopilot skip-on-disable failed", { error: String(err) });
    }
  }
  logger.info("playout/autopilot", { enabled: autopilot.isEnabled() });
  return res.json({ autopilot: autopilot.isEnabled() });
};

exports.replaygainToLinear = replaygainToLinear;
exports.annotateUri = annotateUri;

// GET /api/v1/playout/streams — public listening URLs for the panel's monitor
// and the dashboard. STREAM_PUBLIC_BASE wins; otherwise the stream domain is
// derived from the API's own (api.<domain> -> stream.<domain>, which also
// makes http://api.localhost -> http://stream.localhost work locally); last
// resort is PUBLIC_STREAM_URL's base.
exports.streams = (req, res) => {
  let base = process.env.STREAM_PUBLIC_BASE || null;
  if (!base) {
    const host = req.get("host") || "";
    const proto = req.get("x-forwarded-proto") || req.protocol;
    if (/^api\./i.test(host)) base = `${proto}://${host.replace(/^api\./i, "stream.")}`;
  }
  if (!base && process.env.PUBLIC_STREAM_URL) {
    try {
      base = new URL(process.env.PUBLIC_STREAM_URL).origin;
    } catch (_) {
      base = null;
    }
  }
  base = (base || "http://localhost:8000").replace(/\/$/, "");
  return res.json({
    mp3: `${base}/stream`,
    hd: `${base}/stream-hd`,
    low: `${base}/stream-low`,
    hls: `${base}/hls/live.m3u8`,
  });
};
