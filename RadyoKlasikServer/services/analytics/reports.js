const { QueryTypes } = require("sequelize");
const { sequelize } = require("../../config/database");
const settings = require("../settings");

const q = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const round = (v, digits = 1) => Number(Number(v || 0).toFixed(digits));
function invalid() {
  throw Object.assign(new Error("Use an ordered date range of at most five years."), { status: 400 });
}
function validDate(text) {
  const d = new Date(text);
  return /^20\d\d-\d\d-\d\d$/.test(text) && Number.isFinite(+d) && d.toISOString().slice(0, 10) === text;
}

// The date picker includes both dates. All database intervals are half-open.
// Comparisons use the same elapsed local clock time on unfinished days.
async function resolveRange(period = "today", comparison = "") {
  const tz = settings.get("timezone");
  let start, end;
  const presets = { today: [0, 1], yesterday: [-1, 0], "7d": [-6, 1], "30d": [-29, 1] };
  if (Object.hasOwn(presets, period)) {
    const [a,b] = presets[period];
    start = "today + " + a; end = "today + " + b;
  } else if (/^20\d\d-(0[1-9]|1[0-2])$/.test(period)) {
    start = "cast(:first as date)"; end = "cast(:first as date) + interval '1 month'";
  } else {
    const parts = period.split("..");
    if (parts.length !== 2 || !parts.every(validDate) || parts[1] < parts[0] ||
        Date.parse(parts[1])-Date.parse(parts[0]) >= 1827*86400000) invalid();
    start = "cast(:first as date)"; end = "cast(:last as date) + 1";
  }
  if (!["", "previous", "year"].includes(comparison)) invalid();
  const [first,last] = period.split("..");
  const [row] = await q(`WITH bounds AS (
      SELECT (${start})::timestamp AS a, (${end})::timestamp AS b
      FROM (SELECT (now() AT TIME ZONE :tz)::date today) clock
    ), shifted AS (
      SELECT a,b,CASE :comparison WHEN 'previous' THEN b-a WHEN 'year' THEN interval '1 year'
        ELSE interval '0' END shift FROM bounds
    ) SELECT (a-shift) AT TIME ZONE :tz AS "from", (b-shift) AT TIME ZONE :tz AS "to",
      (greatest(a,least(b,now() AT TIME ZONE :tz))-shift) AT TIME ZONE :tz AS until
      FROM shifted`, { tz, comparison, first: last ? first : first+"-01", last: last || null });
  return { ...row, period, tz, bucket: row.to-row.from <= 51*3600000 ? "hour" : "day" };
}

// A session is counted once if it overlaps the selected period. Starts and
// clipped listener time are reported separately, including carry-ins.
const clipped = `WITH bounds AS (
  SELECT greatest(:from::timestamptz,coalesce(
    (SELECT (max(day)+1)::timestamp AT TIME ZONE :tz FROM "AudienceDays"), :from::timestamptz)) lo
), raw AS (
  SELECT *,coalesce("endedAt","startedAt"+"durationSec"*interval '1 second') AS finish
  FROM "ListenerSessions",bounds WHERE "startedAt" < :until AND ("endedAt" > lo OR "endedAt" IS NULL)
), visits AS (
  SELECT *, greatest("startedAt",lo) a, least(finish,:until) b,
    extract(epoch FROM least(finish,:until)-greatest("startedAt",lo)) secs
  FROM raw WHERE greatest("startedAt",lo)<least(finish,:until)
) `;
const days = `day >= (:from::timestamptz AT TIME ZONE :tz)::date AND
  day < (:until::timestamptz AT TIME ZONE :tz)::date`;
