import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calibrateLead } from "../calibration";

const stop = vi.fn();
const end = vi.fn();
const sent = vi.fn();
const disconnect = vi.fn();
const closeContext = vi.fn(async () => {});
const connect = vi.fn();
const automated = vi.fn();
const media = { getTracks: () => [{ stop }] };

let socket: WebSocket;
let clock: AudioContext;
let encoder: MediaRecorder;

function message(data: string) {
  socket.onmessage!(new MessageEvent("message", { data }));
}

describe("Private timing measurement", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal("AudioContext", class {
      constructor() { clock = this as unknown as AudioContext; }
      currentTime = 0;
      resume = async () => {};
      close = closeContext;
      createOscillator = () => ({ frequency: { value: 0 }, start: vi.fn(), connect: (node: GainNode) => node });
      createGain = () => ({ gain: { value: 0, setValueAtTime: automated }, connect });
      createMediaStreamDestination = () => ({ stream: media });
    });
    vi.stubGlobal("MediaRecorder", class {
      constructor(public stream: MediaStream) { encoder = this as unknown as MediaRecorder; }
      state = "recording";
      stop = end;
      start = vi.fn();
    });
    vi.stubGlobal("WebSocket", class {
      constructor(public url: string) { socket = this as unknown as WebSocket; }
      send = sent;
      close = disconnect;
    });
    vi.spyOn(performance, "now").mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends only a generated signal and discounts mixer age and half the network round trip", async () => {
    const result = calibrateLead("staff", new AbortController().signal, vi.fn());
    expect(new URL(socket.url).pathname).toBe("/ws/calibrate");
    message("ready");
    expect(connect).toHaveBeenCalledWith({ stream: media });
    expect(encoder.stream).toBe(media);
    expect(encoder.start).toHaveBeenCalledWith(120);
    expect(automated).toHaveBeenCalledTimes(8);
    expect(sent).toHaveBeenCalledWith("ping");
    vi.mocked(performance.now).mockReturnValue(100);
    message("pong");
    for (const [i, t] of [2, 2.75, 3.65, 4.7].entries()) {
      Object.assign(clock, { currentTime: t + 1.8 });
      message(JSON.stringify({ count: i + 1, ageMs: 100 }));
    }
    expect((await result).leadMs).toBe(1650);
    expect(end).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(closeContext).toHaveBeenCalledOnce();
  });

  it("fails closed for a missing pulse", async () => {
    const result = calibrateLead("staff", new AbortController().signal, vi.fn());
    message("ready");
    message(JSON.stringify({ count: 2, ageMs: 0 }));
    await expect(result).rejects.toThrow("unavailable");
    expect(stop).toHaveBeenCalledOnce();
  });

  it("releases both sides on timeout or cancellation without returning a number", async () => {
    const run = new AbortController();
    const attempt = calibrateLead("staff", run.signal, vi.fn());
    message("ready");
    run.abort();
    await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
    const second = calibrateLead("staff", new AbortController().signal, vi.fn());
    message("ready");
    vi.advanceTimersByTime(14000);
    await expect(second).rejects.toThrow("timed out");
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(end).toHaveBeenCalledTimes(2);
    expect(closeContext).toHaveBeenCalledTimes(2);
  });
});
