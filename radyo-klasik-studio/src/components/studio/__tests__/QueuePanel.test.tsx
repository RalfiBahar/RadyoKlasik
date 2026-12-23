import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import QueuePanel from "@/components/studio/QueuePanel";
import LibraryBrowser from "@/components/studio/LibraryBrowser";
import * as api from "@/lib/api";
import type { AutoDjQueueItem, QueueItem } from "@/lib/types";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    listTracks: async () => ({ items: [{ id: "new-song", title: "Sonata", duration: 180 }] }),
    addToQueue: vi.fn(),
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

describe("Station library to Next", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  async function startDrag(items: QueueItem[] = [], withRotation = false) {
    const refresh = vi.fn();
    const preview = vi.fn();
    render(
      <>
        <LibraryBrowser preview={null} onPreview={preview} />
        <QueuePanel items={items} onChanged={refresh} autopilot={withRotation}
          autodjItems={[autodjItem("auto", "Rotation")]} />
      </>
    );
    const source = (await screen.findByText("Sonata")).closest("li")!;
    expect(source.draggable).toBe(true);
    const data = new Map<string, string>();
    const dataTransfer = {
      get types() { return [...data.keys()]; },
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      effectAllowed: "",
      dropEffect: "",
    };
    fireEvent.dragStart(source, { dataTransfer });
    expect(dataTransfer.effectAllowed).toBe("copy");
    // jsdom has no native DragEvent. MouseEvent supplies the row coordinates.
    const drag = (type: string, target: Element, clientY = 0) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
      Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
      fireEvent(target, event);
    };
    return { source, drag, refresh, preview, dataTransfer };
  }

  it("drops into an empty queue once without previewing or removing the library track", async () => {
    const { source, drag, refresh, preview, dataTransfer } = await startDrag();
    const list = screen.getByTestId("queue-list");
    drag("dragover", list);
    expect(dataTransfer.dropEffect).toBe("copy");
    expect(screen.getByText("Drop to play next")).toBeInTheDocument();
    expect(api.addToQueue).not.toHaveBeenCalled();
    drag("drop", list);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(api.addToQueue).toHaveBeenCalledOnce();
    expect(api.addToQueue).toHaveBeenCalledWith({ trackId: "new-song" });
    expect(preview).not.toHaveBeenCalled();
    expect(source).toBeInTheDocument();
  });

  it.each([
    [105, 0, "Drop to play next"],
    [155, 1, "Drop at #2"],
  ] as const)("inserts at the indicated edge of a request at y=%i", async (y, position, hint) => {
    const { drag, refresh } = await startDrag([item("a", "Alpha"), item("b", "Beta")]);
    const row = screen.getByTestId("queue-item-a");
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 300, 60));
    const title = screen.getByText("Alpha");
    drag("dragenter", title, y);
    expect(screen.getByText(hint)).toBeInTheDocument();
    drag("drop", title, y);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(api.addToQueue).toHaveBeenCalledOnce();
    expect(api.addToQueue).toHaveBeenCalledWith({ trackId: "new-song", position });
    expect(api.reorderQueue).not.toHaveBeenCalled();
  });

  it.each(["queue-list", "autodj-item-auto"])("appends before AutoDJ when dropped on %s", async (id) => {
    const { drag, refresh } = await startDrag([item("a", "Alpha")], true);
    const target = screen.getByTestId(id);
    drag("dragover", target);
    expect(screen.getByText("Drop at end")).toBeInTheDocument();
    drag("drop", target);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(api.addToQueue).toHaveBeenCalledOnce();
    expect(api.addToQueue).toHaveBeenCalledWith({ trackId: "new-song" });
    expect(api.reorderQueue).not.toHaveBeenCalled();
  });

  it("clears cancelled drags and ignores external drops", async () => {
    const { source, drag } = await startDrag();
    const list = screen.getByTestId("queue-list");
    drag("dragover", list);
    fireEvent.dragLeave(list);
    expect(screen.queryByText("Drop to play next")).toBeNull();
    drag("dragover", list);
    fireEvent.dragEnd(source);
    expect(screen.queryByText("Drop to play next")).toBeNull();
    fireEvent.drop(list, { dataTransfer: { types: ["Files", "text/plain"] } });
    expect(api.addToQueue).not.toHaveBeenCalled();
  });

  it("shows a failed drop and refreshes the queue", async () => {
    vi.mocked(api.addToQueue).mockRejectedValueOnce(new Error("Track unavailable"));
    const { drag, refresh } = await startDrag();
    drag("drop", screen.getByTestId("queue-list"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Track unavailable");
    expect(refresh).toHaveBeenCalledOnce();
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
