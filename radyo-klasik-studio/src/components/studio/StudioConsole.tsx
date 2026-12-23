"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { MicActivity } from "@/components/AppShell";
import { useAuth } from "@/lib/auth";
import { useStudioRealtime } from "@/lib/useStudio";
import { useDeck } from "@/lib/useDeck";
import { useDeckLead } from "@/lib/useDeckLead";
import type { Track } from "@/lib/types";
import { formatClock } from "@/lib/format";
import { isLibraryDrag } from "@/lib/queueDrag";
import { stationNow, stationTime } from "@/lib/schedule";
import { Badge } from "@/components/ui";
import StudioPlayer from "./StudioPlayer";
import TransportControls from "./TransportControls";
import Monitor from "./Monitor";
import MicControl from "./MicControl";
import LibraryBrowser from "./LibraryBrowser";
import QueuePanel from "./QueuePanel";
import ChatFeed from "@/components/chat/ChatFeed";
import StudioRecorder from "./StudioRecorder";
import Soundboard from "./Soundboard";

export default function StudioConsole() {
  const { token, role, name } = useAuth();
  const setMicOpen = useContext(MicActivity);
  // Guests don't moderate the listener chat.
  const canChat = role === "admin" || role === "dj";
  const [rightTab, setRightTab] = useState<"next" | "chat">("next");
  const [preview, setPreview] = useState<Track | null>(null);
  const [checking, setChecking] = useState(false);
  const {
    queue,
    recorder,
    studio,
    status,
    connected,
    schedule,
    access,
    refreshQueue,
    refreshStudio,
    refreshStatus,
  } = useStudioRealtime();
  const slot = schedule?.active ?? null;

  const [clock, setClock] = useState(0);
  const tzRef = useRef("Europe/Istanbul");
  if (schedule?.timezone) tzRef.current = schedule.timezone;

  useEffect(() => {
    const tick = () => {
      // Station time (the schedule's timezone), not the DJ's browser time.
      const now = new Date();
      const local = stationNow(tzRef.current, now);
      setClock(local.minute * 60 + now.getSeconds());
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  const onAir = !!studio?.onAir || status?.source === "live";
  // Public now-playing can be a live show. The mixer reports the actual
  // song underneath it, including playhead changes during that show.
  const publicTrack = queue
    ? queue.nowPlaying
    : status?.currentTrack
      ? {
          trackId: status.currentTrack.trackId,
          title: status.currentTrack.title,
          artist: status.currentTrack.artist,
          album: status.currentTrack.album,
          thumb: null,
          source: status.source,
          startedAt: status.currentTrack.startedAt ?? null,
        }
      : null;

  const { deck, change, busy, error, refresh } = useDeck(queue);
  const { leadMs, changeLead } = useDeckLead(token);
  const nowPlaying = deck === undefined ? publicTrack : deck ?? (onAir ? publicTrack : null);
  const canControl = role === "admin" || role === "dj";
  const onQueueChanged = () => refreshQueue();

  // Station air state for the top bar: a live DJ, AutoDJ/queue audio, or
  // genuine dead air (autopilot off + empty queue).
  const airLabel = onAir ? "LIVE" : deck?.paused ? "PAUSED" : nowPlaying ? "ON AIR" : "OFF AIR";
  const airClass = onAir
    ? "bg-red-600 text-white"
    : deck?.paused
      ? "bg-amber-400 text-ink-900"
      : nowPlaying
        ? "bg-mint-bright text-slate-100"
        : "bg-ink-700 text-slate-400";
  const dotClass = onAir ? "bg-white animate-pulse" : nowPlaying ? "bg-slate-100" : "bg-slate-500";

  return (
    <div className="flex h-full flex-col">
      {/* Top bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-700 bg-ink-800 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className={`flex items-center gap-2 rounded px-2 py-1 text-xs font-bold ${airClass}`}
            data-testid="air-state"
          >
            <span className={`h-2 w-2 rounded-full ${dotClass}`} />
            {airLabel}
            {!onAir && nowPlaying && (
              <span className="font-normal opacity-80">
                · {nowPlaying.source === "request" ? "QUEUE" : "AUTODJ"}
              </span>
            )}
          </span>
          <span className="font-mono text-lg tabular-nums text-slate-200">
            {formatClock(clock)}
          </span>
          {slot && (
            <span
              className="flex items-center gap-2 rounded border border-ink-600 px-2 py-1 text-xs text-slate-300"
              data-testid="schedule-now"
            >
              <span className="h-2 w-2 rounded-full" style={{ background: slot.color || "#00EDA6" }} />
              <span className="font-semibold text-slate-100">{slot.title}</span>
              {slot.endsAt && (
                <span className="text-slate-500">
                  until {stationTime(slot.endsAt, schedule?.timezone || "Europe/Istanbul")}
                </span>
              )}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {(role === "admin" || role === "dj") && <StudioRecorder status={recorder} />}
          <span className={connected ? "hidden sm:inline-flex" : "inline-flex"}>
            <Badge tone={connected ? "green" : "neutral"}>
              {connected ? "Connected" : "Reconnecting…"}
            </Badge>
          </span>
        </div>
      </header>

      {/* Three-column body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        {/* Left: library browser */}
        <aside className="h-96 shrink-0 border-r border-ink-700 bg-ink-800/40 lg:h-auto lg:w-72">
          <LibraryBrowser onQueued={onQueueChanged} preview={preview} onPreview={setPreview} />
        </aside>

        {/* Center: player + controls */}
        <section className="order-first min-w-0 shrink-0 space-y-3 p-3 lg:order-none lg:flex-1 lg:space-y-4 lg:overflow-y-auto lg:p-4 scroll-thin">
          <StudioPlayer
            nowPlaying={nowPlaying}
            onAir={onAir}
            source={nowPlaying?.source ?? status?.source}
            deck={deck}
            leadMs={leadMs}
            onControl={canControl ? change : undefined}
            busy={busy}
            error={error}
          />

          <div className="card flex flex-wrap items-center justify-between gap-3">
            <TransportControls
              disabled={busy}
              autopilot={!!status?.autopilot}
              canSetAutopilot={role !== "guest" && status !== null}
              onChanged={() => {
                refreshStatus();
                refreshQueue();
                refresh();
              }}
            />
            <div className="text-sm text-slate-400">
              Listeners:{" "}
              <span className="font-semibold text-slate-200">
                {status?.listeners ?? "—"}
              </span>
            </div>
          </div>

          {canControl && <Soundboard blocked={access && !access.allowed ? access.reason || "Outside your live window" : null} />}
          <div className="grid gap-4 md:grid-cols-2">
            <MicControl
              studio={studio}
              token={token}
              access={access}
              canOverride={role === "admin"}
              onMicActive={setMicOpen}
              onChecking={(open) => {
                if (open) setPreview(null);
                setChecking(open);
              }}
              onChanged={() => {
                refreshStudio();
                refreshStatus();
              }}
            />
            <Monitor
              nowPlaying={nowPlaying} deck={deck} leadMs={leadMs} onLeadChange={changeLead}
              token={token} mutedFor={checking ? "mic check" : preview ? "track preview" : null}
            />
          </div>
        </section>

        {/* Right: queue panel */}
        <aside className="order-first flex h-[26rem] shrink-0 flex-col border-l border-ink-700 bg-ink-800/40 lg:order-none lg:h-auto lg:w-80">
          {canChat && (
            <div className="flex border-b border-ink-700 text-xs font-semibold uppercase" role="tablist">
              {(["next", "chat"] as const).map((t) => (
                <button
                  key={t}
                  role="tab"
                  aria-selected={rightTab === t}
                  onClick={() => setRightTab(t)}
                  onDragEnter={(event) => {
                    if (t === "next" && isLibraryDrag(event.dataTransfer)) setRightTab("next");
                  }}
                  className={`flex-1 py-2 ${
                    rightTab === t ? "border-b-2 border-brand text-brand" : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {t === "next" ? "Next" : "Listener chat"}
                </button>
              ))}
            </div>
          )}
          <div className="min-h-0 flex-1">
            {rightTab === "chat" && canChat ? (
              <ChatFeed compact senderDefault={role === "dj" ? name || "" : ""} />
            ) : (
              <QueuePanel
                deck={deck}
                schedule={schedule}
                items={queue?.items ?? []}
                autodjItems={queue?.autodj?.items ?? []}
                autopilot={queue?.autodj?.enabled ?? !!status?.autopilot}
                onChanged={onQueueChanged}
              />
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
