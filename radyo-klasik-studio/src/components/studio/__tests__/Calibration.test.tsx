import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import CalibrationControl from "../CalibrationControl";
import { calibrateLead, estimateLead } from "@/lib/calibration";

vi.mock("@/lib/calibration", async (original) => ({
  ...await original<typeof import("@/lib/calibration")>(), calibrateLead: vi.fn(),
}));

const calibrate = vi.mocked(calibrateLead);
const start = () => fireEvent.click(screen.getByRole("button", { name: "Calibrate lead" }));

describe("Automatic lead calibration", () => {
  it("takes the median on the 50 ms slider grid and reports pulse spread", () => {
    expect(estimateLead([1644, 1664, 1622, 1677])).toEqual({ leadMs: 1650, spreadMs: 55 });
  });

  it("rejects a partial, inconsistent, nonnumeric or out-of-range measurement", () => {
    for (const values of [[1500, 1500], [1200, 1500, 1490, 1500], [NaN, 1600, 1600, 1600],
      [-1, 20, 20, 20], [3950, 3999, 4001, 4000]]) {
      expect(() => estimateLead(values)).toThrow(/inconsistent/);
    }
  });

  it("leaves the current lead alone until the DJ accepts a result", async () => {
    const apply = vi.fn();
    calibrate.mockResolvedValueOnce({ leadMs: 1800, spreadMs: 14 });
    render(<CalibrationControl token="staff" leadMs={1650} onApply={apply} />);
    start();
    const use = await screen.findByRole("button", { name: "Use 1.80 s" });
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(use);
    expect(apply).toHaveBeenCalledWith(1800);
    expect(screen.queryByText(/Suggested lead/)).toBeNull();
  });

  it("does not replace a saved lead on error, same-value result or dismissal", async () => {
    const apply = vi.fn();
    calibrate.mockRejectedValueOnce(new Error("Timing input busy"))
      .mockResolvedValueOnce({ leadMs: 1650, spreadMs: 21 });
    render(<CalibrationControl token="staff" leadMs={1650} onApply={apply} />);
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("busy");
    start();
    expect(await screen.findByText("Already set")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(apply).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("aborts on cancel and when leaving the console", async () => {
    const signals: AbortSignal[] = [];
    calibrate.mockImplementation((_token, signal, progress) => new Promise((_, reject) => {
      signals.push(signal);
      progress(1);
      signal.addEventListener("abort", () => reject(new Error("cancelled")));
    }));
    const view = render(<CalibrationControl token="staff" leadMs={1650} onApply={vi.fn()} />);
    start();
    expect(screen.getByRole("progressbar")).toHaveAttribute("value", "1");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("button", { name: "Calibrate lead" });
    expect(signals[0].aborted).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    start();
    view.unmount();
    expect(signals[1].aborted).toBe(true);
  });
});