async function listenersData(r) {
  const [series,[sess],[old]] = await Promise.all([
    q(`WITH points AS (
      SELECT date_trunc(:bucket, at AT TIME ZONE :tz) t, count(*) n, sum(listeners) m, max(listeners) p
      FROM "ListenerSnapshots" WHERE at>= :from AND at< :until GROUP BY 1
      UNION ALL SELECT day::timestamp,samples,minutes,peak FROM "AudienceDays" WHERE ${days}
    ) SELECT slot AS t, sum(n)::int AS samples, sum(m)::float AS minutes, max(p) AS peak
      FROM generate_series(date_trunc(:bucket,:from::timestamptz AT TIME ZONE :tz),
        date_trunc(:bucket,(:until::timestamptz - interval '1 microsecond') AT TIME ZONE :tz),
        CASE :bucket WHEN 'hour' THEN interval '1 hour' ELSE interval '1 day' END) slot
      LEFT JOIN points ON t=slot GROUP BY slot ORDER BY slot`,r),
    q(clipped + `SELECT count(*)::int sessions,count(*) FILTER (WHERE "startedAt">=lo)::int starts,
      count(DISTINCT "ipHash")::int networks,sum(secs)::float seconds,
      sum(bytes*secs/nullif(extract(epoch FROM finish-"startedAt"),0))::float bytes FROM visits`,r),
    q(`SELECT count(*)::int n, sum(starts)::int starts,sum(seconds)::float seconds,sum(bytes)::float bytes
       FROM "AudienceDays" WHERE ${days}`,r),
  ]);
  const n = series.reduce((s,v)=>s+(v.samples || 0),0);
  const minutes = series.reduce((s,v)=>s+(v.minutes || 0),0);
  const count = sess.sessions + (old.starts || 0);
  const seconds = (sess.seconds || 0)+(old.seconds || 0);
  const elapsed = (r.until-r.from)/3600000;
  return {
    period:r.period, from:r.from, to:r.to, until:r.until, generatedAt:new Date(), bucket:r.bucket, timezone:r.tz,
    samples:n, expected:Math.ceil(elapsed*60), archived:old.n>0,
    series:series.map(s=>({t:s.t, samples:s.samples || 0, avg:s.samples ? round(s.minutes/s.samples,2) : null,
      peak:s.samples ? Number(s.peak) : null})),
    kpis:{
      peakListeners:n ? Math.max(...series.map(s=>s.peak||0)) : null,
      avgListeners:n ? round(minutes/n,2) : null, listeningHours:round(minutes/60,1),
      totalSessions:count, uniqueListeners:old.n ? null : sess.networks,
      avgSessionsPerHour:elapsed ? round((sess.starts+(old.starts||0))/elapsed,2) : 0,
      avgListeningMinutes:count ? round(seconds/count/60) : 0, sessionHours:round(seconds/3600,2),
      totalGb:round(((sess.bytes||0)+(old.bytes||0))/1e9,3)
    }
  };
}

async function breakdown(r,field) {
  const rows=await q(clipped + `SELECT ${field}, count(*)::int sessions, count(distinct "ipHash")::int AS "uniqueListeners",
    round(sum(secs)/3600,2)::float "listeningHours", round(avg(secs)/60,1)::float "avgListeningMinutes",
    round(100.0*count(*)/sum(count(*)) over(),1)::float pct
    FROM visits GROUP BY 1 ORDER BY sessions DESC${field==="country"?", country":""}`,r);
  return rows;
}
async function hourlyData(r) {
  return q(clipped + `, parts AS (
    SELECT extract(hour from h AT TIME ZONE :tz)::int AS hr, "startedAt">=h AND "startedAt"<h+interval '1 hour' AND "startedAt">=lo AS starts,
      extract(epoch from least(b,h+interval '1 hour') - greatest(a,h)) seconds
    FROM visits, LATERAL generate_series(date_trunc('hour',a,:tz),b-interval '1 microsecond',interval '1 hour') h
  ), counts AS (
    SELECT hr,count(*) FILTER(WHERE starts)::int sessions,
      round(avg(seconds)/60,1)::float avg_min,round(sum(seconds)/3600,2)::float hours FROM parts GROUP BY 1
  ), snaps AS (
    SELECT extract(hour from at AT TIME ZONE :tz)::int AS hr,round(avg(listeners),2)::float mean,max(listeners) peak
    FROM "ListenerSnapshots" WHERE at>= :from AND at< :until GROUP BY 1
  ) SELECT hr AS "hour",coalesce(sessions,0) sessions,coalesce(avg_min,0) AS "avgListeningMinutes",
      coalesce(hours,0) AS "listeningHours",mean AS "avgListeners",peak AS "peakListeners"
    FROM generate_series(0,23) hr LEFT JOIN counts USING(hr) LEFT JOIN snaps USING(hr) ORDER BY hr`,r);
}
module.exports={q,round,resolveRange,listenersData,regionalData:r=>breakdown(r,"country"),
  devicesData:r=>breakdown(r,"device"),streamsData:r=>breakdown(r,"mount"),hourlyData};
