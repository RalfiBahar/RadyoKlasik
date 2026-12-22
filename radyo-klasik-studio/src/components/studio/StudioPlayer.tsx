"use client";

import { useEffect, useState } from "react";
import { getTrack } from "@/lib/api";
import type { DeckAction, NowPlaying } from "@/lib/types";
import { deckPosition, type DeckSnapshot } from "@/lib/useDeck";
import { cuePosition, DEFAULT_LEAD_MS, formatLead } from "@/lib/useDeckLead";
import { formatDuration } from "@/lib/format";
import { Badge } from "@/components/ui";
import Waveform from "./Waveform";

// The Virtual Studio now-playing card: artwork, title/artist, live waveform,
// elapsed/remaining, ON AIR/source badge.
export default function StudioPlayer({
  nowPlaying,
  onAir,
  source,
  deck,
  leadMs = DEFAULT_LEAD_MS,
  onControl,
  busy,
  error,
}: {
  nowPlaying: NowPlaying | null;
  onAir: boolean;
  source?: string | null;
  deck?: DeckSnapshot | null;
  leadMs?: number;
  onControl?: (action: DeckAction) => void;
  busy?: boolean;
  error?: string | null;
}) {
  const [fileDuration, setFileDuration] = useState<number | null>(null);
  const duration = deck?.duration || fileDuration;
  const [elapsed, setElapsed] = useState(0);
  const live = source === "live" || onAir;
  const trackId = nowPlaying?.trackId ?? null;

  // Fetch the track duration when the on-air track changes.
  useEffect(() => {
    let active = true;
    setFileDuration(null);
    if (!trackId || deck?.duration) return;
    getTrack(trackId)
      .then((t) => active && setFileDuration(t.duration ?? null))
      .catch(() => active && setFileDuration(null));
    return () => {
      active = false;
    };
  }, [trackId, deck?.duration]);

  const startedAt = nowPlaying?.startedAt;
  useEffect(() => {
    const compute = () => setElapsed(deckPosition(deck, { startedAt }));
    compute();
    if (deck?.paused) return;
    const id = setInterval(compute, 100);
    return () => clearInterval(id);
  }, [deck, startedAt]);

  const progress = duration ? Math.min(1, elapsed / duration) : 0;
  const remaining = duration ? Math.max(0, duration - elapsed) : null;
  // The black line and seek gestures always use the actual station clock.
  const cue =
    trackId && duration && duration > 0 && !deck?.paused && leadMs > 0
      ? cuePosition(elapsed, duration, leadMs) / duration
      : null;

  return (
    <div className="card">
      <div className="flex items-start gap-2 sm:gap-4">
        <div className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-ink-700 text-3xl text-slate-500 sm:h-24 sm:w-24 sm:text-4xl">
          {nowPlaying?.thumb ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={nowPlaying.thumb} alt="" className="h-full w-full object-cover" />
          ) : (
            "♫"
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {live ? (
              <Badge tone="red">● ON AIR · LIVE</Badge>
            ) : nowPlaying ? (
              <Badge tone="brand">{source || "autodj"}</Badge>
            ) : (
              <Badge tone="neutral">OFF AIR · SILENT</Badge>
            )}
            {deck?.paused && <span className="text-xs font-semibold text-amber-400">MUSIC PAUSED</span>}
          </div>
          <div className="mt-1 truncate text-xl font-bold text-slate-100">
            {nowPlaying?.title || "Nothing on air"}
          </div>
          <div className="truncate text-sm text-slate-400">
            {nowPlaying?.artist || "—"}
            {nowPlaying?.album ? ` — ${nowPlaying.album}` : ""}
          </div>
        </div>
        <div className="text-right text-sm tabular-nums text-slate-300">
          <div className="text-xs uppercase text-slate-500">Remaining</div>
          <div className="text-lg font-semibold">
            {remaining != null ? `-${formatDuration(remaining)}` : live ? "LIVE" : "--:--"}
          </div>
        </div>
      </div>

      <div className="mt-4">
        <Waveform
          key={deck?.key ?? trackId}
          trackId={trackId}
          duration={deck?.duration}
          onSeek={deck?.duration && onControl && !busy && !deck.transitioning
            ? (position) => onControl({ action: "seek", position })
            : undefined}
          progress={progress}
          live={live && !trackId}
          cue={cue}
        />
        <div className="mt-1 flex justify-between text-xs tabular-nums text-slate-500">
          <span>{formatDuration(elapsed)}</span>
          <span>{duration ? formatDuration(duration) : "--:--"}</span>
        </div>
        {onControl && deck && (
          <div className="mt-2 flex items-center gap-3">
            <button
              className={deck.paused ? "btn-primary shrink-0" : "btn-ghost shrink-0"}
              disabled={busy || deck.transitioning}
              onClick={() => onControl({ action: deck.paused ? "resume" : "pause" })}
            >
              <span aria-hidden="true">{deck.paused ? "▶" : "Ⅱ"}</span>
              {deck.paused ? "Resume music" : "Pause music"}
            </button>
            <p className="text-xs leading-snug text-slate-400">
              {deck.transitioning ? "Crossfading… Controls return when the tracks finish mixing."
                : deck.duration > 0 ? "Click or drag to seek. These controls change the broadcast."
                : "Changes affect everyone."}
            </p>
          </div>
        )}
        {deck?.paused && (
          <p role="status" className="mt-2 text-xs text-amber-400">
            {live ? "Mic stays live. Music resumes when the mic disconnects."
              : "Listeners hear silence. Music resumes after a minute without a connected DJ panel."}
          </p>
        )}
        {error && <p role="alert" className="mt-1 text-xs text-red-400">{error}</p>}
        {cue != null && cue < 1 && (
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-amber-400/80">
            <span className="inline-block h-2 w-[2px] bg-amber-400/90" />
            Amber shows your {formatLead(leadMs)} lead. With Deck Out on, speak on the beat.
          </div>
        )}
      </div>
    </div>
  );
}
