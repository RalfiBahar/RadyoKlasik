import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_LEAD_MS, useDeckLead } from "@/lib/useDeckLead";
import type { DeckSnapshot } from "@/lib/useDeck";
import Monitor from "../Monitor";
import StudioPlayer from "../StudioPlayer";

vi.mock("@/lib/api", () => ({
  getStreamUrls: async () => ({ mp3: "/stream" }),
  getWaveform: async () => ({ peaks: [0.4, 0.6] }),
  trackAudioUrl: (id: string) => "/tracks/" + id,
}));

const song: DeckSnapshot = {
  key: 1, trackId: "song", title: "Test", artist: null, album: null,
  thumb: null, source: "autodj", duration: 100, position: 28.35,
  sampledAt: 1000, paused: false, transitioning: false,
};

function setupMonitor() {
  vi.spyOn(performance, "now").mockReturnValue(1000);
  const change = vi.fn();
  const monitor = (deck: DeckSnapshot, leadMs: number) => (
    <Monitor nowPlaying={deck} deck={deck} leadMs={leadMs} onLeadChange={change} />
  );
  const view = render(monitor(song, DEFAULT_LEAD_MS));
  const audio = view.container.querySelector("audio")!;
  let paused = true;
  vi.spyOn(audio, "load").mockImplementation(() => {});
  vi.spyOn(audio, "play").mockImplementation(async () => { paused = false; });
  vi.spyOn(audio, "pause").mockImplementation(() => { paused = true; });
  vi.spyOn(audio, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(audio, "readyState", "get").mockReturnValue(HTMLMediaElement.HAVE_ENOUGH_DATA);
  vi.spyOn(audio, "duration", "get").mockReturnValue(100);
  fireEvent.click(screen.getByRole("switch", { name: "Deck Out" }));
  return {
    audio, change,
    update: (deck: DeckSnapshot, lead = DEFAULT_LEAD_MS) => view.rerender(monitor(deck, lead)),
  };
}

describe("Deck Out lead", () => {
  it("waits for a library track before enabling Deck Out on reload", async () => {
    const props = { leadMs: 1650, onLeadChange: vi.fn() };
    const view = render(<Monitor {...props} nowPlaying={null} />);
    const toggle = screen.getByRole("switch", { name: "Deck Out" });
    expect(toggle).toBeDisabled();
    view.rerender(<Monitor {...props} nowPlaying={song} deck={song} />);
    expect(toggle).toBeEnabled();
    await act(async () => {});
  });

  it("advances the file and applies a single fine adjustment even below the drift tolerance", async () => {
    const { audio, change, update } = setupMonitor();
    expect(await screen.findByRole("slider", { name: "Deck Out lead" })).toHaveValue("1650");
    expect(audio.currentTime).toBe(30);
    fireEvent.click(screen.getByRole("button", { name: /Increase lead/ }));
    expect(change).toHaveBeenCalledWith(1700);
    update(song, 1700);
    expect(audio.currentTime).toBeCloseTo(30.05);
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(change).toHaveBeenLastCalledWith(1650);
    update(song, 0);
    expect(audio.currentTime).toBe(28.35);
    expect(song.position).toBe(28.35);
  });

  it("keeps a paused cue exact, advances on resume and waits for a new song at the end", async () => {
    const { audio, update } = setupMonitor();
    await screen.findByText("Headphones only");
    update({ ...song, paused: true, position: 35 });
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(35);
    update({ ...song, position: 35 });
    expect(audio.currentTime).toBe(36.65);
    expect(audio.paused).toBe(false);
    update({ ...song, position: 99 });
    expect(audio.currentTime).toBe(100);
    expect(audio.paused).toBe(true);
    update({ ...song, key: 2, trackId: "next", position: 0 });
    expect(audio).toHaveAttribute("src", "/tracks/next");
    expect(audio.currentTime).toBe(1.65);
    expect(audio.paused).toBe(false);
  });

  it("measures browser startup lag once and cancels corrections on pause", async () => {
    const { audio, update } = setupMonitor();
    await screen.findByText("Headphones only");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.playing(audio);
      vi.mocked(performance.now).mockReturnValue(1250);
      // The media clock advanced 180 ms during 250 ms of wall time.
      audio.currentTime = 30.18;
      act(() => vi.advanceTimersByTime(250));
      expect(audio.currentTime).toBeCloseTo(30.25 + 0.07);
      fireEvent.playing(audio);
      expect(vi.getTimerCount()).toBe(0);
      update({ ...song, sampledAt: 1250, position: 40 });
      fireEvent.playing(audio);
      update({ ...song, paused: true, position: 41 });
      act(() => vi.advanceTimersByTime(250));
      expect(audio.currentTime).toBe(41);
      expect(audio.paused).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves Listen on the public stream through timing and transport changes", async () => {
    const { audio, update } = setupMonitor();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Listen monitor" }));
    const src = audio.src;
    expect(src).toContain("/stream?t=");
    audio.currentTime = 6;
    update({ ...song, paused: true }, 2200);
    expect(audio.src).toBe(src);
    expect(audio.currentTime).toBe(6);
    expect(audio.paused).toBe(false);
  });

  it("moves the amber cue with the headphones and leaves the on-air slider unchanged", async () => {
    vi.spyOn(performance, "now").mockReturnValue(1000);
    const player = (leadMs: number) => (
      <StudioPlayer nowPlaying={song} deck={song} onAir leadMs={leadMs} onControl={vi.fn()} />
    );
    const view = render(player(DEFAULT_LEAD_MS));
    expect(await screen.findByTestId("waveform-cue")).toHaveStyle({ left: "30%" });
    view.rerender(player(2650));
    expect(screen.getByTestId("waveform-cue")).toHaveStyle({ left: "31%" });
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "0:28");
    view.rerender(player(0));
    expect(screen.queryByTestId("waveform-cue")).toBeNull();
  });

  it("remembers each DJ's setting locally, including zero, and ignores invalid settings", () => {
    const jwt = (sub: string) => "a." + btoa(JSON.stringify({ sub })) + ".b";
    const { result, rerender } = renderHook((id: string) => useDeckLead(jwt(id)), { initialProps: "one" });
    expect(result.current.leadMs).toBe(1650);
    act(() => result.current.changeLead(0));
    rerender("two");
    expect(result.current.leadMs).toBe(1650);
    act(() => result.current.changeLead(2200));
    act(() => result.current.changeLead(Infinity));
    expect(result.current.leadMs).toBe(2200);
    rerender("one");
    expect(result.current.leadMs).toBe(0);
    rerender("two");
    expect(result.current.leadMs).toBe(2200);
  });

  it("keeps a saved 1.50 s lead until Reset restores the station default", () => {
    const key = "rk_studio_deck_lead_ms:existing";
    const token = "a." + btoa(JSON.stringify({ sub: "existing" })) + ".b";
    localStorage.setItem(key, "1500");
    const { result } = renderHook(() => useDeckLead(token));
    expect(result.current.leadMs).toBe(1500);
    act(() => result.current.changeLead(DEFAULT_LEAD_MS));
    expect(result.current.leadMs).toBe(1650);
    expect(localStorage.getItem(key)).toBeNull();
  });
});
