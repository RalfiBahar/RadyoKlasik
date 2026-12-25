"use strict";

module.exports = {
  async up(q) {
    await q.sequelize.transaction(async transaction => {
      await q.sequelize.query(`
        CREATE TABLE "AudienceDays" (
          day date PRIMARY KEY, samples integer NOT NULL, minutes bigint NOT NULL,
          peak integer NOT NULL, starts bigint NOT NULL, seconds double precision NOT NULL,
          bytes bigint NOT NULL, plays integer NOT NULL, replay_seconds bigint NOT NULL, completed integer NOT NULL
        );
        CREATE TABLE "AudienceAirings" (
          id text PRIMARY KEY, kind text NOT NULL, title text NOT NULL, show_id text,
          hosts jsonb NOT NULL, begins timestamptz NOT NULL, ends timestamptz NOT NULL
        );
        CREATE INDEX audience_airings_time ON "AudienceAirings"(ends);
        ALTER TABLE "Recordings" ADD COLUMN "airingId" text;
        CREATE INDEX recording_airing ON "Recordings" ("airingId");
        CREATE TABLE "ReplayVisits" (
          id uuid PRIMARY KEY, recording text NOT NULL, started timestamptz NOT NULL DEFAULT now(),
          seconds integer NOT NULL DEFAULT 0, covered integer NOT NULL DEFAULT 0,
          qualified boolean NOT NULL DEFAULT false, completed boolean NOT NULL DEFAULT false
        );
        CREATE INDEX replay_visits_date ON "ReplayVisits"(started);
        CREATE INDEX replay_visits_recording ON "ReplayVisits"(recording);
        -- Only fix rows that match the old byte fallback, never measured durations.
        WITH correction AS (
          SELECT id, greatest(0,round((bytes - 65535)::numeric /
            CASE mount WHEN '/stream-hd' THEN 24000 ELSE 8000 END))::int AS seconds
          FROM "ListenerSessions" WHERE source='caddy' AND mount IN ('/stream-hd','/stream-low')
            AND "endedAt" IS NOT NULL AND "durationSec"=round((bytes-65535)::numeric/16000)
        )
        UPDATE "ListenerSessions" s SET "durationSec"=c.seconds,
          "startedAt"=s."endedAt" - c.seconds * interval '1 second'
          FROM correction c WHERE s.id=c.id;
      `, { transaction });
    });
  },
  async down(q) {
    await q.sequelize.query(`DROP TABLE "AudienceDays", "AudienceAirings", "ReplayVisits";
      ALTER TABLE "Recordings" DROP COLUMN "airingId";`);
  },
};
