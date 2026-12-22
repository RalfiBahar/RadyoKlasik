import { createRecorder, INGEST_INTERVAL_MS } from "./mic";
import { LEAD_STEP_MS, MAX_LEAD_MS } from "./useDeckLead";
import { calibrationSocketUrl } from "./ws";

// Leave room for encoder startup. Unequal gaps make a missed pulse detectable.
const PULSES = [2, 2.75, 3.65, 4.7];
export const PULSE_COUNT = PULSES.length;
export type Calibration = { leadMs: number; spreadMs: number };

export function estimateLead(samples: number[]): Calibration {
  const sorted = [...samples].sort((a, b) => a - b);
  const spread = sorted[3] - sorted[0];
  if (sorted.length !== PULSE_COUNT || sorted.some(v => !Number.isFinite(v) || v <= 0 || v > MAX_LEAD_MS)
      || spread > 150) {
    throw new Error("Timing was inconsistent or outside the 4 s range. Keep this tab open and try again.");
  }
  const median = (sorted[1] + sorted[2]) / 2;
  return { leadMs: Math.round(median / LEAD_STEP_MS) * LEAD_STEP_MS, spreadMs: Math.round(spread) };
}

// No microphone permission, real samples, speaker output or live reservation.
// Measure from the browser audio clock to the private Liquidsoap input. Only
// the return trip is subtracted, since the uplink delay belongs in the lead.
export async function calibrateLead(token: string, signal: AbortSignal, progress: (count: number) => void) {
  if (!window.AudioContext || !window.MediaRecorder) throw new Error("This browser cannot run the timing check.");
  const context = new AudioContext();
  let ws: WebSocket | undefined;
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let timeout: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<Calibration>((resolve, reject) => {
      const fail = () => reject(new Error("Timing input unavailable. Check your connection and try again."));
      timeout = window.setTimeout(() => reject(new Error("Timing check timed out. Please try again.")), 14000);
      cancel = () => reject(new DOMException("Cancelled", "AbortError"));
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      void context.resume().catch(fail);
      const socket = new WebSocket(calibrationSocketUrl(token));
      ws = socket;
      const samples: number[] = [];
      let start = 0;
      let pingAt = 0;
      let minTrip = Infinity;
      const ping = () => {
        pingAt = performance.now();
        socket.send("ping");
      };
      socket.onclose = (event) => {
        if (event.code === 1013) reject(new Error("The timing input is busy. Try again in a few seconds."));
        else fail();
      };
      socket.onerror = fail;
      socket.onmessage = (event) => {
        try {
          if (event.data === "ready" && !recorder) {
            const sink = context.createMediaStreamDestination();
            stream = sink.stream;
            const tone = context.createOscillator();
            const gain = context.createGain();
            // Silent Opus packets can delay FFmpeg's initial probe by half a
            // second. Keep a quiet carrier below the mixer's detection floor.
            const carrier = 0.023;
            gain.gain.value = carrier;
            tone.frequency.value = 1397;
            tone.connect(gain).connect(sink);
            recorder = createRecorder(stream);
            recorder.ondataavailable = e => {
              if (e.data.size && socket.readyState === WebSocket.OPEN) socket.send(e.data);
            };
            recorder.onerror = fail;
            recorder.start(INGEST_INTERVAL_MS);
            start = context.currentTime;
            for (const offset of PULSES) {
              gain.gain.setValueAtTime(0.45, start + offset);
              gain.gain.setValueAtTime(carrier, start + offset + 0.16);
            }
            tone.start();
            ping();
            return;
          }
          if (event.data === "pong") {
            minTrip = Math.min(minTrip, performance.now() - pingAt);
            return;
          }
          const { count, ageMs } = JSON.parse(event.data);
          if (count !== samples.length + 1 || !Number.isFinite(ageMs) || ageMs < 0) return fail();
          const elapsed = (context.currentTime - start - PULSES[count - 1]) * 1000;
          samples.push(elapsed - ageMs - minTrip / 2);
          progress(count);
          if (count === PULSE_COUNT) resolve(estimateLead(samples));
          else ping();
        } catch (err) {
          reject(err);
        }
      };
    });
  } finally {
    window.clearTimeout(timeout);
    if (cancel) signal.removeEventListener("abort", cancel);
    if (recorder && recorder.state !== "inactive") recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    if (ws) {
      ws.onmessage = null;
      ws.close();
    }
    void context.close().catch(() => {});
  }
}
