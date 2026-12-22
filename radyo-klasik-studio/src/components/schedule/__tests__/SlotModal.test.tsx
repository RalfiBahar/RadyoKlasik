import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SlotModal from "../SlotModal";
import { createSlot } from "@/lib/api";

vi.mock("@/lib/api", () => ({ createSlot: vi.fn(), updateSlot: vi.fn(), deleteSlot: vi.fn() }));
const onSaved = vi.fn();
const show = {
  id: "s", title: "Late show", tagline: null, color: null, playlistId: null, playlistName: null, hosts: [],
};
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));

beforeEach(() => {
  vi.resetAllMocks();
  render(<SlotModal shows={[show]} playlists={[]} onClose={vi.fn()} onSaved={onSaved}
    draft={{ dayOfWeek: 1, date: "2026-12-14", startMinute: 0 }} />);
});

it("shows the padded weekly recording window across midnight and saves it", async () => {
  const enabled = screen.getByLabelText("Record automatically");
  expect(enabled).not.toBeChecked();
  fireEvent.click(enabled);
  change("Start early (min)", "2");
  change("End late (min)", "3");
  expect(screen.getByText(/23:58–01:03 · 65 min each week/)).toBeInTheDocument();
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(createSlot).toHaveBeenCalledWith(expect.objectContaining({
    autoRecord: true, recordBefore: 2, recordAfter: 3, dayOfWeek: 1, date: null, showId: "s",
  }));
});

it("shows the server limit and clears hidden padding when saving without recording", async () => {
  const enabled = screen.getByLabelText("Record automatically");
  fireEvent.click(enabled);
  change("End late (min)", "31");
  vi.mocked(createSlot).mockRejectedValueOnce(new Error("Recording padding must be 0 to 30 whole minutes"));
  save();
  expect(await screen.findByText(/Recording padding must/)).toBeInTheDocument();
  expect(onSaved).not.toHaveBeenCalled();
  fireEvent.click(enabled);
  fireEvent.change(screen.getByLabelText(/Repeats/), { target: { value: "once" } });
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(createSlot).toHaveBeenLastCalledWith(expect.objectContaining({
    autoRecord: false, recordBefore: 0, recordAfter: 0, dayOfWeek: null, date: "2026-12-14",
  }));
});
