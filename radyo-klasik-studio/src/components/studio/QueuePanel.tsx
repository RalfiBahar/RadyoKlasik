"use client";

import { useEffect, useMemo, useState, type DragEvent } from "react";
import { addToQueue, removeFromQueue, reorderQueue } from "@/lib/api";
import { isLibraryDrag, LIBRARY_TRACK } from "@/lib/queueDrag";
import type { AutoDjQueueItem, QueueItem, ScheduleNow } from "@/lib/types";
import type { DeckSnapshot } from "@/lib/useDeck";
import { queueTiming, overrunSeconds, type TrackWindow } from "@/lib/queueTiming";
import { reorder } from "@/lib/array";
import { formatDuration } from "@/lib/format";
import { Badge } from "@/components/ui";

// Only manual requests have insertion positions. Empty space and the AutoDJ
// preview both mean the end of the manual queue, before the rotation starts.
function insertionIndex(event: DragEvent, count: number) {
  const row = (event.target as Element).closest<HTMLElement>("[data-request-index]");
  if (!row) return count;
  const { top, height } = row.getBoundingClientRect();
  return Number(row.dataset.requestIndex) + (event.clientY > top + height / 2 ? 1 : 0);
}

// Right "NEXT / queue" panel: upcoming items with drag-reorder, remove, and
// source badges. Backed by Phase 3 (/api/v1/queue*) and refreshed live by the
// /ws/studio queue:update events flowing through the parent.
export default function QueuePanel({
  items,
  autodjItems = [],
  autopilot = false,
  deck,
  schedule,
  onChanged,
}: {
  items: QueueItem[];
  autodjItems?: AutoDjQueueItem[];
  autopilot?: boolean;
  deck?: DeckSnapshot | null;
  schedule?: ScheduleNow | null;
  onChanged?: () => void;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const duration = items.reduce((sum, item) => sum + (item.track?.duration ?? 0), 0);
  const timezone = schedule?.timezone ?? "Europe/Istanbul";
  const clock = useMemo(() => new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }), [timezone]);
  const times = queueTiming(deck, autopilot ? [...items, ...autodjItems] : items);
  const end = items.length ? times.get(items[items.length - 1].id)?.end : undefined;
  const next = schedule?.next;
  const over = overrunSeconds(end, next?.startsAt);

  useEffect(() => {
    // Escape can cancel a drag without a drop. The source is in the library.
    const clear = () => setInsertAt(null);
    window.addEventListener("dragend", clear);
    return () => window.removeEventListener("dragend", clear);
  }, []);

  const change = async (request: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await request();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Queue change failed");
    } finally {
      setBusy(false);
      onChanged?.();
    }
  };

  const commitReorder = (from: number, to: number) =>
    change(() => reorderQueue(reorder(items, from, to).map((item) => item.id)));

  const showInsertion = (event: DragEvent) => {
    if (busy || !isLibraryDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setInsertAt(insertionIndex(event, items.length));
  };

  return (
    <div
      className="flex h-full flex-col"
      onDragEnter={showInsertion}
      onDragOver={showInsertion}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
          setInsertAt(null);
        }
      }}
      onDrop={(event) => {
        if (!isLibraryDrag(event.dataTransfer)) return;
        event.preventDefault();
        setInsertAt(null);
        const trackId = event.dataTransfer.getData(LIBRARY_TRACK);
        if (!trackId || busy) return;
        const position = insertionIndex(event, items.length);
        void change(() => addToQueue(position < items.length ? { trackId, position } : { trackId }));
      }}
    >
      <div className={`flex items-center justify-between border-b border-ink-700 p-3 ${insertAt !== null ? "bg-mint/30" : ""}`}>
        <div className="text-xs font-semibold uppercase text-slate-400">
          Next ({items.length + (autopilot ? autodjItems.length : 0)})
        </div>
        {insertAt !== null ? (
          <span className="text-xs font-semibold text-emerald-300">
            {insertAt === 0 ? "Drop to play next" : insertAt === items.length ? "Drop at end" : `Drop at #${insertAt + 1}`}
          </span>
        ) : busy ? <span className="text-xs text-slate-500">Saving…</span> : duration > 0 && (
          <span className="text-xs tabular-nums text-slate-400" title="Total track time, excluding AutoDJ and crossfades">
            Queued · {formatDuration(duration)}
          </span>
        )}
      </div>
      {(items.length > 0 || (autopilot && autodjItems.length > 0)) && (
        <div className="space-y-1 border-b border-ink-700 bg-white/80 px-3 py-2 text-xs text-slate-400">
          <div>{deck?.paused ? "Timing paused until music resumes" : !times.size
            ? "Waiting for track timing"
            : `Est. station time · ${deck?.crossfade ?? 0} s crossfade`}</div>
          {end && <div className="font-semibold tabular-nums text-slate-100">Requests finish ≈ {clock.format(end)}</div>}
          {next && <div className={over ? "font-semibold text-red-600" : "text-slate-400"} role={over ? "alert" : undefined}>
            {over ? `Over by ${formatDuration(over)} · ` : "Next slot · "}
            {next.title} at {clock.format(Date.parse(next.startsAt))}
          </div>}
        </div>
      )}
      {error && <p role="alert" className="px-3 py-2 text-xs text-red-400">{error}</p>}
      <ul
        className={`flex-1 overflow-y-auto scroll-thin ${insertAt !== null ? "bg-mint/10" : ""}`}
        data-testid="queue-list"
      >
        {items.map((item, idx) => (
          <li
            key={item.id}
            draggable={!busy}
            data-request-index={idx}
            onDragStart={() => setDragId(item.id)}
            onDragEnd={() => setDragId(null)}
            onDragEnter={(e) => {
              if (dragId !== null) e.preventDefault();
            }}
            onDragOver={(e) => {
              if (dragId !== null) e.preventDefault();
            }}
            onDrop={(e) => {
              if (dragId === null) return;
              e.preventDefault();
              const from = items.findIndex((entry) => entry.id === dragId);
              if (from >= 0 && from !== idx) commitReorder(from, idx);
              setDragId(null);
            }}
            data-testid={`queue-item-${item.id}`}
            className={`relative flex cursor-grab items-center gap-2 border-b border-ink-800 px-3 py-2 ${
              item.status === "playing" ? "bg-brand/10" : "hover:bg-ink-800/60"
            }`}
          >
            {insertAt === idx && <InsertionLine />}
            {insertAt === items.length && idx === items.length - 1 && <InsertionLine bottom />}
            <span className="text-slate-600" aria-hidden>
              ⠿
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm text-slate-100">
                {item.track?.title || "Unknown track"}
              </div>
              <div className="truncate text-xs text-slate-500">
                {item.track?.artist || "—"} · {formatDuration(item.track?.duration)}
              </div>
              <Timing value={times.get(item.id)} clock={clock} />
            </div>
            <SourceBadge item={item} />
            {items.length > 1 && (
              <div className="flex">
                {([-1, 1] as const).map((step) => (
                  <button
                    key={step}
                    disabled={busy || !items[idx + step]}
                    onClick={() => commitReorder(idx, idx + step)}
                    aria-label={`Move ${item.track?.title ?? "track"} ${step < 0 ? "up" : "down"}`}
                    className="min-h-8 min-w-7 rounded hover:bg-white disabled:opacity-30"
                  >
                    {step < 0 ? "↑" : "↓"}
                  </button>
                ))}
              </div>
            )}
            <button
              className="min-h-8 min-w-6 text-slate-500 hover:text-red-400"
              disabled={busy}
              onClick={() => change(() => removeFromQueue(item.id))}
              title="Remove"
              aria-label={`Remove ${item.track?.title ?? "track"}`}
            >
              ✕
            </button>
          </li>
        ))}
        {autopilot && autodjItems.length > 0 && (
          <>
            <li className="relative border-b border-ink-800 px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              {insertAt === 0 && !items.length && <InsertionLine />}
              AutoDJ rotation
            </li>
            {autodjItems.map((item) => (
              <li
                key={item.id}
                data-testid={`autodj-item-${item.id}`}
                className="flex items-center gap-2 border-b border-ink-800 px-3 py-2"
              >
                <span className="text-slate-600" aria-hidden>
                  ♫
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-slate-100">
                    {item.track?.title || "Unknown track"}
                  </div>
                  <div className="truncate text-xs text-slate-500">
                    {item.track?.artist || "—"} · {formatDuration(item.track?.duration)}
                  </div>
                <Timing value={times.get(item.id)} clock={clock} />
                </div>
                <Badge tone={item.kind === "jingle" ? "amber" : "green"}>
                  {item.kind === "jingle" ? "JINGLE" : "AUTO"}
                </Badge>
              </li>
            ))}
          </>
        )}
        {items.length === 0 && (!autopilot || autodjItems.length === 0) && (
          <li className="relative px-3 py-6 text-center text-sm text-slate-500">
            {insertAt === 0 && <InsertionLine />}
            {autopilot
              ? "Queue is empty — AutoDJ rotation is loading."
              : "Queue is empty — AutoDJ is off."}
            <span className="mt-1 hidden text-xs lg:block">Drag a track here from the library.</span>
          </li>
        )}
      </ul>
    </div>
  );
}

function InsertionLine({ bottom = false }: { bottom?: boolean }) {
  return (
    <span aria-hidden className={`pointer-events-none absolute inset-x-2 h-[3px] rounded-full bg-emerald-400 ${bottom ? "bottom-0" : "top-0"}`} />
  );
}

function Timing({ value, clock }: { value?: TrackWindow; clock: Intl.DateTimeFormat }) {
  if (!value) return null;
  return (
    <div className="text-[11px] tabular-nums text-slate-400">
      {clock.format(value.start)}–{clock.format(value.end)}
    </div>
  );
}

function SourceBadge({ item }: { item: QueueItem }) {
  if (item.status === "playing") return <Badge tone="brand">ON AIR</Badge>;
  const isBreak = item.track?.type === "jingle" || item.track?.type === "commercial";
  return isBreak ? (
    <Badge tone="amber">BREAK</Badge>
  ) : (
    <Badge tone="blue">USER</Badge>
  );
}
