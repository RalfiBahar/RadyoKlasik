"use client";

import { useEffect, useRef, useState } from "react";
import { controlSoundboard, getSoundboard, listTracks } from "@/lib/api";
import { formatDuration } from "@/lib/format";
import type { PlayingJingle, Track } from "@/lib/types";

const PAGE_SIZE = 6;

export default function Soundboard({ blocked }: { blocked?: string | null }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pads, setPads] = useState<Track[]>([]);
  const [total, setTotal] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [current, setCurrent] = useState<PlayingJingle | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const writing = useRef(false);
  const poll = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    listTracks({ type: "jingle", page, pageSize: PAGE_SIZE, sort: "title", order: "ASC" }, controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        setPads(result.items);
        setTotal(result.total);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPads([]);
        setError("Could not load jingles. Reopen the board to retry.");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, page]);

  const active = !!current;
  useEffect(() => {
    async function refresh() {
      if (writing.current || poll.current) return;
      const read = new AbortController();
      poll.current = read;
      try {
        const state = await getSoundboard(read.signal);
        if (!read.signal.aborted) {
          setCurrent(state);
          setOffline(false);
        }
      } catch {
        if (!read.signal.aborted) setOffline(true);
      } finally {
        if (poll.current === read) poll.current = null;
      }
    }
    refresh();
    const timer = setInterval(refresh, active ? 600 : open ? 1500 : 5000);
    return () => {
      clearInterval(timer);
      poll.current?.abort();
      poll.current = null;
    };
  }, [open, active]);

  async function trigger(track?: Track) {
    if (writing.current || (!track && !current)) return;
    poll.current?.abort();
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      setCurrent(await controlSoundboard(track
        ? { action: "play", trackId: track.id, volume }
        : { action: "stop", key: current!.key }));
      setOffline(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the jingle.");
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button className="flex items-center gap-2 text-sm font-semibold" onClick={() => setOpen(!open)}
          aria-expanded={open} aria-controls="jingle-pads">
          <span aria-hidden>{open ? "▾" : "▸"}</span> Jingle soundboard
        </button>
        {current ? (
          <div className="flex min-w-0 flex-1 items-center justify-end gap-2 text-xs">
            <span role="status" className="truncate font-semibold text-red-600">
              {offline ? "Last known" : current.playing ? "On air" : "Starting"} · {current.title}
              {current.playing && !offline ? " · " + formatDuration(Math.ceil(current.remaining)) : ""}
            </span>
            <button className="btn-danger shrink-0 px-2 py-1 text-xs" disabled={busy} onClick={() => trigger()}>Stop jingle</button>
          </div>
        ) : (
          <span className="text-xs text-slate-400">{open ? "Plays over music and mic" : "Play a clip on air"}</span>
        )}
      </div>
      {open && (
        <div id="jingle-pads" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-amber-400">Tap a pad to broadcast immediately</span>
            <label className="flex items-center gap-2 tabular-nums">
              Volume
              <input type="range" aria-label="Jingle volume" min={0.05} max={1} step={0.05} value={volume}
                disabled={busy || active} onChange={e => setVolume(Number(e.target.value))}
                className="w-20 accent-brand" />
              {Math.round(volume * 100)}%
            </label>
          </div>
          {blocked && <p className="text-xs text-amber-400">{blocked}</p>}
          {offline && <p role="alert" className="text-xs text-red-400">Soundboard unavailable. Reconnecting…</p>}
          {loading ? <p className="text-xs">Loading jingles…</p> : pads.length ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {pads.map((track, i) => (
                <button key={track.id} disabled={busy || !!blocked || active || offline}
                  className={`min-w-0 rounded-lg border px-3 py-2 text-left text-xs transition-colors enabled:hover:border-brand enabled:hover:bg-mint/20 disabled:opacity-60 ${current?.trackId === track.id ? "border-red-600 bg-red-50" : "border-ink-600 bg-ink-900"}`}
                  aria-label={`Play ${track.title} on air`} title={track.title} onClick={() => trigger(track)}>
                  <span className="flex justify-between tabular-nums text-slate-400">
                    <span>▶ {String((page - 1) * PAGE_SIZE + i + 1).padStart(2, "0")}</span>
                    <span>{formatDuration(track.duration)}</span>
                  </span>
                  <span className="mt-1 block truncate text-sm font-semibold">{track.title}</span>
                </button>
              ))}
            </div>
          ) : !error && <p className="text-xs">Add a track tagged Jingle in Media Library to create a pad.</p>}
          <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
            <span>Preview privately with the headphones in Station library.</span>
            {total > PAGE_SIZE && (
              <div className="flex shrink-0 items-center gap-2">
                <button className="btn-ghost px-2 py-1" aria-label="Previous jingles"
                  disabled={loading || page === 1} onClick={() => setPage(page - 1)}>‹</button>
                {page} / {Math.ceil(total / PAGE_SIZE)}
                <button className="btn-ghost px-2 py-1" aria-label="Next jingles"
                  disabled={loading || page * PAGE_SIZE >= total} onClick={() => setPage(page + 1)}>›</button>
              </div>
            )}
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
