"use client";

import { useEffect, useRef, useState } from "react";
import { calibrateLead, PULSE_COUNT, type Calibration } from "@/lib/calibration";
import { formatLead } from "@/lib/useDeckLead";

export default function CalibrationControl({ token, leadMs, onApply }: {
  token: string;
  leadMs: number;
  onApply: (ms: number) => void;
}) {
  const run = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<Calibration | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => run.current?.abort(), [token]);

  async function start() {
    if (run.current) return;
    const controller = new AbortController();
    run.current = controller;
    setError(null);
    setResult(null);
    setProgress(0);
    try {
      const measured = await calibrateLead(token, controller.signal, setProgress);
      if (!controller.signal.aborted) setResult(measured);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Timing check failed.");
    } finally {
      if (run.current === controller) {
        run.current = null;
        setProgress(null);
      }
    }
  }

  return (
    <div className="space-y-2 border-t border-ink-700 pt-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">Deck Out timing · {formatLead(leadMs)}</span>
        {progress === null ? (
          <button className="btn-ghost px-2 py-1 text-xs" onClick={start}>
            {result ? "Measure again" : "Calibrate lead"}
          </button>
        ) : (
          <button className="btn-ghost px-2 py-1 text-xs" onClick={() => run.current?.abort()}>Cancel</button>
        )}
      </div>
      <div role="status" className="text-slate-400">
        {progress !== null ? (
          <div className="space-y-1">
            <p>Measuring private test tones… {progress} of {PULSE_COUNT}</p>
            <progress aria-label="Timing pulses" className="w-full accent-brand" value={progress} max={PULSE_COUNT} />
          </div>
        ) : result ? (
          <div className="space-y-2">
            <p><strong className="text-slate-100">Suggested lead {formatLead(result.leadMs)}</strong> · {result.spreadMs} ms spread</p>
            <p>Check a rehearsal recording. Timing can vary between sessions and with different devices.</p>
            <div className="flex flex-wrap items-center gap-3">
              {result.leadMs === leadMs ? <span>Already set</span> : (
                <button className="btn-primary px-2 py-1 text-xs" onClick={() => {
                  onApply(result.leadMs);
                  setResult(null);
                }}>Use {formatLead(result.leadMs)}</button>
              )}
              <button className="underline" onClick={() => setResult(null)}>Dismiss</button>
            </div>
          </div>
        ) : "Measure the delay to the mixer with private test tones. Takes about 8 seconds, no mic needed."}
      </div>
      {error && <p role="alert" className="text-red-600">{error}</p>}
    </div>
  );
}
