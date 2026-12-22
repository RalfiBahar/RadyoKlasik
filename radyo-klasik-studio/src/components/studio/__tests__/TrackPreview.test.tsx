import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import LibraryBrowser from "../LibraryBrowser";
import Monitor from "../Monitor";
import * as api from "@/lib/api";
import type { Track } from "@/lib/types";

vi.mock("@/lib/api", () => ({
  listTracks: async () => ({ items: [
    { id: "a", title: "First", duration: 200 },
    { id: "b", title: "Second", duration: 110 },
  ] }),
  getStreamUrls: async () => ({ mp3: "/stream" }),
  trackAudioUrl: (id: string) => "/private/" + id,
  addToQueue: vi.fn(),
  controlDeck: vi.fn(),
}));

function Studio() {
  const [preview, show] = useState<Track | null>(null);
  return (
    <>
      <LibraryBrowser preview={preview} onPreview={show} />
      <Monitor nowPlaying={null} mutedFor={preview && "track preview"} leadMs={1650} onLeadChange={vi.fn()} />
    </>
  );
}

const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const audio = () => screen.getByLabelText("Private track preview") as HTMLAudioElement;

describe("Station library preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  it("previews, seeks and changes volume without touching the deck or queue", async () => {
    const { container } = render(<Studio />);
    const monitor = container.querySelector("audio")!;
    await click("Listen monitor");
    const original = monitor.src;
    await click("Preview First");
    expect(monitor.muted).toBe(true);
    expect(audio()).toHaveAttribute("src", "/private/a");
    expect(audio().play).toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Seek preview"), { target: { value: "22" } });
    fireEvent.change(screen.getByLabelText("Preview volume"), { target: { value: "0.3" } });
    expect(audio().currentTime).toBe(22);
    expect(audio().volume).toBe(0.3);
    expect(monitor.currentTime).toBe(0);
    expect(monitor.volume).toBe(0.8);
    await click("Stop preview");
    expect(monitor.muted).toBe(false);
    expect(monitor.src).toBe(original);
    expect(api.addToQueue).not.toHaveBeenCalled();
    expect(api.controlDeck).not.toHaveBeenCalled();
  });

  it("replaces the previous player, stops on end, and still queues only on explicit Add", async () => {
    render(<Studio />);
    await click("Preview First");
    const first = audio();
    await click("Preview Second");
    expect(first.pause).toHaveBeenCalled();
    expect(first).not.toBeInTheDocument();
    expect(audio()).toHaveAttribute("src", "/private/b");
    fireEvent.ended(audio());
    expect(screen.queryByLabelText("Private track preview")).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Add First to queue" })); });
    expect(api.addToQueue).toHaveBeenCalledWith({ trackId: "a" });
    expect(api.addToQueue).toHaveBeenCalledTimes(1);
  });

  it("restores monitor audio if a file fails", async () => {
    const { container } = render(<Studio />);
    const monitor = container.querySelector("audio")!;
    await click("Preview First");
    fireEvent.error(audio());
    expect(screen.getByRole("alert")).toHaveTextContent("Preview failed");
    expect(monitor.muted).toBe(false);
    expect(screen.queryByLabelText("Private track preview")).toBeNull();
  });
});
