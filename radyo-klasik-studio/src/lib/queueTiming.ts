import type { AutoDjQueueItem, QueueItem } from "./types";
import type { DeckSnapshot } from "./useDeck";
import { deckPosition } from "./useDeck";

type Entry = QueueItem | AutoDjQueueItem;
export type TrackWindow = { start: number; end: number };

// These are estimates in the mixer's timeline. Headphone lead and listener
// buffering do not change the length of the programme.
export function queueTiming(
  deck: DeckSnapshot | null | undefined,
  items: Entry[],
  now = Date.now()
) {
  const times = new Map<string, TrackWindow>();
  if (!deck || deck.paused || !(deck.duration > 0)) return times;
  let left = Math.max(0, deck.duration - deckPosition(deck));
  let end = now + left * 1000;
  const fade = Math.max(0, deck.crossfade ?? 0);
  for (const item of items) {
    const duration = item.track?.duration;
    // An unknown length breaks the chain. Never show a later estimate as
    // though a missing file or unknown duration took zero seconds.
    if (!duration || !Number.isFinite(duration) || duration < 0) break;
    const start = end - Math.min(fade, left, duration) * 1000;
    end = start + duration * 1000;
    times.set(item.id, { start, end });
    left = duration;
  }
  return times;
}

export function overrunSeconds(end: number | undefined, next: string | undefined, now = Date.now()) {
  const boundary = next && Date.parse(next);
  if (!end || !boundary || boundary <= now) return 0;
  // Compare the same whole seconds displayed in the two station clocks.
  return Math.max(0, Math.floor(end / 1000) - Math.floor(boundary / 1000));
}
