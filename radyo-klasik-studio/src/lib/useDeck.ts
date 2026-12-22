"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { controlDeck, getDeck } from "./api";
import type { DeckAction, MusicDeck, NowPlaying, QueueState } from "./types";

export type DeckSnapshot = MusicDeck & { sampledAt: number };

export function deckPosition(deck?: DeckSnapshot | null, track?: Pick<NowPlaying, "startedAt"> | null) {
  if (!deck) return track?.startedAt ? Math.max(0, (Date.now() - Date.parse(track.startedAt)) / 1000) : 0;
  const elapsed = deck.paused ? 0 : Math.max(0, performance.now() - deck.sampledAt) / 1000;
  return Math.min(deck.duration || Infinity, deck.position + elapsed);
}

function snapshot(deck: MusicDeck | null, sentAt: number): DeckSnapshot | null {
  // Approximate when the mixer sampled the position without comparing the
  // browser and server clocks. Compensate for the return trip just once.
  return deck && { ...deck, sampledAt: (sentAt + performance.now()) / 2 };
}

export function useDeck(queue: QueueState | null) {
  // undefined means we haven't reached the mixer. null means an empty deck.
  const [deck, setDeck] = useState<DeckSnapshot | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useRef<AbortController | null>(null);
  const writing = useRef(false);

  const refresh = useCallback(async () => {
    if (writing.current || read.current) return;
    const request = new AbortController();
    read.current = request;
    try {
      const sentAt = performance.now();
      const result = await getDeck(request.signal);
      if (!request.signal.aborted) setDeck(snapshot(result, sentAt));
    } catch {
      if (!request.signal.aborted) setDeck(undefined);
    } finally {
      if (read.current === request) read.current = null;
    }
  }, []);

  // The public show title stays fixed under a live mic. A queue update
  // still signals that a new song may be ready in the headphones.
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => {
      clearInterval(timer);
      read.current?.abort();
      read.current = null;
    };
  }, [refresh, queue]);

  async function change(action: DeckAction) {
    if (!deck || writing.current) return;
    // A slow poll from before this action must never undo its response.
    read.current?.abort();
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      const sentAt = performance.now();
      setDeck(snapshot(await controlDeck(deck.key, action), sentAt));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Playback control failed");
    } finally {
      writing.current = false;
      setBusy(false);
      refresh();
    }
  }

  return { deck, change, busy, error, refresh };
}
