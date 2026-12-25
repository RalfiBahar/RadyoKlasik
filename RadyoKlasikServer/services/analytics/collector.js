const fs = require("fs");
const crypto = require("crypto");
const axios = require("axios");
const { Op } = require("sequelize");
const icecastStatus = require("../icecastStatus");
const {
  deviceFromUserAgent,
  countryFromIp,
  hashIp,
  durationFromBytes,
  bitrate,
} = require("./classify");
const logger = require("../../logger");

// Phase 6 — listener analytics collection.
//
// Icecast 2.4 can't see a proxied listener's real IP (it has no
// X-Forwarded-For support), so sessions come from two places:
//   1. Caddy's stream access log (CADDY_STREAM_LOG): every listener that came
//      through the HTTPS proxy, with real client IP, user agent and bytes —
//      written when the session ends.
//   2. Icecast's client list (admin/listclients): listeners connected
//      directly (not via Caddy). Tracked live and closed when they leave.
//      Clients whose IP is the proxy (STREAM_PROXY_IP) are skipped here
//      because the Caddy log covers them.
// Plus a once-a-minute snapshot of the Icecast listener count.

const MIN_SESSION_SEC = Number(process.env.ANALYTICS_MIN_SESSION_SEC || 5);
const STREAM_PATH_RE = /^\/stream(?:-hd|-low)?(\?|$)/;
const HLS_SEGMENT_RE = /^\/hls\/[\w-]+\.ts(\?|$)/;
// HLS players fetch a segment every few seconds; a gap longer than this ends
// the session, and a client seen within HLS_ACTIVE_SEC counts as listening now.
const HLS_IDLE_SEC = Number(process.env.HLS_IDLE_SEC || 60);
const HLS_ACTIVE_SEC = Number(process.env.HLS_ACTIVE_SEC || 30);

function models() {
  return require("../../models");
}

// --- Caddy access log -------------------------------------------------------

// Parse one Caddy JSON access-log line into a session row, or null when it's
// not a listening session (other paths, errors, sub-MIN_SESSION_SEC probes).
function sessionFromCaddyLine(line) {
  let d;
  try {
    d = JSON.parse(line);
  } catch (_) {
    return null;
  }
  const r = d && d.request;
  if (!r || r.method !== "GET" || d.status !== 200) return null;
  const uri = String(r.uri || "");
  if (!STREAM_PATH_RE.test(uri)) return null;
  const path = uri.split("?")[0];
  if (new URLSearchParams(uri.split("?")[1]).get("rk_monitor") === "1") return null;

  const bytes = Number(d.size) || 0;
  // Caddy reports duration 0 for proxied streams, so fall back to bytes.
  const dur = Number(d.duration) > 1 ? Math.round(Number(d.duration)) : durationFromBytes(bytes, bitrate(path));
  if (dur < MIN_SESSION_SEC) return null;

  const ip = r.client_ip || r.remote_ip || null;
  const ua = (r.headers && r.headers["User-Agent"] && r.headers["User-Agent"][0]) || null;
  if (ua?.startsWith("RadyoKlasikRecorder/")) return null;
  const endedAt = new Date(Number(d.ts) * 1000);
  return {
    externalId: `caddy:${crypto.createHash("sha1").update(line).digest("hex")}`,
    source: "caddy",
    mount: path,
    ipHash: hashIp(ip),
    country: countryFromIp(ip),
    device: deviceFromUserAgent(ua),
    userAgent: ua ? ua.slice(0, 512) : null,
    startedAt: new Date(endedAt.getTime() - dur * 1000),
    endedAt,
    durationSec: dur,
    bytes,
  };
}

// --- HLS (Phase 9) -------------------------------------------------------------
// HLS listeners never touch Icecast: each one is a run of segment requests in
// the Caddy log from the same IP + user agent. Runs are accumulated here and
// written as a session once the client goes idle.
const hlsClients = new Map(); // key -> { ip, ua, first, last, bytes }

function trackHlsLine(line) {
  let d;
  try {
    d = JSON.parse(line);
  } catch (_) {
    return false;
  }
  const r = d && d.request;
  if (!r || r.method !== "GET" || d.status !== 200) return false;
  if (!HLS_SEGMENT_RE.test(String(r.uri || ""))) return false;
  const ip = r.client_ip || r.remote_ip || null;
  const ua = (r.headers && r.headers["User-Agent"] && r.headers["User-Agent"][0]) || null;
  const at = Number(d.ts) * 1000;
  const key = `${ip}|${ua}`;
  const c = hlsClients.get(key);
  if (c && at - c.last <= HLS_IDLE_SEC * 1000) {
    c.last = Math.max(c.last, at);
    c.bytes += Number(d.size) || 0;
  } else {
    if (c) flushHlsClient(key, c);
    hlsClients.set(key, { ip, ua, first: at, last: at, bytes: Number(d.size) || 0 });
  }
  return true;
}

