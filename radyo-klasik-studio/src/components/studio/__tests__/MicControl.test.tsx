import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import MicControl from "@/components/studio/MicControl";
import * as api from "@/lib/api";
import * as mic from "@/lib/mic";
import type { StudioSession, StudioState } from "@/lib/types";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    startStudioSession: vi.fn(),
    stopStudioSession: vi.fn(),
    setStudioMode: vi.fn(),
  };
});

vi.mock("@/lib/mic", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mic")>();
  return {
    ...actual,
    captureMic: vi.fn(),
    connectIngest: vi.fn(),
  };
});

const idle: StudioState = {
  onAir: false,
  state: "idle",
  mode: null,
  sessionId: null,
  show: null,
  dj: null,
  levels: { mic: 0 },
};

const live: StudioState = {
  onAir: true,
  state: "voiceover",
  mode: "voiceover",
  sessionId: "sess-1",
  show: "Show",
  dj: "DJ",
  levels: { mic: 0.4 },
};

describe("MicControl — toggling drives session/start + ingest WS", () => {
  let sendControl: ReturnType<typeof vi.fn>;
  let closeIngest: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    sendControl = vi.fn();
    closeIngest = vi.fn();
    (api.startStudioSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      sessionId: "sess-1",
      mode: "voiceover",
      ingest: { transport: "ws-opus", path: "/ws/ingest", query: { session: "sess-1" }, mount: "/live" },
    });
    (api.stopStudioSession as ReturnType<typeof vi.fn>).mockResolvedValue(idle);
    (mic.captureMic as ReturnType<typeof vi.fn>).mockResolvedValue({
      getTracks: () => [],
    });
    (mic.connectIngest as ReturnType<typeof vi.fn>).mockReturnValue({
      sendControl,
      close: closeIngest,
      stream: {},
    });
  });

  it("turning the mic ON starts a session and opens the ingest WS", async () => {
    render(<MicControl studio={idle} token="jwt.tok" onChanged={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));

    await waitFor(() => expect(api.startStudioSession).toHaveBeenCalledTimes(1));
    expect(api.startStudioSession).toHaveBeenCalledWith({ mode: "voiceover" });
    await waitFor(() => expect(mic.captureMic).toHaveBeenCalled());
    expect(mic.connectIngest).toHaveBeenCalledTimes(1);
    const arg = (mic.connectIngest as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(arg.token).toBe("jwt.tok");
    expect(arg.sessionId).toBe("sess-1");
  });

  it("sends initial mic controls after the ingest socket opens", async () => {
    render(<MicControl studio={idle} token="jwt.tok" onChanged={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));
    await waitFor(() => expect(mic.connectIngest).toHaveBeenCalledTimes(1));

    expect(sendControl).not.toHaveBeenCalled();
    const arg = (mic.connectIngest as ReturnType<typeof vi.fn>).mock.calls[0][0];
    arg.onOpen();
    expect(sendControl).toHaveBeenCalledWith({
      mode: "voiceover",
      micGain: 1,
      duckLevel: 0.25,
    });
  });

  it("never reserves a studio session if microphone capture fails", async () => {
    (mic.captureMic as ReturnType<typeof vi.fn>).mockRejectedValue(
      new DOMException("denied", "NotAllowedError")
    );

    render(<MicControl studio={idle} token="jwt.tok" onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));

    expect(await screen.findByText(/Microphone access was blocked/)).toBeInTheDocument();
    expect(api.startStudioSession).not.toHaveBeenCalled();
    expect(api.stopStudioSession).not.toHaveBeenCalled();
    expect(mic.connectIngest).not.toHaveBeenCalled();
  });

  it("asks for the microphone before reserving the session", async () => {
    render(<MicControl studio={idle} token="jwt.tok" onChanged={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));

    await waitFor(() => expect(api.startStudioSession).toHaveBeenCalledTimes(1));
    const micOrder = (mic.captureMic as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const sessionOrder = (api.startStudioSession as ReturnType<typeof vi.fn>).mock
      .invocationCallOrder[0];
    expect(micOrder).toBeLessThan(sessionOrder);
  });

  it("turning the mic OFF stops the session", async () => {
    render(<MicControl studio={idle} token="jwt.tok" />);
    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Turn microphone off/ }));
    await waitFor(() => expect(api.stopStudioSession).toHaveBeenCalledWith("sess-1"));
    expect(closeIngest).toHaveBeenCalledOnce();
    vi.mocked(mic.connectIngest).mock.calls[0][0].onClose?.();
    expect(api.stopStudioSession).toHaveBeenCalledOnce();
  });

  it("releases its stream and reservation when leaving the studio", async () => {
    const { unmount } = render(<MicControl studio={idle} token="jwt.tok" />);
    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));
    await screen.findByRole("button", { name: /Turn microphone off/ });
    unmount();
    expect(closeIngest).toHaveBeenCalledOnce();
    expect(api.stopStudioSession).toHaveBeenCalledWith("sess-1");
  });

  it("drops late microphone permission without reserving airtime", async () => {
    let grant!: (stream: MediaStream) => void;
    vi.mocked(mic.captureMic).mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
    const stop = vi.fn();
    const { unmount } = render(<MicControl studio={idle} token="jwt.tok" />);
    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));
    unmount();
    await act(async () => grant({ getTracks: () => [{ stop }] } as unknown as MediaStream));
    expect(stop).toHaveBeenCalledOnce();
    expect(api.startStudioSession).not.toHaveBeenCalled();
  });

  it("cancels a pending reservation if the DJ navigates away", async () => {
    let finish!: (session: StudioSession) => void;
    vi.mocked(api.startStudioSession).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const stop = vi.fn();
    vi.mocked(mic.captureMic).mockResolvedValueOnce({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    const { unmount } = render(<MicControl studio={idle} token="jwt.tok" />);
    fireEvent.click(screen.getByRole("button", { name: /Turn microphone on/ }));
    await waitFor(() => expect(api.startStudioSession).toHaveBeenCalledOnce());
    unmount();
    expect(stop).toHaveBeenCalledOnce();
    await act(async () => finish({ sessionId: "late" } as StudioSession));
    expect(api.stopStudioSession).toHaveBeenCalledWith("late");
    expect(mic.connectIngest).not.toHaveBeenCalled();
  });

  it("leaves another DJ's session alone", () => {
    const { unmount } = render(<MicControl studio={live} token="jwt.tok" />);
    expect(screen.getByRole("button", { name: "End remote live session" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Autofeed" })).toBeDisabled();
    unmount();
    expect(api.stopStudioSession).not.toHaveBeenCalled();
  });

  it("Autofeed toggle switches to full live takeover when on air", async () => {
    render(<MicControl studio={live} token="jwt.tok" canOverride />);
    // voiceover -> live (Autofeed OFF = full takeover)
    fireEvent.click(screen.getByRole("switch", { name: "Autofeed" }));
    await waitFor(() => expect(api.setStudioMode).toHaveBeenCalledWith("live", "sess-1"));
  });

  it("shows the mic level meter from studio:state levels", () => {
    render(<MicControl studio={live} token="jwt.tok" onChanged={() => {}} />);
    const meter = screen.getByTestId("mic-level");
    expect(meter).toHaveStyle({ width: "40%" });
  });
});
