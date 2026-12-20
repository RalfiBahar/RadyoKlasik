import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import RecordingsPage from "@/app/(app)/recordings/page";
import RecorderCard from "@/components/recordings/RecorderCard";
import StudioRecorder from "@/components/studio/StudioRecorder";
import * as api from "@/lib/api";
import type { RecorderStatus, RecordingItem } from "@/lib/types";

vi.mock("@/lib/auth", () => ({ useAuth: () => ({ role: "dj" }) }));
vi.mock("@/components/AppShell", () => ({
  SectionGuard: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/api", () => ({
  getRecorder: vi.fn(),
  getScheduleNow: vi.fn(),
  listArtworks: vi.fn(),
  listRecordings: vi.fn(),
  startRecorder: vi.fn(),
  stopRecorder: vi.fn(),
}));

const idle: RecorderStatus = {
  recording: false, startedAt: null, elapsedSec: 0, title: null, artist: null,
  artwork: null, startedBy: null, maxHours: 6, last: null,
};

describe("programme recorder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getRecorder).mockResolvedValue(idle);
    vi.mocked(api.getScheduleNow).mockResolvedValue({ active: null, timezone: "Europe/Istanbul" });
    vi.mocked(api.listArtworks).mockResolvedValue({ items: [] });
  });

  afterEach(() => { vi.useRealTimers(); });

  it("refreshes exactly once after the first save since the server started", async () => {
    vi.useFakeTimers();
    const onSaved = vi.fn();
    await act(async () => {
      render(<RecorderCard artworks={[]} onSaved={onSaved} canManageArtwork={false} />);
    });
    expect(onSaved).not.toHaveBeenCalled();
    vi.mocked(api.getRecorder).mockResolvedValue({
      ...idle, last: { ok: true, at: new Date().toISOString(), title: "First show" },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("loads the next archive page at the current offset", async () => {
    const item = (id: number) => ({
      id: String(id), title: `Show ${id}`, date: new Date().toISOString(),
    } as RecordingItem);
    vi.mocked(api.listRecordings)
      .mockResolvedValueOnce({ total: 26, items: Array.from({ length: 25 }, (_, i) => item(i)) })
      .mockResolvedValueOnce({ total: 26, items: [item(25)] });
    render(<RecordingsPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Load more/ }));
    expect(await screen.findByText("Show 25")).toBeInTheDocument();
    expect(screen.getAllByText("Show 0")).toHaveLength(1);
    expect(api.listRecordings).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 25 }));
  });

  it("keeps recording when the studio dialog closes and exposes a live timer", async () => {
    const running = { ...idle, recording: true, startedAt: new Date().toISOString() };
    vi.mocked(api.startRecorder).mockResolvedValue(running);
    const { rerender } = render(<StudioRecorder status={idle} />);
    fireEvent.click(screen.getByRole("button", { name: "Open studio recorder" }));
    await screen.findByText("Idle");
    fireEvent.change(screen.getByPlaceholderText("Morning Delight"), { target: { value: "Concert" } });
    fireEvent.click(screen.getByRole("button", { name: /Start recording/ }));
    await screen.findByRole("button", { name: /Stop & save/ });
    expect(api.startRecorder).toHaveBeenCalledWith(expect.objectContaining({ title: "Concert" }));
    rerender(<StudioRecorder status={running} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText(/REC 00:/)).toBeInTheDocument();
    expect(api.stopRecorder).not.toHaveBeenCalled();
  });
});
