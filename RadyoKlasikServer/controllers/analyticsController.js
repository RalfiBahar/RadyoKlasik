const { QueryTypes } = require("sequelize");
const { sequelize } = require("../models");
const settings = require("../services/settings");
const logger = require("../logger");

// Phase 6 — analytics & reporting (RadioJar parity): listeners over time,
// sessions / listening time / GB, regional, hourly, devices, track reports,
// monthly tracks, CSV export. All periods are station-local (settings.timezone).

const { resolveRange, q, listenersData, regionalData, devicesData, streamsData, hourlyData } =
  require("../services/analytics/reports");
const { programmes } = require("../services/analytics/programmes");
const { replays } = require("../services/analytics/replays");

async function tracksData(range, { type, limit = 100 } = {}) {
  const rows = await q(
    `SELECT t.id, t.title, t.artist, t.album, t.type, count(*) AS plays,
            max(ph."startedAt") AS "lastPlayed",
            sum(CASE WHEN ph.source = 'request' THEN 1 ELSE 0 END) AS requested
       FROM "PlayHistories" ph JOIN "Tracks" t ON t.id = ph."trackId"
      WHERE ph."startedAt" >= :from AND ph."startedAt" < :to
        ${type ? "AND t.type = :type" : ""}
      GROUP BY t.id ORDER BY plays DESC, "lastPlayed" DESC
      LIMIT :limit`,
    { from: range.from, to: range.to, type: type || null, limit }
  );
  return rows.map((r) => ({
    trackId: r.id,
    title: r.title,
    artist: r.artist,
    album: r.album,
    type: r.type,
    plays: Number(r.plays),
    requested: Number(r.requested),
    lastPlayed: r.lastPlayed,
  }));
}

function handler(fn) {
  return async (req, res) => {
    try {
      const range = await resolveRange(String(req.query.period || "today"), String(req.query.compare || ""));
      return res.json(await fn(range, req));
    } catch (err) {
      if (err.status===400) return res.status(400).json({error:err.message});
      logger.error("analytics query failed", { error: String(err) });
      return res.status(500).json({ error: String(err) });
    }
  };
}

// GET /api/v1/analytics/listeners?period=
exports.streams = handler(async range => ({items:await streamsData(range)}));
exports.replays = handler(async range => ({items:await replays(range)}));
exports.programmes = handler(async (range,req) => ({timezone:range.tz,items:await programmes(range,req.query.group)}));
exports.listeners = handler((range) => listenersData(range));
// GET /api/v1/analytics/regional?period=
exports.regional = handler(async (range) => ({ period: range.period, items: await regionalData(range) }));
// GET /api/v1/analytics/hourly?period=
exports.hourly = handler(async (range) => ({ period: range.period, items: await hourlyData(range) }));
// GET /api/v1/analytics/devices?period=
exports.devices = handler(async (range) => ({ period: range.period, items: await devicesData(range) }));
// GET /api/v1/analytics/tracks?period=&type=song
exports.tracks = handler(async (range, req) => ({
  period: range.period,
  items: await tracksData(range, { type: req.query.type || null }),
}));

// GET /api/v1/analytics/tracks/monthly?months=12 -> plays per month + top track
exports.monthly = async (req, res) => {
  try {
    const months = Math.min(36, Math.max(1, Number(req.query.months) || 12));
    const tz = settings.get("timezone");
    const rows = await q(
      `WITH m AS (
         SELECT to_char(ph."startedAt" AT TIME ZONE :tz, 'YYYY-MM') AS month,
                ph."trackId", count(*) AS plays
           FROM "PlayHistories" ph
          WHERE ph."startedAt" >= (date_trunc('month', now() AT TIME ZONE :tz)
                                   - make_interval(months => :months - 1)) AT TIME ZONE :tz
            AND ph."trackId" IS NOT NULL
          GROUP BY 1, 2)
       SELECT m.month, sum(m.plays) AS plays, count(*) AS "distinctTracks",
              (array_agg(t.title ORDER BY m.plays DESC))[1] AS "topTitle",
              (array_agg(t.artist ORDER BY m.plays DESC))[1] AS "topArtist",
              max(m.plays) AS "topPlays"
         FROM m JOIN "Tracks" t ON t.id = m."trackId"
        GROUP BY m.month ORDER BY m.month DESC`,
      { tz, months }
    );
    return res.json({
      items: rows.map((r) => ({
        month: r.month,
        plays: Number(r.plays),
        distinctTracks: Number(r.distinctTracks),
        topTrack: r.topTitle ? { title: r.topTitle, artist: r.topArtist, plays: Number(r.topPlays) } : null,
      })),
    });
  } catch (err) {
    logger.error("analytics monthly failed", { error: String(err) });
    return res.status(500).json({ error: String(err) });
  }
};

