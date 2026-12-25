"use client";

import { useEffect, useState } from "react";
import { apiFetch, downloadAnalyticsCsv } from "@/lib/api";
import { countryFlag, countryName } from "@/lib/geo";
import type { LiveAnalytics } from "@/lib/types";
import { EmptyState, Spinner } from "@/components/ui";

const qualities: Record<string, string> = {
  "/stream": "Standard · 128 kbps", "/stream-hd": "HD · 192 kbps",
  "/stream-low": "Low · 64 kbps", "/hls": "Adaptive · HLS",
};
export const quality = (name: string | null) => name ? qualities[name] || name : "Unknown";

export function LiveBreakdown({data}: {data: NonNullable<LiveAnalytics["breakdown"]>}) {
  return <section className="card">
    <h2 className="font-semibold">Listening now</h2>
    <p className="mb-3 text-xs text-slate-400">Active connections · refreshed every five seconds</p>
    <div className="grid gap-5 md:grid-cols-3">
      {(["countries","devices","streams"] as const).map(key => <div key={key}>
        <h3 className="mb-2 text-xs font-semibold uppercase text-slate-400">{key}</h3>
        <ul className="max-h-44 overflow-auto text-sm">
          {data[key].length === 0 && <li>None online</li>}
          {data[key].map(({name,listeners}) => <li key={name || "unknown"} className="flex justify-between border-t border-ink-700 py-1">
            <span>{key === "countries" ? countryFlag(name)+" "+countryName(name) :
              key === "streams" ? quality(name) : name}</span><b>{listeners}</b>
          </li>)}
        </ul>
      </div>)}
    </div>
  </section>;
}

type Programme = {
  id: string; kind: "schedule"|"mic"; title: string; begins: string; ends: string; airings: number;
  hosts: {id:string; name:string}[]; networks:number; samples:number; regions:string[]|null;
  peak:number|null; mean:number|null; hours:number|null; sessionMinutes:number|null; sessions:number;
  replays:number; trend: {at:string; listeners:number}[]|null;
};
type Replay = { id:string; title:string; artist:string; show:string|null; plays:number; minutes:number;
  avgMinutes:number; completions:number; completionRate:number };

function time(value: string, tz:string, date = true) {
  return new Date(value).toLocaleString("en-GB", {timeZone:tz, ...(date ? {day:"numeric", month:"short", year:"numeric"} : {}),
    hour:"2-digit", minute:"2-digit"});
}

function Trend({data,tz}: {data:Programme; tz:string}) {
  const points = data.trend || [];
  if (!points.length) return <EmptyState>No minute samples in this window.</EmptyState>;
  const start=Date.parse(data.begins);
  const span=Math.max(Date.parse(data.ends)-start,60000);
  const scale=Math.max(data.peak || 0,1);
  return <div className="mt-3">
    <div className="mb-2 flex justify-between text-xs"><span>Concurrent listeners per minute</span><b>Peak {data.peak}</b></div>
    <svg className="h-20 w-full rounded bg-ink-800" viewBox="0 0 1000 80" preserveAspectRatio="none" role="img" aria-label="Audience throughout broadcast">
      {points.map(p => {
        const height=2+76*p.listeners/scale;
        return <rect key={p.at} x={1000*(Date.parse(p.at)-start)/span} width={Math.max(1,60000000/span)} y={80-height} height={height}
          fill={p.listeners ? "#0B8562" : "#92A6A0"}><title>{time(p.at,tz,false)} · {p.listeners}</title></rect>;
      })}
    </svg>
    <div className="flex justify-between text-xs text-slate-400"><span>{time(data.begins,tz,false)}</span>
      <span>{data.samples} samples</span><span>{time(data.ends,tz,false)}</span></div>
  </div>;
}

