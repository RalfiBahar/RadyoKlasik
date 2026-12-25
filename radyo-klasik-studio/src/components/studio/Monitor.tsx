"use client";

import { useEffect, useRef, useState } from "react";
import { getStreamUrls, trackAudioUrl, type StreamUrls } from "@/lib/api";
import { deckPosition, type DeckSnapshot } from "@/lib/useDeck";
import { cuePosition, DEFAULT_LEAD_MS, formatLead, LEAD_STEP_MS, MAX_LEAD_MS } from "@/lib/useDeckLead";
import type { NowPlaying } from "@/lib/types";
import { Toggle } from "./TransportControls";
import CalibrationControl from "./CalibrationControl";

// Where the public stream lives. Dev sets NEXT_PUBLIC_STREAM_URL (Icecast on
// :8000); on the real server the API answers with stream.<domain>.
function envStreams(): StreamUrls | null {
  const mp3 = process.env.NEXT_PUBLIC_STREAM_URL;
  if (!mp3) return null;
  const base = mp3.replace(/\/stream$/, "");
  return { mp3, hd: `${base}/stream-hd`, low: `${base}/stream-low`, hls: `${base}/hls/live.m3u8` };
}

const QUALITIES: { key: "mp3" | "hd" | "low"; label: string }[] = [
  { key: "mp3", label: "MP3 128k" },
  { key: "hd", label: "HD (AAC 192k)" },
  { key: "low", label: "Low (64k)" },
];

