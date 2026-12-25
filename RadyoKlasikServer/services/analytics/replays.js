const { sequelize } = require("../../config/database");
const { Recording } = require("../../models");
const { q } = require("./reports");

// A visit owns one random id for the lifetime of the loaded recording.
// Progress reports are cumulative, making retries and reordered events safe.
async function progress(req,res,next) {
  const {id,recording,seconds,covered}=req.body || {};
  if(typeof id!=="string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
    typeof recording!=="string" || recording.length>255 ||
    ![seconds,covered].every(x=>Number.isSafeInteger(x)&&x>=0&&x<=86400) || covered>seconds)
    return res.sendStatus(400);
  try {
    const ok=await sequelize.transaction(async transaction=>{
      const rec=await Recording.findByPk(recording,{attributes:["duration"],transaction});
      if(!rec) return false;
      const params={transaction,replacements:{id,recording,seconds,covered}};
      await sequelize.query(`INSERT INTO "ReplayVisits"(id,recording) VALUES(:id,:recording)
        ON CONFLICT(id) DO NOTHING`,params);
      const [[visit]]=await sequelize.query(`SELECT *,extract(epoch FROM now()-started)::int elapsed
        FROM "ReplayVisits" WHERE id=:id AND recording=:recording FOR UPDATE`,params);
      if(!visit || seconds>visit.elapsed+2) return false;
      const duration=rec.duration || Infinity;
      const qualified=visit.qualified || seconds>=Math.min(duration,5);
      const completed=qualified && covered>=duration*.9;
      await sequelize.query(`UPDATE "ReplayVisits" SET seconds=greatest(seconds,:seconds),
        covered=greatest(covered,:covered),qualified=:qualified,completed=completed OR :completed WHERE id=:id`,
        {transaction,replacements:{id,seconds,covered,qualified,completed}});
      if(qualified&&!visit.qualified) {
        await sequelize.query(`UPDATE "Recordings" SET play_count=coalesce(play_count,0)+1 WHERE id=:recording`,params);
      }
      return true;
    });
    return res.sendStatus(ok ? 204 : 400);
  } catch(err) { next(err); }
}
async function replays(r) {
  return q(`SELECT rec.id,rec.title,rec.artist,rec.duration,count(*)::int plays,
      round(sum(v.seconds)/60.0,2)::float minutes,round(avg(v.seconds)/60,2)::float "avgMinutes",
      count(*) FILTER(WHERE v.completed)::int completions,
      round(100.0*count(*) FILTER(WHERE v.completed)/count(*),1)::float "completionRate",
      a.title AS show
    FROM "ReplayVisits" v JOIN "Recordings" rec ON rec.id=v.recording
    LEFT JOIN "AudienceAirings" a ON a.id=rec."airingId"
    WHERE v.qualified AND v.started>= :from AND v.started< :until
    GROUP BY rec.id,a.title ORDER BY plays DESC,minutes DESC`,r);
}
module.exports={progress,replays};
