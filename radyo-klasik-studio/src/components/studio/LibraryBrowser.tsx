"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { addToQueue, listTracks, trackAudioUrl } from "@/lib/api";
import type { Track, TrackType } from "@/lib/types";
import { useDebouncedValue } from "@/lib/hooks";
import { formatDuration } from "@/lib/format";
import { LIBRARY_TRACK } from "@/lib/queueDrag";

type TypeFilter = "all" | TrackType;
const TABS: { key: TypeFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "song", label: "Songs" },
  { key: "jingle", label: "Jingles" },
  { key: "commercial", label: "Commercials" },
];

// Left "Stations library" panel: browse + search + add to queue / play next.
export default function LibraryBrowser({
  onQueued,
  preview,
  onPreview,
}: {
  onQueued?: () => void;
  preview: Track | null;
  onPreview: (track: Track | null) => void;
}) {
  const [type, setType] = useState<TypeFilter>("all");
  const [search, setSearch] = useState("");
  const [tracks, setTracks] = useState<Track[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const debounced = useDebouncedValue(search, 300);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await listTracks(
          {
            type: type === "all" ? undefined : type,
            q: debounced || undefined,
            pageSize: 100,
            sort: "title",
            order: "ASC",
          },
          signal
        );
        if (signal?.aborted) return;
        setTracks(res.items);
        setError(null);
      } catch (err) {
        if (signal?.aborted) return;
        setTracks([]);
        setError(err instanceof Error ? err.message : "Could not load the library");
      }
    },
    [type, debounced]
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const enqueue = async (track: Track, playNext: boolean) => {
    setBusyId(track.id);
    setError(null);
    try {
      await addToQueue(playNext ? { trackId: track.id, position: 0 } : { trackId: track.id });
      onQueued?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add track to queue");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-ink-700 p-3">
        <div className="mb-2 flex items-center justify-between gap-1 text-xs text-slate-400">
          <span className="font-semibold uppercase">Station library</span>
          <span className="flex items-center gap-1"><Headphones /> Preview</span>
        </div>
        <input
          className="input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search…"
          aria-label="Search studio library"
        />
        <div className="mt-2 flex flex-wrap gap-1">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setType(t.key)}
              className={`rounded px-2 py-1 text-xs ${
                type === t.key
                  ? "bg-brand text-white"
                  : "bg-ink-700 text-slate-300 hover:bg-ink-600"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {preview && (
        <TrackPreview key={preview.id} track={preview} onClose={() => onPreview(null)} onError={() => {
          setError("Preview failed. Check this track and try again.");
          onPreview(null);
        }} />
      )}
      {error && <p role="alert" className="px-3 py-2 text-xs text-red-400">{error}</p>}
      <ul className="flex-1 overflow-y-auto scroll-thin">
        {tracks.map((t) => (
          <li
            key={t.id}
            draggable={busyId !== t.id}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "copy";
              e.dataTransfer.setData(LIBRARY_TRACK, t.id);
            }}
            title="Drag to the Next queue"
            className={`flex cursor-grab items-center gap-1 border-b border-ink-800 px-2 py-2 hover:bg-ink-800/60 active:cursor-grabbing ${preview?.id === t.id ? "bg-brand/10" : ""}`}
          >
            <span aria-hidden className="hidden text-slate-500 lg:inline">⠿</span>
            <button
              aria-label={`Preview ${t.title}`}
              title={preview?.id === t.id ? "Stop preview" : "Preview in headphones"}
              aria-pressed={preview?.id === t.id}
              className="btn-ghost h-8 w-8 shrink-0 p-0 aria-pressed:bg-brand aria-pressed:text-white"
              onClick={() => {
                setError(null);
                onPreview(preview?.id === t.id ? null : t);
              }}
            >
              {preview?.id === t.id ? "■" : <Headphones />}
            </button>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm text-slate-100">{t.title}</div>
              <div className="truncate text-xs text-slate-500">
                {t.artist || "—"} · {formatDuration(t.duration)}
              </div>
            </div>
            <button
              className="btn-ghost px-2 py-1 text-xs"
              disabled={busyId === t.id}
              onClick={() => enqueue(t, true)}
              title="Play next"
              aria-label={`Play next ${t.title}`}
            >
              ⏭
            </button>
            <button
              className="btn-primary px-2 py-1 text-xs"
              disabled={busyId === t.id}
              onClick={() => enqueue(t, false)}
              title="Add to queue"
              aria-label={`Add ${t.title} to queue`}
            >
              + Add
            </button>
          </li>
        ))}
        {tracks.length === 0 && (
          <li className="px-3 py-6 text-center text-sm text-slate-500">
            No tracks.
          </li>
        )}
      </ul>
    </div>
  );
}

function Headphones() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3 16v-4a9 9 0 0 1 18 0v4" />
      <rect x="3" y="13" width="5" height="8" rx="1.5" />
      <rect x="16" y="13" width="5" height="8" rx="1.5" />
    </svg>
  );
}

// A separate local player. Seeking here never calls the on-air deck API.
function TrackPreview({ track, onClose, onError }: {
  track: Track;
  onClose: () => void;
  onError: () => void;
}) {
  const player = useRef<HTMLAudioElement>(null);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(track.duration || 0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(0.65);
  useEffect(() => {
    const audio = player.current!;
    audio.volume = 0.65;
    // Mobile browsers may require another tap before playing.
    void audio.play().catch(() => {
      if (audio === player.current && audio.paused) setPlaying(false);
    });
    return () => audio.pause();
  }, []);

  return (
    <div className="space-y-1 border-b border-ink-700 bg-white p-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate font-semibold">{track.title}</span>
        <button className="shrink-0 px-1 py-1 underline" onClick={onClose}>Stop preview</button>
      </div>
      <div className="flex items-center gap-2">
        <button className="btn-primary h-7 w-7 shrink-0 p-0" aria-label={playing ? "Pause preview" : "Play preview"}
          onClick={() => {
            const audio = player.current!;
            if (audio.paused) void audio.play().catch(onError);
            else audio.pause();
          }}>
          {playing ? "Ⅱ" : "▶"}
        </button>
        <input type="range" aria-label="Seek preview" className="min-w-0 flex-1 accent-brand"
          min={0} max={duration} step={0.1} value={position} disabled={!duration}
          aria-valuetext={formatDuration(position)}
          onChange={event => {
            player.current!.currentTime = Number(event.target.value);
            setPosition(Number(event.target.value));
          }} />
        <span className="tabular-nums">{formatDuration(position)} / {formatDuration(duration)}</span>
      </div>
      <div className="flex items-center justify-between gap-2 text-slate-400">
        <span>Private · Use headphones</span>
        <label className="flex items-center gap-1">Vol
          <input type="range" aria-label="Preview volume" className="w-16 accent-brand"
            min={0} max={1} step={0.05} value={volume} onChange={e => {
              player.current!.volume = Number(e.target.value);
              setVolume(Number(e.target.value));
            }} />
        </label>
      </div>
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <audio ref={player} aria-label="Private track preview" src={trackAudioUrl(track.id)}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onTimeUpdate={e => setPosition(e.currentTarget.currentTime)}
        onLoadedMetadata={e => {
          if (Number.isFinite(e.currentTarget.duration)) setDuration(e.currentTarget.duration);
        }}
        onEnded={onClose} onError={onError} />
    </div>
  );
}