// Two ways to listen in the studio:
//   LISTEN   — the public broadcast exactly as listeners hear it (incl. the
//              DJ's voice). It's buffered, so it runs several seconds late.
//   DECK OUT — music from the library file, advanced locally to compensate
//              for mic latency. Only one monitor plays at a time.
export default function Monitor({ nowPlaying, deck, leadMs, onLeadChange, token, mutedFor }: {
  nowPlaying: NowPlaying | null;
  token?: string | null;
  mutedFor?: string | null;
  deck?: DeckSnapshot | null;
  leadMs: number;
  onLeadChange: (ms: number) => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const appliedLead = useRef<number | null>(null);
  const seekDelay = useRef(0);
  const [mode, setMode] = useState<"off" | "listen" | "deck">("off");
  const [quality, setQuality] = useState<"mp3" | "hd" | "low">("mp3");
  const [streams, setStreams] = useState<StreamUrls | null>(envStreams());
  const [volume, setVolume] = useState(0.8);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (streams) return;
    getStreamUrls()
      .then(setStreams)
      .catch(() => setError("Couldn't find the stream address"));
  }, [streams]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);

  const stop = () => {
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    setMode("off");
  };

  const toggleListen = () => {
    if (mode === "listen") return stop();
    if (!streams) return setError("Couldn't find the stream address");
    setError(null);
    setMode("listen");
  };

  const trackId = nowPlaying?.trackId;
  const startedAt = nowPlaying?.startedAt;
  const toggleDeck = () => {
    if (mode === "deck") return stop();
    if (!trackId) return;
    setError(null);
    setMode("deck");
  };

  // Listen stays on the public stream through every music transport change.
  useEffect(() => {
    const el = audioRef.current;
    if (mode !== "listen" || !streams || !el) return;
    let active = true;
    el.src = `${streams[quality]}?t=${Date.now()}&rk_monitor=1`;
    el.play().catch(() => {
      if (!active) return;
      stop();
      setError("Can't play the broadcast. Is the stream online?");
    });
    return () => { active = false; };
  }, [mode, quality, streams]);

  // Paused music stays exactly at the chosen cue. Apply the lead only when
  // playing, including on resume and after a track change or station seek.
  useEffect(() => {
    const el = audioRef.current;
    if (mode !== "deck" || !el) return;
    if (!trackId) return stop();
    let active = true;
    const src = trackAudioUrl(trackId);
    if (el.getAttribute("src") !== src) {
      el.pause();
      el.src = src;
      el.load();
    }
    let settleTimer: number | undefined;
    const fileEnd = () => Math.min(
      Number.isFinite(el.duration) ? el.duration : Infinity,
      deck?.duration || Infinity
    );
    const targetNow = () =>
      cuePosition(deckPosition(deck, { startedAt }), fileEnd(), deck?.paused ? 0 : leadMs);

    // Browsers can report "playing" before the audio clock starts moving.
    // Measure that gap locally. Correct once per start/seek, never in a loop.
    const measureStart = () => {
      const start = performance.now();
      const position = el.currentTime;
      settleTimer = window.setTimeout(() => {
        if (el.paused || el.seeking || el.readyState < 2) return;
        const elapsed = (performance.now() - start) / 1000;
        const delay = elapsed - (el.currentTime - position);
        if (elapsed > 0.5 || delay < 0 || delay > 0.2) return;
        seekDelay.current = delay;
        const target = targetNow();
        if (Math.abs(target - el.currentTime) > 0.04 && target + delay < fileEnd()) {
          el.currentTime = target + delay;
        }
      }, 250);
    };
    const sync = () => {
      const target = targetNow();
      // The preview can finish before the mixer. Wait for the next file
      // instead of replaying the last beat or wrapping to the beginning.
      if (deck?.paused || target >= fileEnd()) {
        el.pause();
        if (Math.abs(el.currentTime - target) > 0.005) el.currentTime = target;
        return;
      }
      const drift = Math.abs(el.currentTime - target);
      // Apply even a single 50 ms adjustment. Ignore small clock jitter
      // between ordinary polls to avoid audible skips on steady playback.
      if (!el.paused && appliedLead.current === leadMs && drift < 0.09) return;
      appliedLead.current = leadMs;
      el.addEventListener("playing", measureStart, { once: true });
      el.currentTime = Math.min(fileEnd(), target + seekDelay.current);
      if (el.paused) {
        el.play().catch(() => {
          if (!active) return;
          stop();
          setError("Can't play the deck track.");
        });
      }
    };
    if (el.readyState >= 1) sync();
    else el.addEventListener("loadedmetadata", sync, { once: true });
    return () => {
      active = false;
      el.removeEventListener("loadedmetadata", sync);
      el.removeEventListener("playing", measureStart);
      window.clearTimeout(settleTimer);
    };
  }, [mode, trackId, deck, startedAt, leadMs]);

  return (
    <div className="card space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold text-slate-100">Monitor</span>
        <button
          onClick={toggleListen}
          aria-pressed={mode === "listen"}
          aria-label="Listen monitor"
          className={`btn ${mode === "listen" ? "bg-emerald-600 text-white" : "btn-ghost"}`}
        >
          {mode === "listen" ? "◉ LISTEN ON" : "○ LISTEN"}
        </button>
      </div>
      {mode !== "deck" && (
        <p className="text-xs leading-snug text-slate-400">
          Listen plays the delayed broadcast. Turn on Deck Out for music only and adjustable mic timing.
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Toggle label="Deck Out" on={mode === "deck"} onClick={toggleDeck} disabled={!trackId && mode !== "deck"} />
        <select
          className="input w-auto py-1 text-xs"
          value={quality}
          onChange={(e) => setQuality(e.target.value as typeof quality)}
          aria-label="Broadcast quality"
          disabled={mode === "deck"}
        >
          {QUALITIES.map((q) => (
            <option key={q.key} value={q.key}>
              {q.label}
            </option>
          ))}
        </select>
      </div>
      {!trackId && <p className="text-xs text-slate-400">Deck Out becomes available when a library track loads.</p>}
      {mode === "deck" && (
        <div className="space-y-1.5 border-y border-ink-700 py-2">
          <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
            <label htmlFor="deck-lead" className="font-semibold text-slate-200">
              Deck Out lead
            </label>
            <output htmlFor="deck-lead" className="font-semibold tabular-nums text-amber-400">
              {formatLead(leadMs)}
            </output>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="btn-ghost h-7 w-7 shrink-0 p-0"
              aria-label="Decrease lead by 50 milliseconds"
              disabled={leadMs === 0} onClick={() => onLeadChange(Math.max(0, leadMs - LEAD_STEP_MS))}>
              −
            </button>
            <input id="deck-lead" type="range" min={0} max={MAX_LEAD_MS} step={LEAD_STEP_MS}
              value={leadMs} aria-valuetext={formatLead(leadMs)}
              onChange={(e) => onLeadChange(Number(e.target.value))}
              className="min-w-0 flex-1 accent-brand" />
            <button type="button" className="btn-ghost h-7 w-7 shrink-0 p-0"
              aria-label="Increase lead by 50 milliseconds"
              disabled={leadMs === MAX_LEAD_MS} onClick={() => onLeadChange(Math.min(MAX_LEAD_MS, leadMs + LEAD_STEP_MS))}>
              +
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <span>Headphones only</span>
            <button type="button" className="font-semibold underline underline-offset-2 disabled:opacity-50"
              disabled={leadMs === DEFAULT_LEAD_MS} onClick={() => onLeadChange(DEFAULT_LEAD_MS)}>
              Reset
            </button>
          </div>
          <p className="text-xs leading-snug text-slate-400">
            If your voice sounds late in the recording, increase the lead. If early, decrease it.
          </p>
        </div>
      )}
      <div className="flex items-center gap-2">
        <span className="text-xs text-slate-500">Vol</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={volume}
          onChange={(e) => setVolume(Number(e.target.value))}
          className="w-full accent-brand"
          aria-label="Monitor volume"
        />
      </div>
      {mutedFor && mode !== "off" && <p className="text-xs font-semibold" role="status">Monitor muted during {mutedFor}</p>}
      {token && <CalibrationControl key={token} token={token} leadMs={leadMs} onApply={onLeadChange} />}
      {error && <p className="text-xs text-red-400">{error}</p>}
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <audio ref={audioRef} muted={!!mutedFor} preload="metadata" onError={() => mode !== "off" && setError("Playback stopped: the audio couldn't be loaded.")} />
    </div>
  );
}
