"use client";

import { useEffect, useRef, useState } from "react";
import {
  apiFetch,
  downloadAnalyticsCsv,
  getDevices,
  getHourly,
  getListenersReport,
  getMonthlyTracks,
  getRegional,
  getTrackReport,
} from "@/lib/api";
import type {
  DeviceRow,
  HourlyRow,
  ListenersReport,
  MonthlyRow,
  RegionalRow,
  TrackReportRow,
} from "@/lib/types";
import { AudienceReports, quality } from "./AudienceReports";
import { countryFlag, countryName } from "@/lib/geo";
import { EmptyState, ErrorText, Spinner, StatCard } from "@/components/ui";

// Phase 6 analytics (RadioJar parity): Listeners / Track reports / Monthly
// tracks, period selector, KPI row, listeners-over-time, hourly, devices,
// regional, CSV export. All periods are in the station timezone.

const TABS = ["Listeners", "Shows & DJs", "Recordings", "Track reports", "Monthly reports"] as const;
type Tab = (typeof TABS)[number];

const PERIODS: { value: string; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

export default function AnalyticsCharts() {
  const [tab, setTab] = useState<Tab>("Listeners");
  const [period, setPeriod] = useState("today");
  const [error, setError] = useState<string | null>(null);

  const [picker,setPicker]=useState("today");
  const [first,setFirst]=useState("");
  const [last,setLast]=useState("");
  const [compare,setCompare]=useState("");
  const [refresh,setRefresh]=useState(0);
  const [trackType,setTrackType]=useState<"" | "song" | "jingle" | "commercial">("song");
  const [exportType,setExport]=useState("listeners");
  const invalid=picker==="custom" && (!first || !last || first>last);
  const selectedPeriod=picker==="custom" ? first+".."+last : period;

  return (
    <div className="min-w-0 space-y-4 p-3 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1 rounded-md bg-ink-800 p-1" role="tablist">
          {TABS.map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => {setError(null);setTab(t);}}
              className={`rounded px-3 py-1.5 text-sm ${
                tab === t ? "bg-brand text-white" : "text-slate-300 hover:bg-ink-700"
              }`}
            >
              {t}
            </button>
          ))}
        </div>
        {tab !== "Monthly reports" && <button className="btn-ghost" onClick={()=>setRefresh(n=>n+1)}>Refresh</button>}
      </div>
      {tab !== "Monthly reports" && <div className="flex flex-wrap items-center gap-2">
        <select className="input w-auto" value={picker} aria-label="Period" onChange={e=>{
          setPicker(e.target.value); if(e.target.value!=="custom") setPeriod(e.target.value);
        }}>
          {PERIODS.map(p=><option key={p.value} value={p.value}>{p.label}</option>)}
          <option value="custom">Custom dates</option>
        </select>
        {picker==="custom" && <>
          <label className="text-sm">From <input className="input w-auto" type="date" value={first} onChange={e=>setFirst(e.target.value)}/></label>
          <label className="text-sm">Through <input className="input w-auto" type="date" value={last} onChange={e=>setLast(e.target.value)}/></label>
        </>}
        {tab==="Listeners" && <>
          <select aria-label="Compare with" className="input w-auto" value={compare} onChange={e=>setCompare(e.target.value)}>
            <option value="">No comparison</option><option value="previous">Previous period</option>
            <option value="year">Previous year</option>
          </select>
          <select className="input ml-auto w-auto" aria-label="Export report" value={exportType} onChange={e=>setExport(e.target.value)}>
            {["listeners","summary","hourly","regional","devices","streams"].map(v=>
              <option key={v} value={v}>{v==="listeners"?"Timeline":v[0].toUpperCase()+v.slice(1)}</option>)}
          </select>
        </>}
        {(tab==="Listeners" || tab==="Track reports") &&
          <button className="btn-ghost" disabled={invalid}
            onClick={()=>downloadAnalyticsCsv(tab==="Listeners"?exportType:"tracks",selectedPeriod,tab==="Track reports"?trackType:undefined)
              .catch(e=>setError(e.message))}>Export CSV</button>}
      </div>}
      <ErrorText>{error}</ErrorText>
      {tab==="Monthly reports" ? <MonthlyTab onError={setError}/> :
        invalid ? <div className="card">Choose a start and end date in order.</div> :
        <div key={refresh+"-"+selectedPeriod} className="space-y-4">
          {tab === "Listeners" && <ListenersTab period={selectedPeriod} compare={compare} onError={setError} />}
          {tab === "Track reports" && <TracksTab period={selectedPeriod} type={trackType} setType={setTrackType} onError={setError} />}
          {(tab==="Shows & DJs"||tab==="Recordings") && <AudienceReports period={selectedPeriod} recordings={tab==="Recordings"} onError={setError}/>}
        </div>}
    </div>
  );
}

