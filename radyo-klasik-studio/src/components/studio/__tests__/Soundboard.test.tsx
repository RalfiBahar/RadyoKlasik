import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import Soundboard from "../Soundboard";
import * as api from "@/lib/api";
import type { PlayingJingle, TrackListResponse } from "@/lib/types";

vi.mock("@/lib/api", () => ({
  getSoundboard: vi.fn(), controlSoundboard: vi.fn(), listTracks: vi.fn(),
}));

const clip = { trackId: "ident", title: "Station ID", key: 7, playing: true, remaining: 4.1 };
const list: TrackListResponse = {
  items: [{ id: clip.trackId, title: clip.title, type: "jingle", duration: 6, artist: null, album: null, artworkUrl: null }],
  page: 1, pageSize: 6, total: 1, totalSizeMb: 1, counts: { all: 1, jingle: 1, commercial: 0, song: 0 },
};
const toggle = () => fireEvent.click(screen.getByRole("button", { name: "Jingle soundboard" }));
const pad = () => screen.findByRole("button", { name: "Play Station ID on air" });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getSoundboard).mockResolvedValue(null);
  vi.mocked(api.listTracks).mockResolvedValue(list);
});

it("sends a single play at the selected level and stops the matching clip even when collapsed", async () => {
  let current: PlayingJingle | null = null;
  vi.mocked(api.getSoundboard).mockImplementation(async () => current);
  vi.mocked(api.controlSoundboard).mockImplementation(async action => {
    current = action.action === "play" ? clip : null;
    return current;
  });
  render(<Soundboard />);
  expect(api.listTracks).not.toHaveBeenCalled();
  toggle();
  const button = await pad();
  expect(api.listTracks).toHaveBeenCalledWith(expect.objectContaining({ type: "jingle", page: 1 }), expect.anything());
  expect(screen.getByText(/broadcast immediately/)).toBeInTheDocument();
  const slider = screen.getByLabelText("Jingle volume");
  fireEvent.change(slider, { target: { value: "0.45" } });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByRole("status")).toHaveTextContent("On air · Station ID · 0:05");
  expect(api.controlSoundboard).toHaveBeenCalledOnce();
  expect(api.controlSoundboard).toHaveBeenCalledWith({ action: "play", trackId: "ident", volume: 0.45 });
  expect(button).toBeDisabled();
  expect(slider).toBeDisabled();
  toggle();
  fireEvent.click(screen.getByRole("button", { name: "Stop jingle" }));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(api.controlSoundboard).toHaveBeenLastCalledWith({ action: "stop", key: 7 });
});

it("disables pads when the DJ lacks access or the mixer is offline", async () => {
  const { rerender } = render(<Soundboard blocked="Outside your show" />);
  toggle();
  expect(await pad()).toBeDisabled();
  expect(screen.getByText("Outside your show")).toBeInTheDocument();
  toggle();
  vi.mocked(api.getSoundboard).mockRejectedValue(new Error("offline"));
  rerender(<Soundboard />);
  toggle();
  expect(await screen.findByRole("alert")).toHaveTextContent(/unavailable/);
  expect(await pad()).toBeDisabled();
  expect(api.controlSoundboard).not.toHaveBeenCalled();
});

it("pages through jingles and surfaces a conflict without claiming a clip is live", async () => {
  vi.mocked(api.listTracks).mockResolvedValueOnce({ ...list, total: 7 });
  vi.mocked(api.controlSoundboard).mockRejectedValue(new Error("Another jingle is playing."));
  render(<Soundboard />);
  toggle();
  fireEvent.click(await screen.findByLabelText("Next jingles"));
  fireEvent.click(await pad());
  expect(api.listTracks).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }), expect.anything());
  expect(await screen.findByRole("alert")).toHaveTextContent("Another jingle is playing.");
  expect(screen.queryByRole("status")).toBeNull();
});

it("points to the library when there are no jingles", async () => {
  vi.mocked(api.listTracks).mockResolvedValue({ ...list, items: [], total: 0 });
  render(<Soundboard />);
  toggle();
  expect(await screen.findByText(/tagged Jingle in Media Library/)).toBeInTheDocument();
});
