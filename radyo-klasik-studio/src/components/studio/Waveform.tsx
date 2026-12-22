"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { getWaveform } from "@/lib/api";
import { formatDuration } from "@/lib/format";
import type { WaveformJson } from "@/lib/types";

// Renders a track's waveform (Phase 1 /tracks/:id/waveform peaks) with an
// elapsed-progress overlay. Falls back to a flat placeholder while loading or
// when no track id is available (e.g. a live mic with no track marks).
export default function Waveform({
  trackId,
  progress = 0,
  bars = 96,
  live = false,
  cue = null,
  duration = 0,
  onSeek,
}: {
  trackId?: string | null;
  progress?: number;
  bars?: number;
  live?: boolean;
  duration?: number;
  onSeek?: (position: number) => void;
  // Normalized [0,1] position of the DJ's headphone cue.
  cue?: number | null;
}) {
  const [peaks, setPeaks] = useState<number[] | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const dragging = useRef<number | null>(null);

  const limit = Math.max(0, duration - 0.1);
  const clamp = (seconds: number) => Math.min(limit, Math.max(0, seconds));
  const pointerTime = (e: PointerEvent<HTMLDivElement>) => {
    const bounds = e.currentTarget.getBoundingClientRect();
    return clamp(((e.clientX - bounds.left) / Math.max(1, bounds.width)) * duration);
  };
  const cancel = () => {
    dragging.current = null;
    setPreview(null);
  };

  useEffect(() => {
    let active = true;
    setPeaks(null);
    if (!trackId) return;
    const controller = new AbortController();
    getWaveform(trackId, controller.signal)
      .then((w: WaveformJson) => {
        if (active) setPeaks(w.peaks || []);
      })
      .catch(() => {
        if (active) setPeaks(null);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [trackId]);

  // Down-sample the (up to 1000) peaks to `bars` columns.
  const columns = useMemo(() => {
    if (!peaks || peaks.length === 0) {
      // Placeholder shape.
      return Array.from({ length: bars }, (_, i) =>
        0.25 + 0.2 * Math.abs(Math.sin(i / 4))
      );
    }
    const out: number[] = [];
    const count = Math.min(peaks.length, bars);
    // Divide the whole file, including the tail of a partial final bucket.
    for (let i = 0; i < count; i++) {
      let max = 0;
      const end = Math.floor(((i + 1) * peaks.length) / count);
      for (let j = Math.floor((i * peaks.length) / count); j < end; j++) {
        if (peaks[j] > max) max = peaks[j];
      }
      out.push(max);
    }
    return out;
  }, [peaks, bars]);

  const playedIdx = Math.floor(columns.length * Math.min(1, Math.max(0, progress)));
  const showCue = cue != null && cue > 0 && cue < 1;

  return (
    <div
      className="relative flex h-16 items-center gap-[2px]"
      role={onSeek ? "group" : "img"}
      aria-label="Track waveform"
      data-testid="waveform"
    >
      {columns.map((v, i) => {
        const played = i < playedIdx;
        return (
          <div
            key={i}
            className={`flex-1 rounded-sm ${
              live
                ? "animate-pulse bg-red-500/70"
                : played
                ? "bg-brand"
                : "bg-ink-600"
            }`}
            style={{ height: `${Math.max(6, v * 100)}%` }}
          />
        );
      })}
      {trackId && (
        <div className="pointer-events-none absolute inset-y-0 w-px bg-slate-100"
          style={{ left: `${progress * 100}%` }} />
      )}
      {showCue && (
        // Amber tracks the headphones. Seeking always uses the station clock.
        <div
          className="pointer-events-none absolute inset-y-0 z-10 flex flex-col items-center"
          style={{ left: `${cue! * 100}%` }}
          title="Deck Out headphone position"
          data-testid="waveform-cue"
        >
          <div className="h-full w-[2px] bg-amber-400/90" />
          <span className="absolute -top-1 text-[10px] leading-none text-amber-400">
            ▼
          </span>
        </div>
      )}
      {onSeek && duration > 0 && (
        <div
          role="slider"
          tabIndex={0}
          aria-label="Seek on-air music"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={clamp(progress * duration)}
          aria-valuetext={formatDuration(progress * duration)}
          className="absolute inset-0 z-20 cursor-pointer touch-pan-y select-none rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand"
          onPointerDown={(e) => {
            if (e.button !== 0 || dragging.current !== null) return;
            dragging.current = e.pointerId;
            e.currentTarget.setPointerCapture(e.pointerId);
            setPreview(pointerTime(e));
          }}
          onPointerMove={(e) => {
            if (dragging.current === e.pointerId || (dragging.current === null && e.pointerType === "mouse")) {
              setPreview(pointerTime(e));
            }
          }}
          onPointerLeave={() => { if (dragging.current === null) setPreview(null); }}
          onPointerCancel={cancel}
          onLostPointerCapture={cancel}
          onPointerUp={(e) => {
            if (dragging.current !== e.pointerId) return;
            cancel();
            onSeek(pointerTime(e));
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") return cancel();
            const current = progress * duration;
            const steps: Record<string, number> = {
              ArrowLeft: current - 5, ArrowRight: current + 5,
              ArrowDown: current - 5, ArrowUp: current + 5, Home: 0, End: limit,
            };
            if (typeof steps[e.key] !== "number" || e.repeat) return;
            e.preventDefault();
            onSeek(clamp(steps[e.key]));
          }}
        >
          {preview != null && (
            <>
              <span className="pointer-events-none absolute inset-y-0 w-0.5 bg-brand"
                style={{ left: `${(preview / duration) * 100}%` }} />
              <span className="pointer-events-none absolute top-0 -translate-x-1/2 rounded bg-slate-100 px-1.5 py-0.5 text-xs font-semibold tabular-nums text-white"
                style={{ left: `clamp(1.8rem, ${(preview / duration) * 100}%, 100% - 1.8rem)` }}>
                {formatDuration(preview)}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