// --- Listeners --------------------------------------------------------------

function ListenersTab({ period, compare, onError }: { period: string; compare:string; onError: (e: string | null) => void }) {
  const [report, setReport] = useState<ListenersReport | null>(null);
  const [regional, setRegional] = useState<RegionalRow[]>([]);
  const [hourly, setHourly] = useState<HourlyRow[]>([]);
  const [previous,setPrevious]=useState<ListenersReport|null>(null);
  const [streams,setStreams]=useState<(DeviceRow & {mount:string})[]>([]);
  const [devices, setDevices] = useState<DeviceRow[]>([]);

  useEffect(() => {
    let active = true;
    setReport(null);
    onError(null);
    Promise.all([getListenersReport(period), getRegional(period), getHourly(period), getDevices(period),
      compare ? getListenersReport(period,compare) : null,
      apiFetch<{items:(DeviceRow & {mount:string})[]}>("/api/v1/analytics/streams",{query:{period}})])
      .then(([r, reg, h, d, prior, qualityRows]) => {
        if (!active) return;
        setReport(r);setPrevious(prior);setStreams(qualityRows.items);
        setRegional(reg.items);
        setHourly(h.items);
        setDevices(d.items);
      })
      .catch((e) => active && onError(e instanceof Error ? e.message : "Failed to load analytics"));
    return () => {
      active = false;
    };
  }, [period, compare, onError]);

  if (!report) return <Spinner label="Loading analytics…" />;
  const k = report.kpis;

  return (
    <>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-6">
        <StatCard label="Peak listeners" value={k.peakListeners??"—"} accent />
        <StatCard label="Avg listeners" value={k.avgListeners??"—"} />
        <StatCard label="Listening hours" value={report.samples?k.listeningHours:"—"} />
        <StatCard label="Sessions" value={k.totalSessions} hint={k.avgSessionsPerHour+" starts / hour"} />
        <StatCard label="Avg session" value={k.avgListeningMinutes+" min"} hint={k.uniqueListeners==null?"Daily archive":k.uniqueListeners+" estimated networks"} />
        <StatCard label="Data served" value={k.totalGb+" GB"} />
      </div>
      <div className="card text-sm">
        <b>{report.samples.toLocaleString()} of {report.expected.toLocaleString()} minutes sampled</b>
        <span className="ml-2 text-slate-400">Updated {new Date(report.generatedAt).toLocaleString("en-GB",{timeZone:report.timezone})} · {report.timezone}</span>
        {report.samples<report.expected && <p className="mt-1">Gaps indicate missing samples. Averages use observed minutes only.</p>}
        {report.archived && <p>Older days use anonymous totals. Detailed breakdowns and network estimates are limited to the retention window.</p>}
      </div>
      {previous && <section className="card">
        <h2 className="font-semibold">{compare==="year"?"Previous year":"Previous period"} · {new Date(previous.from).toLocaleDateString("en-GB",{timeZone:report.timezone})} – {new Date(Date.parse(previous.until)-1).toLocaleDateString("en-GB",{timeZone:report.timezone})}</h2>
        {!previous.samples && !previous.kpis.totalSessions ? <EmptyState>No data for comparison.</EmptyState> :
          <div className="mt-2 grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
            {(["peakListeners","avgListeners","listeningHours","totalSessions"] as const).map((key,i)=>{
              const v=previous.kpis[key], now=k[key];
              const delta=now!=null && v ? (now-v)*100/v : null;
              return <div key={key}>{["Peak","Average","Hours","Sessions"][i]} <b>{v??"—"}</b> → <b>{now??"—"}</b>
                {delta!=null && <span> ({delta>0?"+":""}{delta.toFixed(1)}%)</span>}</div>;
            })}
          </div>}
        <p className="mt-2 text-xs text-slate-400">{previous.samples} of {previous.expected} minutes sampled in comparison period</p>
      </section>}
      <section className="card">
        <SectionTitle
          title="Listeners over time"
          hint={`Average concurrent listeners per ${report.bucket} · ${report.timezone}`}
        />
        <AreaChart report={report} />
      </section>

      <div className="grid gap-4 lg:grid-cols-3">
        <section className="card">
          <SectionTitle title="Countries" hint="Sessions by listener country" />
          <BarList
            rows={[...regional]
              .sort((a, b) => Number(a.country == null) - Number(b.country == null))
              .map((r) => ({
              key: r.country || "unknown",
              label: `${countryFlag(r.country)} ${countryName(r.country)}`,
              value: r.sessions,
              detail: `${r.pct}% · ${r.uniqueListeners} unique · ${r.listeningHours} h`,
            }))}
            empty="No finished sessions in this period yet."
          />
        </section>
        <section className="card">
          <SectionTitle title="Devices" hint="Sessions by listening device" />
          <BarList
            rows={devices.map((d) => ({
              key: d.device,
              label: d.device,
              value: d.sessions,
              detail: `${d.pct}% · avg ${d.avgListeningMinutes} min`,
            }))}
            empty="No finished sessions in this period yet."
          />
        </section>
        <section className="card">
          <SectionTitle title="Stream quality" hint="Sessions by stream"/>
          <BarList rows={streams.map(d=>({key:d.mount,label:quality(d.mount),value:d.sessions,
            detail:d.pct+"% · avg "+d.avgListeningMinutes+" min"}))} empty="No stream sessions yet."/>
        </section>
      </div>

      <section className="card">
        <SectionTitle title="By hour of day" hint="Average concurrent listeners · sessions started" />
        <HourlyChart rows={hourly} />
        <details className="mt-3 overflow-x-auto">
          <summary className="cursor-pointer text-xs text-slate-400">Show table</summary>
          <table className="mt-2 w-full text-xs tabular-nums">
            <thead className="text-left text-slate-500">
              <tr>
                <th className="py-1">Hour</th>
                <th>Avg listeners</th>
                <th>Peak</th>
                <th>Sessions</th>
                <th>Avg minutes</th>
                <th>Hours</th>
              </tr>
            </thead>
            <tbody className="text-slate-300">
              {hourly.map((h) => (
                <tr key={h.hour} className="border-t border-ink-700">
                  <td className="py-1">{String(h.hour).padStart(2, "0")}:00</td>
                  <td>{h.avgListeners??"—"}</td>
                  <td>{h.peakListeners??"—"}</td>
                  <td>{h.sessions}</td>
                  <td>{h.avgListeningMinutes}</td>
                  <td>{h.listeningHours}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </section>
      <p className="text-xs text-slate-500">
        Sessions through the HTTPS stream are counted when the listener disconnects; listener
        counts and hours come from per-minute snapshots. Country data: GeoLite2 by MaxMind.
      </p>
    </>
  );
}

function SectionTitle({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="mb-3">
      <h2 className="text-sm font-semibold text-slate-100">{title}</h2>
      {hint && <p className="text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

function formatBucket(t: string, bucket: "hour" | "day") {
  // The API returns station-local wall time without an offset.
  const d = new Date(t.replace(" ", "T").replace(/Z?$/, "Z"));
  return bucket === "hour"
    ? `${String(d.getUTCHours()).padStart(2, "0")}:00`
    : d.toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}

function AreaChart({ report }: { report: ListenersReport }) {
  const [hover, setHover] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(800);
  // Draw at the container's real width so text isn't scaled.
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(320, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const data = report.series;
  if (data.length === 0) return <EmptyState>No listener data recorded for this period yet.</EmptyState>;

  const H = 200;
  const pad = { l: 32, r: 28, t: 8, b: 22 };
  const max = Math.max(1, ...data.map((d) => d.peak??0));
  const x = (i: number) => pad.l + (data.length === 1 ? 0.5 : i / (data.length - 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / max) * (H - pad.t - pad.b);
  const lines:string[]=[];
  data.forEach((d,i)=>{
    if (d.avg==null) return;
    if (data[i-1]?.avg==null) lines.push("");
    lines[lines.length-1]+=(lines[lines.length-1]?" L":"M")+x(i)+","+y(d.avg);
  });
  const ticks = [0, Math.round(max / 2), max].filter((v, i, a) => a.indexOf(v) === i);
  const labelEvery = Math.max(1, Math.ceil(data.length / Math.max(4, W / 90)));
  // With only a few buckets (e.g. early in "today") a line alone is invisible.
  const showPoints = data.length <= 12;

  return (
    <div className="relative" ref={boxRef}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        className="block max-w-full"
        role="img"
        aria-label="Average concurrent listeners over time"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = ((e.clientX - rect.left) / rect.width) * W;
          let best = 0;
          data.forEach((_, i) => {
            if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i;
          });
          setHover(best);
        }}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="#E3EEE8" />
            <text x={pad.l - 6} y={y(t) + 3} textAnchor="end" fontSize="10" fill="#56645D">
              {t}
            </text>
          </g>
        ))}
        {lines.map((line,i)=><path key={i} d={line} fill="none" stroke="#0A7757" strokeWidth="2" strokeLinejoin="round"/>)}
        {data.map((d,i)=>d.avg!=null && (showPoints || (data[i-1]?.avg==null && data[i+1]?.avg==null)) &&
          <circle key={d.t} cx={x(i)} cy={y(d.avg)} r="3" fill="#0A7757"/>)}
        {data.map((d, i) =>
          i % labelEvery === 0 ? (
            <text
              key={d.t}
              x={x(i)}
              y={H - 6}
              textAnchor={i === data.length - 1 && i > 0 ? "end" : i === 0 ? "start" : "middle"}
              fontSize="10"
              fill="#56645D"
            >
              {formatBucket(d.t, report.bucket)}
            </text>
          ) : null
        )}
        {hover != null && data[hover] && (
          <g>
            <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={y(0)} stroke="#A2B0A9" strokeDasharray="3 3" />
            <circle cx={x(hover)} opacity={data[hover].avg==null?0:1} cy={y(data[hover].avg??0)} r="4" fill="#111111" stroke="#FFFFFF" strokeWidth="2" />
          </g>
        )}
      </svg>
      {hover != null && data[hover] && (
        <div
          className="pointer-events-none absolute top-0 whitespace-nowrap rounded-md border border-ink-600 bg-ink-900 px-2 py-1 text-xs text-slate-200 shadow"
          style={{
            left: x(hover),
            // Keep the tooltip inside the chart near either edge.
            transform:
              x(hover) > W - 120 ? "translateX(-100%)" : x(hover) < 120 ? "none" : "translateX(-50%)",
          }}
        >
          <div className="font-semibold">{formatBucket(data[hover].t, report.bucket)}</div>
          <div>{data[hover].avg==null?"No samples":"Avg "+data[hover].avg+" · Peak "+data[hover].peak}</div>
        </div>
      )}
    </div>
  );
}

function HourlyChart({ rows }: { rows: HourlyRow[] }) {
  const max = Math.max(1, ...rows.map((r) => r.avgListeners ?? 0));
  return (
    <div className="flex h-32 items-end gap-[2px]" role="img" aria-label="Average listeners by hour of day">
      {rows.map((r) => (
        <div key={r.hour} className="group relative flex h-full flex-1 flex-col justify-end">
          <div className="flex flex-1 flex-col justify-end">
            <div
              className="rounded-t bg-brand/70 group-hover:bg-brand"
              style={{ height: `${Math.max(r.avgListeners ? 2 : 0, ((r.avgListeners??0) / max) * 100)}%` }}
            />
          </div>
          <div className="mt-1 text-center text-[9px] tabular-nums text-slate-500">
            {/* Every bar gets the label row so all bars share one baseline. */}
            {r.hour % 3 === 0 ? String(r.hour).padStart(2, "0") : "\u00a0"}
          </div>
          <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-ink-600 bg-ink-900 px-2 py-1 text-xs text-slate-200 group-hover:block">
            {String(r.hour).padStart(2, "0")}:00 · avg {r.avgListeners??"No samples"} · {r.sessions} sessions
          </div>
        </div>
      ))}
    </div>
  );
}

function BarList({
  rows,
  empty,
}: {
  rows: { key: string; label: string; value: number; detail: string }[];
  empty: string;
}) {
  if (rows.length === 0) return <EmptyState>{empty}</EmptyState>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="max-h-64 space-y-2 overflow-auto">
      {rows.map((r) => (
        <li key={r.key} title={r.detail}>
          <div className="mb-0.5 flex justify-between text-sm">
            <span className="truncate text-slate-200">{r.label}</span>
            <span className="tabular-nums text-slate-400">{r.value}</span>
          </div>
          <div className="h-2 rounded bg-ink-700">
            <div className="h-full rounded bg-brand/80" style={{ width: `${(r.value / max) * 100}%` }} />
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">{r.detail}</div>
        </li>
      ))}
    </ul>
  );
}

// --- Track reports ------------------------------------------------------------

function TracksTab({ period, onError,type,setType }: { type:""|"song"|"jingle"|"commercial";setType:(t:""|"song"|"jingle"|"commercial")=>void; period: string; onError: (e: string | null) => void }) {
  const [rows, setRows] = useState<TrackReportRow[] | null>(null);


  useEffect(() => {
    let active = true;
    setRows(null);
    getTrackReport(period, type || undefined)
      .then((r) => active && setRows(r.items))
      .catch((e) => active && onError(e instanceof Error ? e.message : "Failed to load"));
    return () => {
      active = false;
    };
  }, [period, type, onError]);

  return (
    <section className="card space-y-3 overflow-x-auto">
      <div className="flex items-center justify-between">
        <SectionTitle title="Most played" hint="From the on-air play history" />
        <select className="input w-auto" value={type} onChange={(e) => setType(e.target.value as typeof type)} aria-label="Track type">
          <option value="song">Songs</option>
          <option value="jingle">Jingles</option>
          <option value="commercial">Commercials</option>
          <option value="">All</option>
        </select>
      </div>
      {rows == null ? (
        <Spinner label="Loading…" />
      ) : rows.length === 0 ? (
        <EmptyState>Nothing played in this period.</EmptyState>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="py-2">#</th>
              <th>Title</th>
              <th>Artist</th>
              <th className="text-right">Plays</th>
              <th className="text-right">Requested</th>
              <th className="text-right">Last played</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.trackId} className="border-t border-ink-700">
                <td className="py-2 text-slate-500">{i + 1}</td>
                <td className="text-slate-100">{r.title}</td>
                <td className="text-slate-400">{r.artist || "—"}</td>
                <td className="text-right tabular-nums text-slate-200">{r.plays}</td>
                <td className="text-right tabular-nums text-slate-400">{r.requested}</td>
                <td className="text-right text-slate-400">
                  {new Date(r.lastPlayed).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// --- Monthly tracks -----------------------------------------------------------

function MonthlyTab({ onError }: { onError: (e: string | null) => void }) {
  const [rows, setRows] = useState<MonthlyRow[] | null>(null);

  useEffect(() => {
    getMonthlyTracks(12)
      .then((r) => setRows(r.items))
      .catch((e) => onError(e instanceof Error ? e.message : "Failed to load"));
  }, [onError]);

  return (
    <section className="card space-y-3 overflow-x-auto">
      <form className="flex flex-wrap items-end gap-2" onSubmit={e=>{
        e.preventDefault();
        const month=String(new FormData(e.currentTarget).get("month"));
        downloadAnalyticsCsv("summary",month).catch(err=>onError(err.message));
      }}>
        <label className="text-sm">Month<input required type="month" name="month" className="input"/></label>
        <button className="btn-primary">Download monthly report</button>
      </form>
      <SectionTitle title="Monthly reports" hint="Track plays and downloadable station summaries for each month" />
      {rows == null ? (
        <Spinner label="Loading…" />
      ) : rows.length === 0 ? (
        <EmptyState>No play history yet.</EmptyState>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-slate-500">
            <tr>
              <th className="py-2">Month</th>
              <th className="text-right">Plays</th>
              <th className="text-right">Different tracks</th>
              <th className="pl-6">Most played</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.month} className="border-t border-ink-700">
                <td className="py-2 text-slate-100">{m.month}</td>
                <td className="text-right tabular-nums text-slate-200">{m.plays}</td>
                <td className="text-right tabular-nums text-slate-400">{m.distinctTracks}</td>
                <td className="pl-6 text-slate-300">
                  {m.topTrack ? `${m.topTrack.title}${m.topTrack.artist ? ` — ${m.topTrack.artist}` : ""} (${m.topTrack.plays})` : "—"}
                </td>
                <td className="text-right">
                  <button
                    className="btn-ghost px-2 py-1 text-xs"
                    onClick={() =>
                      downloadAnalyticsCsv("tracks", m.month).catch((e) =>
                        onError(e instanceof Error ? e.message : "Export failed")
                      )
                    }
                  >
                    Tracks CSV
                  </button>
                  <button className="btn-ghost ml-1 text-xs" onClick={()=>downloadAnalyticsCsv("summary",m.month).catch(e=>onError(e.message))}>Summary CSV</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
