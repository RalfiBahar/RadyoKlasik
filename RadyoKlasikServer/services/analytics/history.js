const { sequelize } = require("../../config/database");
const settings = require("../settings");

// Keep anonymous daily totals when the detailed retention window moves.
// A cross-midnight session contributes seconds and bytes to each affected day.
// Its start belongs to just one day. Only delete after the rollup commits.
async function archive(days) {
  if (!Number.isInteger(days) || days < 1) throw new Error("Invalid analytics retention");
  const tz = settings.get("timezone");
  await sequelize.transaction(async transaction => {
    const exec = sql => sequelize.query(sql, { transaction, replacements: { tz, days } });
    await exec(`CREATE TEMP TABLE rk_cutoff ON COMMIT DROP AS
      SELECT (date_trunc('day', now() AT TIME ZONE :tz) - :days * interval '1 day') AT TIME ZONE :tz AS cutoff`);
    await exec(`WITH s AS (
      SELECT (at AT TIME ZONE :tz)::date AS day, count(*) samples, sum(listeners) minutes, max(listeners) peak
      FROM "ListenerSnapshots", rk_cutoff WHERE at < cutoff GROUP BY 1
    ), r AS (
      SELECT (started AT TIME ZONE :tz)::date AS day, count(*) plays, sum(seconds) replay_seconds,
        count(*) FILTER (WHERE completed) completed
      FROM "ReplayVisits", rk_cutoff WHERE started < cutoff AND qualified GROUP BY 1
    ), parts AS (
      SELECT d::date AS day, ("startedAt" >= (d AT TIME ZONE :tz))::int starts, bytes,
        extract(epoch FROM "endedAt" - "startedAt") duration,
        extract(epoch FROM least("endedAt", (d + interval '1 day') AT TIME ZONE :tz) -
          greatest("startedAt", d AT TIME ZONE :tz)) seconds
      FROM "ListenerSessions", rk_cutoff, LATERAL generate_series(
        date_trunc('day',"startedAt" AT TIME ZONE :tz),
        date_trunc('day',(least("endedAt",cutoff) - interval '1 microsecond') AT TIME ZONE :tz),
        interval '1 day') d
      WHERE "startedAt"<cutoff AND "endedAt">"startedAt"
    ), a AS (
      SELECT day, sum(starts) starts, sum(seconds) seconds, round(sum(bytes*seconds/nullif(duration,0))) bytes
      FROM parts GROUP BY 1
    )
    INSERT INTO "AudienceDays"
    SELECT day, coalesce(samples,0), coalesce(minutes,0), coalesce(peak,0), coalesce(starts,0),
      coalesce(seconds,0), coalesce(bytes,0), coalesce(plays,0), coalesce(replay_seconds,0), coalesce(completed,0)
    FROM s FULL JOIN a USING(day) FULL JOIN r USING(day) ON CONFLICT (day) DO NOTHING`);
    for (const sql of [
      'DELETE FROM "ListenerSnapshots" USING rk_cutoff WHERE at < cutoff',
      'DELETE FROM "ListenerSessions" USING rk_cutoff WHERE "endedAt" <= cutoff',
      'DELETE FROM "ReplayVisits" USING rk_cutoff WHERE started < cutoff',
    ]) await exec(sql);
  });
}

module.exports = { archive };
