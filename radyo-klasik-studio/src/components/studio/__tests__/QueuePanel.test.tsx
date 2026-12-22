import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import QueuePanel from "@/components/studio/QueuePanel";
import * as api from "@/lib/api";
import type { AutoDjQueueItem, QueueItem } from "@/lib/types";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    reorderQueue: vi.fn().mockResolvedValue({ items: [], nowPlaying: null }),
    removeFromQueue: vi.fn().mockResolvedValue({ items: [], nowPlaying: null }),
  };
});

function item(id: string, title: string): QueueItem {
  return {
    id,
    track: { id: `tr-${id}`, title, artist: "X", album: null, type: "song", duration: 100, artworkUrl: null },
    requestedBy: null,
    status: "pending",
    position: 0,
    addedAt: new Date().toISOString(),
  };
}

function autodjItem(id: string, title: string): AutoDjQueueItem {
  return {
    id,
    source: "autodj",
    kind: "song",
    track: {
      id: `tr-${id}`,
      title,
      artist: "Auto",
      album: null,
      type: "song",
      duration: 120,
      artworkUrl: null,
    },
    position: 0,
  };
}

describe("station clock estimates", () => {
  const deck = {
    key: 1, trackId: "now", title: "Playing", artist: null, album: null, thumb: null, source: "autodj",
    sampledAt: 1000, position: 50, duration: 100, paused: false, transitioning: false, crossfade: 3,
  };
  const schedule = {
    timezone: "Europe/Istanbul", active: null,
    next: { slotId: "s", title: "News", startsAt: "2026-12-08T07:03:00Z" },
  };
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-08T07:00:00.500Z"));
    vi.spyOn(performance, "now").mockReturnValue(1000);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("overlaps each transition including AutoDJ and only warns about manual requests", () => {
    const items = [item("a", "First"), item("b", "Second")];
    const props = { deck, schedule, autopilot: true, autodjItems: [autodjItem("auto", "Rotation")] };
    const { rerender } = render(<QueuePanel {...props} items={items} />);
    expect(screen.getByText("10:00:47–10:02:27")).toBeInTheDocument();
    expect(screen.getByText("10:02:24–10:04:04")).toBeInTheDocument();
    expect(screen.getByText("10:04:01–10:06:01")).toBeInTheDocument();
    expect(screen.getByText("Requests finish ≈ 10:04:04")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Over by 1:04 · News at 10:03:00");
    rerender(<QueuePanel {...props} items={items.slice(0, 1)} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("10:02:24–10:04:24")).toBeInTheDocument();
  });

  it("hides estimates on pause and recalculates after a seek without crossfade", () => {
    const items = [item("a", "First")];
    const { rerender } = render(<QueuePanel deck={{ ...deck, paused: true }} items={items} schedule={schedule} />);
    expect(screen.getByText(/Timing paused/)).toBeInTheDocument();
    expect(screen.queryByText(/Requests finish/)).toBeNull();
    rerender(<QueuePanel deck={{ ...deck, position: 85, crossfade: 0 }} items={items} schedule={schedule} />);
    expect(screen.getByText("10:00:15–10:01:55")).toBeInTheDocument();
  });

  it("does not forecast past a missing duration or place a start in the past", () => {
    const missing = item("b", "Missing");
    missing.track!.duration = 0;
    const items = [item("a", "First"), missing, item("c", "Last")];
    render(<QueuePanel deck={{ ...deck, position: 99 }} items={items} schedule={schedule} />);
    expect(screen.getByText("10:00:00–10:01:40")).toBeInTheDocument();
    expect(screen.getAllByText(/\d{2}:\d{2}:\d{2}–/)).toHaveLength(1);
    expect(screen.queryByText(/Requests finish/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("QueuePanel — drag reorder & remove call the Phase 3 API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("drag-reordering posts the new order to reorderQueue", async () => {
    const items = [item("a", "Alpha"), item("b", "Beta"), item("c", "Gamma")];
    render(<QueuePanel items={items} onChanged={() => {}} />);

    const first = screen.getByTestId("queue-item-a");
    const third = screen.getByTestId("queue-item-c");

    fireEvent.dragStart(first);
    fireEvent.dragOver(third);
    fireEvent.drop(third);

    await waitFor(() => expect(api.reorderQueue).toHaveBeenCalledTimes(1));
    expect(api.reorderQueue).toHaveBeenCalledWith(["b", "c", "a"]);
  });

  it("shows the requested duration and moves a track without dragging", async () => {
    const items = [item("a", "Alpha"), item("b", "Beta")];
    render(<QueuePanel items={items} onChanged={() => {}} />);
    expect(screen.getByText("Queued · 3:20")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move Alpha up" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Move Beta up" }));
    await waitFor(() => expect(api.reorderQueue).toHaveBeenCalledWith(["b", "a"]));
  });

  it("reports a failed edit and fetches the latest queue", async () => {
    vi.mocked(api.removeFromQueue).mockRejectedValueOnce(new Error("Queue has changed"));
    const refresh = vi.fn();
    render(<QueuePanel items={[item("a", "Alpha")]} onChanged={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove Alpha" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Queue has changed");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("removing an item calls removeFromQueue with its id", async () => {
    const items = [item("a", "Alpha"), item("b", "Beta")];
    render(<QueuePanel items={items} onChanged={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /Remove Beta/ }));
    await waitFor(() => expect(api.removeFromQueue).toHaveBeenCalledWith("b"));
  });

  it("renders source badges (USER for songs, BREAK for jingles)", () => {
    const song = item("a", "Song");
    const jingle = item("b", "Jingle");
    jingle.track!.type = "jingle";
    render(<QueuePanel items={[song, jingle]} onChanged={() => {}} />);
    expect(screen.getByText("USER")).toBeInTheDocument();
    expect(screen.getByText("BREAK")).toBeInTheDocument();
  });

  it("renders AutoDJ preview items when autopilot is on", () => {
    render(
      <QueuePanel
        items={[]}
        autodjItems={[autodjItem("auto-a", "Rotation A")]}
        autopilot
      />
    );
    expect(screen.getByText("AutoDJ rotation")).toBeInTheDocument();
    expect(screen.getByText("Rotation A")).toBeInTheDocument();
    expect(screen.getByText("AUTO")).toBeInTheDocument();
    expect(screen.queryByText(/Queue is empty/)).not.toBeInTheDocument();
  });
});