const pendingHls = [];
function flushHlsClient(key, c) {
  hlsClients.delete(key);
  // The last segment covers a few more seconds of audio after its request.
  const dur = Math.round((c.last - c.first) / 1000) + 4;
  if (dur < MIN_SESSION_SEC) return;
  pendingHls.push({
    externalId: `hls:${hashIp(c.ip)}:${hashIp(c.ua)}:${c.first}`,
    source: "hls",
    mount: "/hls",
    ipHash: hashIp(c.ip),
    country: countryFromIp(c.ip),
    device: deviceFromUserAgent(c.ua),
    userAgent: c.ua ? c.ua.slice(0, 512) : null,
    startedAt: new Date(c.first),
    endedAt: new Date(c.last + 4000),
    durationSec: dur,
    bytes: c.bytes,
  });
}

// Close HLS clients idle for longer than HLS_IDLE_SEC and persist them.
async function flushIdleHls(now = Date.now()) {
  for (const [key, c] of hlsClients) {
    if (now - c.last > HLS_IDLE_SEC * 1000) flushHlsClient(key, c);
  }
  if (!pendingHls.length) return 0;
  const rows = pendingHls.splice(0);
  await models().ListenerSession.bulkCreate(rows, { ignoreDuplicates: true });
  return rows.length;
}

// HLS clients that fetched a segment recently (they're listening right now).
function activeHlsListeners(now = Date.now()) {
  let n = 0;
  for (const c of hlsClients.values()) if (now - c.last <= HLS_ACTIVE_SEC * 1000) n += 1;
  return n;
}

function clientDetails(c, mount) {
  // The upstream tag is trusted only on our proxy connection. Never persist it.
  const ua = c.userAgent || "";
  const proxy = c.ip === process.env.STREAM_PROXY_IP;
  const tag = proxy && /^RKProxy\/([^/]*)\/([^/]*)\/(.*)$/.exec(ua);
  const agent = tag ? tag[3] : ua;
  if (tag?.[2] === "1" || agent.startsWith("RadyoKlasikRecorder/")) return null;
  // Ignore an unexpanded Caddy placeholder; Icecast still sees the proxy.
  const tagged = tag && tag[1] && !tag[1].includes("{") ? tag[1] : null;
  const ip = tagged || (proxy ? null : c.ip);
  return { country: countryFromIp(ip), device: deviceFromUserAgent(agent), mount };
}

let pendingAudience;
async function readAudience() {
  const entries = [];
  if (process.env.ICECAST_ADMIN_PASSWORD) {
    const streams = await mounts();
    await Promise.all(streams.filter(m => STREAM_PATH_RE.test(m)).map(async mount => {
      for (const client of await listClients(mount)) {
        const details = clientDetails(client, mount);
        if (details) entries.push(details);
      }
    }));
  } else {
    return { listeners: await icecastStatus.getListenerCount() + activeHlsListeners(), breakdown: null };
  }
  for (const c of hlsClients.values()) {
    if (Date.now() - c.last <= HLS_ACTIVE_SEC * 1000)
      entries.push({ country: countryFromIp(c.ip), device: deviceFromUserAgent(c.ua), mount: "/hls" });
  }
  const group = field => {
    const counts = new Map();
    for (const row of entries) counts.set(row[field], (counts.get(row[field]) || 0) + 1);
    return [...counts].map(([name, listeners]) => ({ name, listeners })).sort((a, b) => b.listeners - a.listeners);
  };
  return { listeners: entries.length, breakdown: {
    countries: group("country"), devices: group("device"), streams: group("mount"),
  } };
}
function liveAudience() {
  if (!pendingAudience) {
    pendingAudience = readAudience().finally(() => {
      const timer = setTimeout(() => { pendingAudience = null; }, 1000);
      timer.unref?.();
    });
  }
  return pendingAudience;
}
async function liveListeners() {
  return (await liveAudience()).listeners;
}

let logOffset = 0;
let partial = "";

// Read new lines from the Caddy log since the last call. Restarts read the
// file from the top; inserts are idempotent (unique externalId).
async function ingestCaddyLog(file = process.env.CADDY_STREAM_LOG) {
  if (!file) return 0;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return 0; // no log yet (no proxied listeners / not deployed behind Caddy)
  }
  if (stat.size < logOffset) {
    // Rotated: start the new file from the top.
    logOffset = 0;
    partial = "";
  }
  if (stat.size === logOffset) return 0;

  const fd = fs.openSync(file, "r");
  let chunk;
  try {
    const len = Math.min(stat.size - logOffset, 8 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, logOffset);
    logOffset += len;
    chunk = partial + buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const lines = chunk.split("\n");
  partial = lines.pop(); // incomplete trailing line
  const rows = lines
    .filter((line) => !trackHlsLine(line))
    .map(sessionFromCaddyLine)
    .filter(Boolean);
  if (rows.length) {
    await models().ListenerSession.bulkCreate(rows, { ignoreDuplicates: true });
  }
  return rows.length;
}

// --- Icecast direct clients ---------------------------------------------------

function icecastBase() {
  const host = process.env.ICECAST_HOST || "localhost";
  const port = process.env.ICECAST_PORT || 8000;
  return `http://${host}:${port}`;
}

