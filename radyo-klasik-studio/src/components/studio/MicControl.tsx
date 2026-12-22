"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  setStudioMode,
  startStudioSession,
  stopStudioSession,
} from "@/lib/api";
import { captureMic, connectIngest, type IngestControl } from "@/lib/mic";
import { decodeJwt } from "@/lib/token";
import type { LiveAccess, StudioMode, StudioState } from "@/lib/types";
import { Toggle } from "./TransportControls";
import MicCheck from "./MicCheck";

// Turning the mic on captures audio, reserves a live session, then streams
// over /ws/ingest. Autofeed ON = voice-over (music ducks under the
// mic); Autofeed OFF = full live takeover (music cut).
export default function MicControl({
  studio,
  token,
  access,
  onChanged,
  canOverride = false,
  onMicActive,
  onChecking,
}: {
  studio: StudioState | null;
  token: string | null;
  // Phase 7: whether this user may go live now (schedule / guest window).
  access?: LiveAccess | null;
  onChanged?: () => void;
  canOverride?: boolean;
  onMicActive?: (open: boolean) => void;
  onChecking?: (open: boolean) => void;
}) {
  const account = token && decodeJwt(token)?.sub;
  const inputKey = account ? `rk_studio_input:${account}` : null;
  const [checking, setChecking] = useState(false);
  const [device, setDevice] = useState("");
  const [inputLabel, setInputLabel] = useState("");
  useEffect(() => {
    let id = "";
    try {
      if (inputKey) id = localStorage.getItem(inputKey) || "";
    } catch {
      // Private browsing can disable device preference storage.
    }
    setDevice(id);
    setInputLabel(id ? "Saved microphone" : "");
  }, [inputKey]);

  function check(open: boolean) {
    setChecking(open);
    onChecking?.(open);
  }

  function saveInput(id: string, label: string) {
    setDevice(id);
    setInputLabel(label);
    try {
      if (inputKey && id) localStorage.setItem(inputKey, id);
      else if (inputKey) localStorage.removeItem(inputKey);
    } catch {
      // The selection still works for this tab.
    }
    setError(null);
    check(false);
  }

  const [localId, setLocalId] = useState<string | null>(null);
  const active = !!localId || (!!studio && studio.state !== "idle");
  const remote = active && !localId;
  // The schedule (or an expired guest window) doesn't allow going live now.
  const blocked = !active && access ? !access.allowed : false;
  const [mode, setMode] = useState<StudioMode>(studio?.mode ?? "voiceover");
  const [micGain, setMicGain] = useState(1);
  const [duckLevel, setDuckLevel] = useState(0.25);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Local pre-air phase: asking the browser for the mic, then reserving the
  // session. Shown in the status line so a pending permission prompt is obvious.
  const [phase, setPhase] = useState<"idle" | "permission" | "connecting">("idle");
  const mounted = useRef(false);
  const pendingStream = useRef<MediaStream | null>(null);
  const connection = useRef<{ id: string; ingest: IngestControl } | null>(null);
  const adjusted = useRef({ gain: false, duck: false });

  // Clear ownership first so late close/error events can't stop a new session.
  const release = useCallback(() => {
    const current = connection.current;
    connection.current = null;
    current?.ingest.close();
    pendingStream.current?.getTracks().forEach((track) => track.stop());
    pendingStream.current = null;
    if (mounted.current) setLocalId(null);
    onMicActive?.(false);
    return current?.id;
  }, [onMicActive]);

  useEffect(() => {
    mounted.current = true;
    const warn = (event: BeforeUnloadEvent) => {
      if (!connection.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      mounted.current = false;
      window.removeEventListener("beforeunload", warn);
      const id = release();
      if (id) void stopStudioSession(id).catch(() => {}); // WS disconnect also triggers failback
    };
  }, [release]);

  // Keep the local mode mirror in sync with server-pushed studio:state.
  useEffect(() => {
    if (studio?.mode) setMode(studio.mode);
  }, [studio?.mode]);

  // If the session ends server-side (e.g. failback), tear down the local mic.
  useEffect(() => {
    if (connection.current && studio && studio.sessionId !== connection.current.id) release();
  }, [studio, release]);

  const startMic = async () => {
    if (!token) {
      setError("Not authenticated");
      return;
    }
    setBusy(true);
    setError(null);
    let sessionId: string | undefined;
    try {
      // Ask for the mic BEFORE reserving the live session, so a pending or
      // denied permission prompt never leaves the station half-live.
      setPhase("permission");
      let stream: MediaStream;
      try {
        stream = await captureMic(device || undefined);
      } catch (err) {
        const name = err instanceof DOMException ? err.name : "";
        throw new Error(
          name === "NotAllowedError"
            ? "Microphone access was blocked. Allow it in the browser's site settings and try again."
            : device && (name === "OverconstrainedError" || name === "NotFoundError")
              ? "Saved microphone unavailable. Choose another input in Private mic check."
            : name === "NotFoundError"
              ? "No microphone found."
              : err instanceof Error
                ? err.message
                : "Could not open the microphone"
        );
      }
      if (!mounted.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStream.current = stream;
      setPhase("connecting");
      const session = await startStudioSession({ mode });
      sessionId = session.sessionId;
      if (!mounted.current) {
        await stopStudioSession(sessionId).catch(() => {});
        return;
      }
      const gain = !adjusted.current.gain && typeof session.prefs?.micGain === "number"
        ? session.prefs.micGain : micGain;
      const duck = !adjusted.current.duck && typeof session.prefs?.duckLevel === "number"
        ? session.prefs.duckLevel : duckLevel;
      setMicGain(gain);
      setDuckLevel(duck);
      const disconnected = (message: string) => {
        if (connection.current?.id !== session.sessionId) return;
        setError(message);
        void stopMic({ preserveError: true });
      };
      const ingest = connectIngest({
        token,
        sessionId: session.sessionId,
        stream,
        onOpen: () => {
          ingest.sendControl({ mode, micGain: gain, duckLevel: duck });
        },
        onClose: () => disconnected("Ingest connection closed"),
        onError: () => disconnected("Ingest connection error"),
      });
      connection.current = { id: sessionId, ingest };
      pendingStream.current = null;
      setLocalId(sessionId);
      onMicActive?.(true);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to go live");
      release();
      if (sessionId) {
        try {
          await stopStudioSession(sessionId);
          onChanged?.();
        } catch {
          // Best-effort cleanup; surface the original startup failure.
        }
      }
    } finally {
      setPhase("idle");
      setBusy(false);
    }
  };

  const stopMic = async ({ preserveError = false }: { preserveError?: boolean } = {}) => {
    setBusy(true);
    if (!preserveError) setError(null);
    const id = release() ?? studio?.sessionId;
    try {
      if (id) await stopStudioSession(id);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to stop");
    } finally {
      setBusy(false);
    }
  };

  const toggleMic = () => {
    if (remote && !window.confirm(`End ${studio?.dj || "another DJ"}’s live session?`)) return;
    return active ? stopMic() : startMic();
  };

  // Autofeed ON = voice-over (music keeps playing, ducked); OFF = full takeover.
  const autofeedOn = mode === "voiceover";
  const toggleAutofeed = async () => {
    const next: StudioMode = autofeedOn ? "live" : "voiceover";
    setMode(next);
    const id = localId || studio?.sessionId;
    if (id) {
      try {
        await setStudioMode(next, id);
        onChanged?.();
      } catch (err) {
        setMode(mode);
        setError(err instanceof Error ? err.message : "Mode switch failed");
      }
    }
  };

  const onMicGain = (v: number) => {
    adjusted.current.gain = true;
    setMicGain(v);
    connection.current?.ingest.sendControl({ micGain: v });
  };
  const onDuck = (v: number) => {
    adjusted.current.duck = true;
    setDuckLevel(v);
    connection.current?.ingest.sendControl({ duckLevel: v });
  };

  const micLevel = studio?.levels?.mic ?? 0;

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold text-slate-100">Microphone</div>
          <div className="text-xs text-slate-500">
            {remote
              ? `${studio?.dj || "Another DJ"} · ${studio?.onAir ? "on air" : "connecting"}`
              : phase === "permission"
              ? "Waiting for microphone permission…"
              : active
                ? studio?.onAir
                  ? "On air"
                  : "Connecting…"
                : phase === "connecting"
                  ? "Connecting…"
                  : "Off air"}
          </div>
        </div>
        <button
          onClick={toggleMic}
          disabled={busy || checking || blocked || (remote && !canOverride)}
          title={blocked ? access?.reason ?? undefined : undefined}
          aria-label={remote ? "End remote live session" : active ? "Turn microphone off" : "Turn microphone on"}
          aria-pressed={active}
          className={`flex h-14 w-14 items-center justify-center rounded-full text-2xl transition-colors ${
            active ? "bg-red-600 text-white" : "bg-ink-700 text-slate-300 hover:bg-ink-600"
          }`}
        >
          {active ? "■" : "🎙"}
        </button>
      </div>

      {!localId && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button className="btn-ghost px-2 py-1 text-xs" disabled={busy} onClick={() => check(true)}>
            Private mic check
          </button>
          <span className="min-w-0 flex-1 truncate text-right text-xs text-slate-400" title={inputLabel}>
            {inputLabel || "System default"}
          </span>
        </div>
      )}
      {checking && <MicCheck initialDevice={device} onUse={saveInput} onClose={() => check(false)} />}

      {/* Mic level meter (from studio:state levels). */}
      <div>
        <div className="mb-1 flex justify-between text-xs text-slate-500">
          <span>Mic level</span>
          <span>{Math.round(micLevel * 100)}%</span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded bg-ink-700">
          <div
            className="h-full bg-emerald-400 transition-all"
            style={{ width: `${Math.min(100, micLevel * 100)}%` }}
            data-testid="mic-level"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Toggle label="Autofeed" on={autofeedOn} onClick={toggleAutofeed} disabled={busy || (remote && !canOverride)} />
        <span className="text-xs text-slate-500">
          {autofeedOn ? "Voice-over (music ducks)" : "Live takeover (music off)"}
        </span>
      </div>

      {!remote && <>
        <Slider label="Mic gain" value={micGain} min={0} max={4} step={0.1} onChange={onMicGain} />
        <Slider label="Duck level" value={duckLevel} min={0} max={1} step={0.05} onChange={onDuck} />
      </>}

      {blocked && access?.reason && (
        <p className="text-xs text-amber-400/90">{access.reason}</p>
      )}
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </div>
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block">
      <div className="mb-1 flex justify-between text-xs text-slate-500">
        <span>{label}</span>
        <span>{value.toFixed(2)}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-brand"
        aria-label={label}
      />
    </label>
  );
}
