import { ingestSocketUrl } from "./ws";
import type { StudioMode } from "./types";

// Browser mic capture -> /ws/ingest bridge (Phase 4 ingest contract):
//   getUserMedia -> MediaRecorder(audio/webm;codecs=opus) -> binary WS frames
//   -> Node ffmpeg -> Liquidsoap input.harbor "/live".
// JSON control frames { mode, duckLevel, micGain } are sent over the same WS.

export interface IngestControl {
  sendControl: (msg: { mode?: StudioMode; duckLevel?: number; micGain?: number }) => void;
  close: () => void;
  readonly stream: MediaStream;
}

export async function captureMic(
  deviceId?: string | null
): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone capture is not supported in this browser");
  }
  const audio: MediaTrackConstraints = {
    // Broadcast voice: keep echo cancellation (DJs often monitor on speakers)
    // but disable browser AGC, which audibly "pumps" the voice level and
    // fights the server-side mic gain / ducking.
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: false,
  };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return navigator.mediaDevices.getUserMedia({ audio, video: false });
}

function pickMimeType(): string | undefined {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
  ];
  if (typeof MediaRecorder === "undefined") return undefined;
  return candidates.find((t) => MediaRecorder.isTypeSupported?.(t));
}

// Use the same encoder and chunk interval for the live mic and timing probe.
export const INGEST_INTERVAL_MS = 120;
export function createRecorder(stream: MediaStream) {
  const mimeType = pickMimeType();
  return new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
}

// Open the ingest WS and start streaming the given MediaStream to it.
// timeslice (ms) controls how often MediaRecorder emits a chunk.
export function connectIngest(opts: {
  token: string;
  sessionId: string;
  stream: MediaStream;
  timesliceMs?: number;
  onOpen?: () => void;
  onClose?: () => void;
  onError?: (err: Event) => void;
}): IngestControl {
  // 120 ms chunks (Phase A): small enough to keep mic-to-air latency tight,
  // large enough to avoid excessive WS/encoder churn and webm fragmentation.
  const { token, sessionId, stream, timesliceMs = INGEST_INTERVAL_MS } = opts;
  const ws = new WebSocket(ingestSocketUrl(token, sessionId));
  ws.binaryType = "arraybuffer";

  let recorder: MediaRecorder | null = null;
  const failed = (event: Event) => {
    opts.onError?.(event);
    ws.close();
  };
  for (const track of stream.getTracks()) track.addEventListener("ended", failed);

  ws.onopen = () => {
    try {
      recorder = createRecorder(stream);
      recorder.onerror = failed;
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0 && ws.readyState === WebSocket.OPEN) {
          ws.send(e.data);
        }
      };
      recorder.start(timesliceMs);
    } catch {
      failed(new Event("error"));
      return;
    }
    opts.onOpen?.();
  };
  ws.onclose = () => {
    stopRecorder();
    opts.onClose?.();
  };
  ws.onerror = (err) => opts.onError?.(err);

  function stopRecorder() {
    try {
      if (recorder && recorder.state !== "inactive") recorder.stop();
    } catch {
      // ignore
    }
    recorder = null;
  }

  return {
    stream,
    sendControl(msg) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    },
    close() {
      stopRecorder();
      for (const track of stream.getTracks()) {
        track.removeEventListener("ended", failed);
        track.stop();
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}
