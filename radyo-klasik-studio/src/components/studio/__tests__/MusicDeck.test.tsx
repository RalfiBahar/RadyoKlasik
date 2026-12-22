import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { DeckSnapshot } from "@/lib/useDeck";
import { deckPosition } from "@/lib/useDeck";
import StudioPlayer from "../StudioPlayer";
import Waveform from "../Waveform";

vi.mock("@/lib/api", () => ({
  getWaveform: async () => ({ peaks: [0.1, 0.3, 0.1, 0.1, 1] }),
}));

function deck(): DeckSnapshot {
  return {
    key: 10, trackId: "song", title: "Nocturne", artist: "Piano",
    thumb: null, source: "request", album: null, duration: 100, position: 12,
    sampledAt: performance.now() - 2000, paused: true, transitioning: false,
  };
}

describe("music deck", () => {
  it("holds time while paused and tracks mixer time under a live mic", () => {
    const d = deck();
    expect(deckPosition(d)).toBe(12);
    expect(deckPosition({ ...d, paused: false })).toBeGreaterThanOrEqual(14);
    expect(deckPosition({ ...d, position: 99, paused: false })).toBe(100);
  });

  it("keeps the song under the mic and offers a separate resume control", async () => {
    const control = vi.fn();
    const d = deck();
    render(<StudioPlayer nowPlaying={d} onAir deck={d} onControl={control} />);
    expect(await screen.findByText("Nocturne")).toBeInTheDocument();
    expect(screen.getByText("0:12")).toBeInTheDocument();
    expect(screen.queryByTestId("waveform-cue")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resume music" }));
    expect(control).toHaveBeenCalledWith({ action: "resume" });
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowLeft" });
    expect(control).toHaveBeenLastCalledWith({ action: "seek", position: 7 });
  });

  it("shows read-only transport to guests and guards the crossfade", async () => {
    const d = { ...deck(), paused: false };
    const { rerender } = render(<StudioPlayer nowPlaying={d} onAir={false} deck={d} />);
    expect(await screen.findByTestId("waveform-cue")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    rerender(<StudioPlayer nowPlaying={d} onAir={false} deck={{ ...d, transitioning: true }} onControl={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Pause music" })).toBeDisabled();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("previews a drag, seeks only on release, and cancels on Escape", () => {
    const seek = vi.fn();
    render(<Waveform duration={100} onSeek={seek} />);
    const wave = screen.getByRole("slider");
    wave.setPointerCapture = vi.fn();
    vi.spyOn(wave, "getBoundingClientRect").mockReturnValue({ left: 10, width: 200 } as DOMRect);
    const pointer = (type: string, clientX: number) =>
      fireEvent(wave, new MouseEvent(type, { bubbles: true, clientX }));
    pointer("pointerdown", 10);
    pointer("pointermove", 110);
    expect(screen.getByText("0:50")).toBeInTheDocument();
    expect(seek).not.toHaveBeenCalled();
    pointer("pointerup", 160);
    expect(seek).toHaveBeenCalledWith(75);
    pointer("pointerdown", 30);
    fireEvent.keyDown(wave, { key: "Escape" });
    pointer("pointerup", 90);
    expect(seek).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(wave, { key: "End" });
    expect(seek).toHaveBeenLastCalledWith(99.9);
  });
});
