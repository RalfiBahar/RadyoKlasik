"use client";

import { useEffect, useRef, useState } from "react";
import { captureMic, createRecorder } from "@/lib/mic";

const SAMPLE_SECONDS = 5;

export default function MicCheck({ initialDevice, onUse, onClose }: {
  initialDevice: string;
  onUse: (device: string, label: string) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [device, setDevice] = useState(initialDevice);
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [peak, setPeak] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let source: MediaStream | undefined;
    let context: AudioContext | undefined;
    let timer: number | undefined;
    setStream(null);
    setError(null);
    setPeak(0);
    function release() {
      window.clearInterval(timer);
      source?.getTracks().forEach(track => track.stop());
      if (context) void context.close().catch(() => {});
      context = undefined;
    }
    async function open() {
      try {
        const captured = await captureMic(device || undefined);
        if (cancelled) {
          captured.getTracks().forEach(track => track.stop());
          return;
        }
        source = captured;
        const input = captured.getAudioTracks()[0];
        input.addEventListener("ended", () => {
          if (cancelled) return;
          release();
          setStream(null);
          setError("Microphone disconnected. Choose another input or retry.");
        }, { once: true });

        // Only an analyser, never a connection to speakers or live ingest.
        context = new AudioContext();
        const meter = context.createAnalyser();
        meter.fftSize = 2048;
        context.createMediaStreamSource(captured).connect(meter);
        const samples = new Float32Array(meter.fftSize);
        timer = window.setInterval(() => {
          meter.getFloatTimeDomainData(samples);
          let level = 0;
          for (const sample of samples) level = Math.max(level, Math.abs(sample));
          setPeak(level);
        }, 75);
        setStream(captured);
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        if (!cancelled) setInputs(devices.filter(d => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default"));
      } catch (err) {
        if (cancelled) return;
        release();
        setStream(null);
        setError((err instanceof DOMException || err instanceof Error) && err.name === "NotAllowedError"
          ? "Allow microphone access in your browser, then retry."
          : "Could not open this microphone. Check the device or choose another input.");
      }
    }
    // Avoid requesting permission twice during a React development remount.
    void Promise.resolve().then(() => { if (!cancelled) void open(); });
    return () => {
      cancelled = true;
      release();
    };
  }, [device, attempt]);

  const db = peak > 0 ? Math.round(20 * Math.log10(peak)) : -Infinity;
  const label = inputs.find(d => d.deviceId === device)?.label || (device ? "Selected microphone" : "System default");
  return (
    <dialog ref={dialog} aria-label="Private mic check" onCancel={onClose}
      className="card m-auto w-[calc(100%-2rem)] max-w-md space-y-4 text-slate-100 backdrop:bg-black/60">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Private mic check</h2>
        <button onClick={onClose} className="text-sm underline">Close</button>
      </div>
      <p className="text-sm text-slate-400">
        Speak at your usual level. Audio stays in this tab and is discarded when you close the check.
      </p>
      <label className="block space-y-1 text-sm font-semibold">
        <span>Microphone input</span>
        <select className="input font-normal" value={device} onChange={e => setDevice(e.target.value)}>
          <option value="">System default</option>
          {device && !inputs.some(d => d.deviceId === device) && <option value={device}>Selected microphone</option>}
          {inputs.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}</option>)}
        </select>
      </label>
      {error ? (
        <div className="space-y-2">
          <p className="text-sm text-red-600" role="alert">{error}</p>
          <button className="btn-ghost" onClick={() => setAttempt(n => n + 1)}>Retry</button>
        </div>
      ) : stream ? (
        <>
          <div className="space-y-1">
            <div className="flex justify-between text-xs">
              <span>Input peak</span>
              <span className="tabular-nums">{db < -60 ? "Quiet" : db >= -1 ? "Clipping" : `${db} dBFS`}</span>
            </div>
            <div role="meter" aria-label="Private input level" aria-valuemin={-60} aria-valuemax={0}
              aria-valuenow={Math.max(-60, Math.min(db, 0))} className="h-2 overflow-hidden rounded bg-ink-700">
              <div className={`h-full ${db >= -1 ? "bg-red-600" : db > -6 ? "bg-amber-400" : "bg-emerald-500"}`}
                style={{ width: `${Math.max(0, Math.min(100, (db + 60) * 100 / 60))}%` }} />
            </div>
            <p className="text-xs text-slate-400">Aim for peaks around −12 to −6 dBFS. Lower the input if it turns red.</p>
          </div>
          <LocalSample stream={stream} />
        </>
      ) : <p role="status" className="text-sm">Waiting for microphone access…</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-700 pt-3">
        <span className="text-xs text-slate-400">Going live is a separate step.</span>
        <button className="btn-primary" disabled={!stream} onClick={() => onUse(device, label)}>Use this input</button>
      </div>
    </dialog>
  );
}

function LocalSample({ stream }: { stream: MediaStream }) {
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<number>();
  const [remaining, setRemaining] = useState(0);
  const [sample, setSample] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => () => {
    if (sample) URL.revokeObjectURL(sample);
  }, [sample]);

  useEffect(() => () => {
    window.clearInterval(timer.current);
    const current = recorder.current;
    recorder.current = null;
    if (current && current.state !== "inactive") current.stop();
  }, [stream]);

  function stop() {
    window.clearInterval(timer.current);
    const current = recorder.current;
    if (current && current.state !== "inactive") current.stop();
    setRemaining(0);
  }

  // A background tab can throttle the five-second countdown.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden && recorder.current) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  function record() {
    setSample(null);
    setError(false);
    try {
      const current = createRecorder(stream);
      recorder.current = current;
      const chunks: Blob[] = [];
      current.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      current.onerror = () => {
        if (recorder.current !== current) return;
        stop();
        recorder.current = null;
        setError(true);
      };
      current.onstop = () => {
        if (recorder.current !== current) return;
        window.clearInterval(timer.current);
        recorder.current = null;
        setRemaining(0);
        if (!chunks.length) return setError(true);
        setSample(URL.createObjectURL(new Blob(chunks, { type: current.mimeType || chunks[0].type })));
      };
      current.start();
      let seconds = SAMPLE_SECONDS;
      setRemaining(seconds);
      timer.current = window.setInterval(() => {
        seconds -= 1;
        if (seconds <= 0) stop();
        else setRemaining(seconds);
      }, 1000);
    } catch {
      setError(true);
    }
  }

  return (
    <div className="space-y-2">
      <button className="btn-ghost w-full" onClick={remaining ? stop : record}>
        {remaining ? `Stop sample · ${remaining} s` : sample ? "Record again" : "Record a 5 s sample"}
      </button>
      {error && <p role="alert" className="text-xs text-red-600">Could not record a sample in this browser.</p>}
      {sample && (
        // eslint-disable-next-line jsx-a11y/media-has-caption
        <audio className="h-10 w-full" controls src={sample} aria-label="Private mic sample" />
      )}
    </div>
  );
}