// GET /api/v1/analytics/live -> listeners now + recent countries/devices
exports.live = async (req, res) => {
  try {
    let listeners = null, breakdown = null;
    try {
      ({listeners, breakdown} = await require("../services/analytics/collector").liveAudience());
    } catch (_) {
      listeners = null;
    }
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const countries = await q(
      `SELECT country, count(*) AS sessions FROM "ListenerSessions"
        WHERE (("endedAt" >= :since) OR "endedAt" IS NULL) AND country IS NOT NULL
        GROUP BY 1 ORDER BY 2 DESC`,
      { since }
    );
    const recent = await q(
      `SELECT ph."startedAt", ph.source, t.title, t.artist, t.type
         FROM "PlayHistories" ph LEFT JOIN "Tracks" t ON t.id = ph."trackId"
        ORDER BY ph."startedAt" DESC LIMIT 10`,
      {}
    );
    return res.json({
      listeners, breakdown, countryCount: countries.length,
      timezone: settings.get("timezone"),
      countries24h: countries.map((c) => ({ country: c.country, sessions: Number(c.sessions) })),
      lastPlayed: recent.map((r) => ({
        startedAt: r.startedAt,
        source: r.source,
        title: r.title || (r.source === "live" ? "Live show" : null),
        artist: r.artist || null,
        type: r.type || null,
      })),
    });
  } catch (err) {
    logger.error("analytics live failed", { error: String(err) });
    return res.status(500).json({ error: String(err) });
  }
};

// --- CSV export ----------------------------------------------------------------

function toCsv(rows, columns) {
  const esc = (v) => {
    if (v == null) return "";
    let s = v instanceof Date ? v.toISOString() : String(v);
    if (typeof v==="string" && /^\s*[=+@-]/.test(s)) s="'"+s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => esc(r[c])).join(","))].join("\n");
}

// GET /api/v1/analytics/export?type=listeners|regional|hourly|devices|tracks&period=
exports.exportCsv = async (req, res) => {
  try {
    const type = String(req.query.type || "listeners");
    const range = await resolveRange(String(req.query.period || "today"), String(req.query.compare || ""));
    let rows;
    let columns;
    if (type === "summary") {
      const data = await listenersData(range);
      const [replay] = await q(`SELECT count(*)::int plays, coalesce(sum(seconds),0)::int seconds,
        count(*) FILTER (WHERE completed)::int completions FROM "ReplayVisits"
        WHERE qualified AND started>= :from AND started< :until`,range);
      const [old] = await q(`SELECT coalesce(sum(plays),0)::int plays,coalesce(sum(replay_seconds),0)::int seconds,
        coalesce(sum(completed),0)::int completions FROM "AudienceDays"
        WHERE day>=(:from::timestamptz AT TIME ZONE :tz)::date AND day<(:until::timestamptz AT TIME ZONE :tz)::date`,range);
      rows = [{period:range.period, timezone:range.tz, from:range.from, until:range.until,
        samples:data.samples,expectedSamples:data.expected, ...data.kpis, replayPlays:replay.plays+old.plays,
        replaySeconds:replay.seconds+old.seconds, replayCompletions:replay.completions+old.completions}];
      columns = Object.keys(rows[0]);
    } else if (type === "streams") {
      rows=await streamsData(range);
      columns=["mount","sessions","uniqueListeners","listeningHours","avgListeningMinutes","pct"];
    } else if (type === "replays") {
      rows=await replays(range);
      columns=["title","artist","show","plays","minutes","avgMinutes","completions","completionRate"];
    } else if (["airings","shows","djs"].includes(type)) {
      const search = String(req.query.search || "").toLowerCase();
      rows=(await programmes(range,type)).filter(item =>
        (!req.query.kind || req.query.kind==="all" || item.kind===req.query.kind) &&
        [item.title,...item.hosts.map(h=>h.name)].join(" ").toLowerCase().includes(search)
      ).map(item=>({...item,
        hosts:item.hosts.map(h=>h.name).join(" / "),regions:(item.regions||[]).join(" / ")}));
      columns=["title","kind","hosts","begins","ends","airings","peak","mean","samples","hours","networks","sessions","regions","sessionMinutes","replays"];
    } else if (type === "regional") {
      rows = await regionalData(range);
      columns = ["country", "sessions", "uniqueListeners", "listeningHours", "pct"];
    } else if (type === "hourly") {
      rows = await hourlyData(range);
      columns = ["hour", "sessions", "avgListeningMinutes", "listeningHours", "avgListeners", "peakListeners"];
    } else if (type === "devices") {
      rows = await devicesData(range);
      columns = ["device", "sessions", "avgListeningMinutes", "pct"];
    } else if (type === "tracks") {
      rows = await tracksData(range, { type: req.query.trackType || null, limit: null });
      columns = ["title", "artist", "album", "type", "plays", "requested", "lastPlayed"];
    } else if (type === "listeners") {
      rows = (await listenersData(range)).series;
      columns = ["t", "avg", "peak", "samples"];
    } else return res.status(400).json({error:"Unknown export"});
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="radyoklasik-${type}-${range.period}.csv"`
    );
    return res.send(toCsv(rows, columns));
  } catch (err) {
    if (err.status===400) return res.status(400).json({error:err.message});
    logger.error("analytics export failed", { error: String(err) });
    return res.status(500).json({ error: String(err) });
  }
};

exports.resolveRange = resolveRange;
exports.toCsv = toCsv;