export function AudienceReports({period,recordings,onError}:{
  period:string; recordings:boolean; onError:(e:string|null)=>void;
}) {
  const [group,setGroup]=useState("airings");
  const [reports,setReports]=useState<Programme[]|null>(null);
  const [visits,setVisits]=useState<Replay[]|null>(null);
  const [tz,setTz]=useState("UTC");
  const [search,setSearch]=useState("");
  const [kind,setKind]=useState("all");
  const report=recordings ? "replays" : group;
  useEffect(()=>{
    const controller=new AbortController();
    setReports(null); setVisits(null); onError(null);
    const options={query:{period,group},signal:controller.signal};
    const load=recordings ?
      apiFetch<{items:Replay[]}>("/api/v1/analytics/replays",options).then(r=>setVisits(r.items)) :
      apiFetch<{items:Programme[]; timezone:string}>("/api/v1/analytics/programmes",options).then(r=>{
        setReports(r.items);setTz(r.timezone);
      });
    load.catch(e=>{if(!controller.signal.aborted) onError(e.message);});
    return ()=>controller.abort();
  },[group,period,recordings,onError]);
  const filtered=reports?.filter(row=>(kind==="all" || kind===row.kind) &&
    [row.title,...row.hosts.map(h=>h.name)].join(" ").toLowerCase().includes(search.toLowerCase()));
  return <section className="card space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      {recordings ? <h2 className="font-semibold">Recording playback</h2> : <>
        <select className="input w-auto" aria-label="Group broadcasts" value={group} onChange={e=>{setGroup(e.target.value);setSearch("");}}>
          <option value="airings">Individual broadcasts</option><option value="shows">By show</option><option value="djs">By DJ</option>
        </select>
        <select className="input w-auto" aria-label="Airtime" value={kind} onChange={e=>setKind(e.target.value)}>
          <option value="all">All airtime</option><option value="schedule">Scheduled shows</option><option value="mic">Live mic</option>
        </select>
        <input type="search" aria-label="Find show or DJ" placeholder="Find show or DJ" className="input w-auto grow" value={search} onChange={e=>setSearch(e.target.value)}/>
      </>}
      <button className="btn-ghost" onClick={()=>downloadAnalyticsCsv(report,period,undefined,{kind,search}).catch(e=>onError(e.message))}>Export CSV</button>
    </div>
    {recordings ? <>
      <p className="text-sm text-slate-400">Web player visits with at least five seconds played. Completion requires listening to 90% of distinct audio. Seeking, requests and pauses add no listening time.</p>
      {!visits ? <Spinner label="Loading recordings…" /> : visits.length===0 ? <EmptyState>No qualifying plays for this period.</EmptyState> :
      <div className="overflow-x-auto"><table className="w-full text-right text-sm tabular-nums">
        <thead><tr><th className="text-left">Recording</th>{["Plays","Minutes","Avg min","Completed","Completion"].map(h=><th key={h} className="whitespace-nowrap px-2">{h}</th>)}</tr></thead>
        <tbody>{visits.map(r=><tr key={r.id} className="border-t border-ink-700">
          <td className="py-3 text-left"><b>{r.title}</b><div className="text-xs">{r.show || r.artist}</div></td>
          {[r.plays,r.minutes,r.avgMinutes,r.completions,r.completionRate+"%"].map((v,i)=><td key={i} className="px-2">{v}</td>)}
        </tr>)}</tbody>
      </table></div>}
    </> : <>
      <p className="text-sm text-slate-400">Scheduled shows credit each assigned host. Live mic segments credit the connected DJ separately and may overlap a show. Times use {tz}. Replays include subsequent plays of linked recordings.</p>
      {!filtered ? <Spinner label="Loading broadcasts…" /> : filtered.length===0 ? <EmptyState>No matching broadcasts. Attribution starts when tracking is enabled.</EmptyState> :
      filtered.map(row=><details key={row.kind+row.id} className="rounded-lg border border-ink-600 p-3">
        <summary className="cursor-pointer text-sm">
          <strong>{row.title}</strong> · {row.kind==="mic" ? "Live mic" : "Scheduled"} · {group==="airings" ?
            time(row.begins,tz)+" – "+time(row.ends,tz,false) : row.airings+" broadcasts"}
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 pl-4 text-xs">
            <span>Peak <b>{row.peak??"—"}</b></span><span>Average <b>{row.mean??"—"}</b></span>
            <span>Listener hours <b>{row.hours??"—"}</b></span><span>Networks <b>{row.networks}</b></span>
            <span>Replays <b>{row.replays}</b></span>
          </div>
        </summary>
        <div className="mt-3 border-t border-ink-700 pt-3 text-sm">
          {group==="airings" && <p>Hosts · {row.hosts.map(h=>h.name).join(", ") || "Unassigned"}</p>}
          <p>{row.sessions} overlapping sessions · {row.sessionMinutes??0} session minutes · {(row.regions || []).map(countryName).join(", ") || "No known countries"}</p>
          {group==="airings" && <Trend data={row} tz={tz}/>}
        </div>
      </details>)}
    </>}
  </section>;
}
