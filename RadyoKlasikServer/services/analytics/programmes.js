const {q}=require("./reports");
const logger=require("../../logger");

// Save immutable labels and host IDs while the slot is on air. Never infer
// past hosts from today's editable schedule.
let current=null;
let signature="";
function occurrence(slotId, start) {
  return slotId + "@" + new Date(start).toISOString();
}
function activeId() { return current; }

async function onSchedule(found, now) {
  const slot=found?.slot;
  const start=slot && new Date(+found.endsAt-slot.durationMinutes*60000);
  const base=slot?.show ? occurrence(slot.id,start) : null;
  const next=base ? JSON.stringify([base,found.endsAt,slot.show.id,slot.show.hosts.map(h=>h.id).sort()]) : "";
  if (signature===next) return;
  // Never give a late-created or resumed slot the previous programme's listeners.
  if (current) await q(`UPDATE "AudienceAirings" SET ends=least(ends,:now) WHERE id=:id`,{id:current,now});
  let id=base;
  if (id) {
    const [last]=await q(`SELECT id,ends FROM "AudienceAirings" WHERE split_part(id,'#',1)=:base
      ORDER BY begins DESC LIMIT 1`,{base});
    const resumed=last && last.ends<=now;
    id=resumed ? base+"#"+now.getTime() : last?.id || base;
    const begins=new Date(Math.max(+start,+slot.createdAt || 0,resumed ? +now : Math.floor(+now/60000)*60000));
    const hosts=slot.show.hosts.map(h=>({id:h.id,name:h.displayName||h.username}));
    await q(`INSERT INTO "AudienceAirings"(id,kind,title,show_id,hosts,begins,ends)
      VALUES(:id,'schedule',:title,:show,:hosts,:begins,:end)
      ON CONFLICT(id) DO UPDATE SET ends=excluded.ends`,
      {id,begins,end:found.endsAt,title:slot.show.title,show:slot.show.id,hosts:JSON.stringify(hosts)});
  }
  current=id;
  signature=next;
}

// A mic segment and the scheduled programme can overlap. Always report
// them separately. A short lease prevents a crash creating an endless show.
let pending=Promise.resolve();
function mic(session,connected) {
  if(!session || process.env.ANALYTICS_ENABLED==="false") return;
  const now=new Date();
  if(connected && !session.airing) session.airing="mic@" + session.id + "/" + now.getTime();
  const id=session.airing;
  if(!id) return;
  if(!connected) session.airing=null;
  pending=pending.then(()=>connected ?
    q(`INSERT INTO "AudienceAirings"(id,kind,title,show_id,hosts,begins,ends)
       VALUES(:id,'mic',:title,:show,:hosts,:now,:now::timestamptz+interval '90 seconds')
       ON CONFLICT(id) DO UPDATE SET ends=excluded.ends`,
       {id,now,title:session.show,show:session.showId || null,
        hosts:JSON.stringify([{id:session.userId || session.dj,name:session.dj}])}) :
    q(`UPDATE "AudienceAirings" SET ends=:now WHERE id=:id`,{id,now})
  ).catch(err=>logger.warn("Mic analytics unavailable",{error:String(err)}));
  return pending;
}

async function programmes(r, group="airings") {
  // DJ totals union overlapping windows and count each visiting network once.
  const by=group==="djs" ? "host->>'id'" : group==="shows" ? "coalesce(show_id,title)" : "id";
  const name=group==="djs" ? "host->>'name'" : "title";
  const expand=group==="djs" ? ", LATERAL jsonb_array_elements(hosts) host" : "";
  return q(`WITH base AS (
    SELECT *,${by} AS group_id,${name} AS label FROM "AudienceAirings" ${expand}
    WHERE begins< :until AND ends>:from AND ends>begins
  ), groups AS (
    SELECT group_id AS id,kind,(array_agg(label ORDER BY begins DESC))[1] title,
      array_agg(id) ids,count(*)::int airings,min(begins) begins,max(least(ends,:until)) ends,
      (array_agg(hosts ORDER BY begins DESC))[1] hosts,
      range_agg(tstzrange(greatest(begins,:from),least(ends,:until),'[)')) windows
    FROM base GROUP BY 1,2
  )
  SELECT g.id,g.title,g.kind,g.begins,g.ends,g.hosts,g.airings, sn.*,v.*,p.*
    FROM groups g
    CROSS JOIN LATERAL (
      SELECT max(listeners) peak, round(avg(listeners),2)::float mean,count(*)::int samples,
        round(sum(listeners)/60.0,2)::float hours,
        ${group==="airings" ? `json_agg(json_build_object('at',at,'listeners',listeners) ORDER BY at)` : "null"} AS trend
      FROM "ListenerSnapshots" WHERE at>=greatest(:from,g.begins) AND at<g.ends AND g.windows @> at
    ) sn
    CROSS JOIN LATERAL (
      SELECT count(distinct "ipHash")::int networks,count(distinct id)::int sessions,
        count(distinct country)::int countries, coalesce(array_remove(array_agg(distinct country),null), '{}') regions,
        round(sum(extract(epoch FROM least(finish,upper(w))-greatest("startedAt",lower(w))))/60,1)::float AS "sessionMinutes"
      FROM unnest(g.windows) w JOIN "ListenerSessions" ON "startedAt"<upper(w)
        AND ("endedAt">lower(w) OR "endedAt" IS NULL)
      CROSS JOIN LATERAL (SELECT coalesce("endedAt","startedAt"+"durationSec"*interval '1 second') finish) f
      WHERE finish>lower(w)
    ) v
    CROSS JOIN LATERAL (
      SELECT count(*)::int replays FROM "ReplayVisits" rv JOIN "Recordings" rec ON rec.id=rv.recording
      WHERE rec."airingId"=ANY(g.ids) AND rv.qualified
    ) p
    ORDER BY g.begins DESC`,r);
}
module.exports={occurrence,activeId,onSchedule,mic,programmes};