// Parse admin/listclients XML into [{ id, ip, userAgent, connected }].
function parseListClients(xml) {
  const out = [];
  const re = /<listener>([\s\S]*?)<\/listener>/g;
  let m;
  const tag = (body, name) => {
    const t = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
    return t ? t[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : null;
  };
  while ((m = re.exec(xml))) {
    out.push({
      id: tag(m[1], "ID"),
      ip: tag(m[1], "IP"),
      userAgent: tag(m[1], "UserAgent"),
      connected: Number(tag(m[1], "Connected")) || 0,
    });
  }
  return out;
}

async function listClients(mount) {
  const password = process.env.ICECAST_ADMIN_PASSWORD;
  if (!password) return null;
  const { data } = await axios.get(`${icecastBase()}/admin/listclients`, {
    params: { mount },
    auth: { username: process.env.ICECAST_ADMIN_USER || "admin", password },
    timeout: 3000,
    responseType: "text",
  });
  return parseListClients(String(data));
}

async function mounts() {
  const data = await icecastStatus.getStatusJson();
  const src = data && data.icestats && data.icestats.source;
  const list = Array.isArray(src) ? src : src ? [src] : [];
  return list
    .map((s) => {
      try {
        return new URL(s.listenurl).pathname;
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean);
}

// Upsert open sessions for direct listeners and close the ones that left.
async function syncIcecastClients(now = new Date()) {
  const { ListenerSession } = models();
  const proxyIp = process.env.STREAM_PROXY_IP || null;
  const seen = new Set();
  for (const mount of await mounts()) {
    const clients = await listClients(mount);
    if (!clients) return; // no admin password configured
    for (const c of clients) {
      if (!c.id || (proxyIp && c.ip === proxyIp) || c.userAgent?.startsWith("RKProxy/") ||
          c.userAgent?.startsWith("RadyoKlasikRecorder/")) continue;
      const startMs = now.getTime() - c.connected * 1000;
      const prefix = `icecast:${mount}:${c.id}:`;
      const existing = await ListenerSession.findOne({ where: {
        externalId: { [Op.startsWith]: prefix }, endedAt: null,
        startedAt: { [Op.between]: [new Date(startMs - 3000), new Date(startMs + 3000)] },
      } });
      const externalId = existing?.externalId || prefix + startMs;
      seen.add(externalId);
      const bytes = Math.round((c.connected * bitrate(mount) * 1000) / 8);
      const [row, created] = await ListenerSession.findOrCreate({
        where: { externalId },
        defaults: {
          externalId,
          source: "icecast",
          mount,
          ipHash: hashIp(c.ip),
          country: countryFromIp(c.ip),
          device: deviceFromUserAgent(c.userAgent),
          userAgent: c.userAgent ? c.userAgent.slice(0, 512) : null,
          startedAt: new Date(startMs),
          durationSec: c.connected,
          bytes,
        },
      });
      if (!created) await row.update({ durationSec: c.connected, bytes });
    }
  }
  // Close open direct sessions that are no longer connected.
  const open = await ListenerSession.findAll({
    where: { source: "icecast", endedAt: null },
  });
  for (const row of open) {
    if (seen.has(row.externalId)) continue;
    const endedAt = new Date(row.startedAt.getTime() + row.durationSec * 1000);
    if (row.durationSec < MIN_SESSION_SEC) await row.destroy();
    else await row.update({ endedAt });
  }
}

// --- Snapshots ---------------------------------------------------------------

async function snapshot(now = new Date()) {
  require("../liveSession").refreshAnalytics();
  const listeners = await liveListeners();
  const at = new Date(Math.floor(now.getTime() / 60000) * 60000);
  await models().ListenerSnapshot.upsert({ at, listeners });
  return listeners;
}

// --- Scheduler ---------------------------------------------------------------

const timers = [];
function every(ms, fn, label) {
  const run = () =>
    fn().catch((err) => logger.warn(`analytics ${label} failed`, { error: String(err) }));
  run();
  const t = setInterval(run, ms);
  if (t.unref) t.unref();
  timers.push(t);
}

function start() {
  if (timers.length || process.env.ANALYTICS_ENABLED === "false") return;
  every(60000, () => snapshot(), "snapshot");
  every(Number(process.env.ANALYTICS_POLL_MS || 20000), () => syncIcecastClients(), "icecast poll");
  every(15000, async () => {
    await ingestCaddyLog();
    await flushIdleHls();
  }, "caddy log");
  every(24 * 3600 * 1000, () => prune(), "prune");
  logger.info("analytics collector started");
}

function stop() {
  while (timers.length) clearInterval(timers.pop());
}

// Purge sessions older than the retention window (default 400 days).
async function prune(days = Number(process.env.ANALYTICS_RETENTION_DAYS || 400)) {
  await require("./history").archive(days);
}

function _resetCaddyOffset() {
  logOffset = 0;
  partial = "";
  hlsClients.clear();
  pendingHls.length = 0;
}

module.exports = {
  sessionFromCaddyLine,
  parseListClients,
  ingestCaddyLog,
  flushIdleHls,
  activeHlsListeners,
  liveListeners,
  liveAudience,
  clientDetails,
  bitrate,
  syncIcecastClients,
  snapshot,
  start,
  stop,
  prune,
  _resetCaddyOffset,
};
