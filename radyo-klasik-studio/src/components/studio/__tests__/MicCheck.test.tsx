import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MicControl from "../MicControl";
import { captureMic, connectIngest, createRecorder } from "@/lib/mic";
import { startStudioSession } from "@/lib/api";

vi.mock("@/lib/mic", () => ({ captureMic: vi.fn(), createRecorder: vi.fn(), connectIngest: vi.fn() }));
vi.mock("@/lib/api", () => ({ startStudioSession: vi.fn(), stopStudioSession: vi.fn(), setStudioMode: vi.fn() }));

const token = "a." + btoa(JSON.stringify({ sub: "dj-a" })) + ".b";
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const makeInput = () => {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  return { track, stream: { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream };
};
const open = () => {
  const view = render(<MicControl token={token} studio={null} />);
  click("Private mic check");
  return view;
};

describe("Private mic check", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) { this.open = true; },
      close(this: HTMLDialogElement) { this.open = false; },
    });
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      enumerateDevices: async () => [{ kind: "audioinput", deviceId: "usb", label: "USB mic" }],
    } });
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:local"), revokeObjectURL: vi.fn() });
    vi.stubGlobal("AudioContext", class {
      createAnalyser() { return { fftSize: 2048, getFloatTimeDomainData: vi.fn() }; }
      createMediaStreamSource() { return { connect: vi.fn() }; }
      close() { return Promise.resolve(); }
    });
  });

  it("records a bounded local sample and releases the device and URL on close", async () => {
    const mic = makeInput();
    vi.mocked(captureMic).mockResolvedValue(mic.stream);
    const recorder = {
      start: vi.fn(), state: "recording", mimeType: "audio/webm",
      stop: vi.fn(() => {
        recorder.ondataavailable({ data: new Blob(["tone"]) });
        recorder.onstop();
      }),
      ondataavailable: (_: { data: Blob }) => {}, onstop: () => {},
    };
    vi.mocked(createRecorder).mockReturnValue(recorder as unknown as MediaRecorder);
    open();
    await screen.findByRole("meter");
    expect(button("Turn microphone on")).toBeDisabled();
    vi.useFakeTimers();
    try {
      click("Record a 5 s sample");
      expect(createRecorder).toHaveBeenCalledWith(mic.stream);
      act(() => vi.advanceTimersByTime(5000));
      expect(recorder.stop).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText("Private mic sample")).toHaveAttribute("src", "blob:local");
      click("Close");
      expect(mic.track.stop).toHaveBeenCalledOnce();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:local");
      expect(startStudioSession).not.toHaveBeenCalled();
      expect(connectIngest).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches devices and remembers a confirmed choice for the DJ's next live capture", async () => {
    const first = makeInput(), usb = makeInput();
    vi.mocked(captureMic).mockResolvedValueOnce(first.stream).mockResolvedValue(usb.stream);
    const view = open();
    await screen.findByRole("option", { name: "USB mic" });
    fireEvent.change(screen.getByLabelText("Microphone input"), { target: { value: "usb" } });
    await screen.findByRole("meter");
    expect(first.track.stop).toHaveBeenCalledOnce();
    click("Use this input");
    expect(usb.track.stop).toHaveBeenCalledOnce();
    expect(localStorage.getItem("rk_studio_input:dj-a")).toBe("usb");
    expect(startStudioSession).not.toHaveBeenCalled();
    view.unmount();
    vi.mocked(startStudioSession).mockRejectedValueOnce(new Error("Test stop"));
    render(<MicControl token={token} studio={null} />);
    click("Turn microphone on");
    await screen.findByText("Test stop");
    expect(captureMic).toHaveBeenCalledTimes(3);
    expect(captureMic).toHaveBeenLastCalledWith("usb");
  });

  it("handles permission denial, retry and an unplugged mic without a live session", async () => {
    const mic = makeInput();
    vi.mocked(captureMic).mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"))
      .mockResolvedValueOnce(mic.stream);
    open();
    expect(await screen.findByRole("alert")).toHaveTextContent("Allow microphone access");
    click("Retry");
    await screen.findByRole("meter");
    act(() => { mic.track.dispatchEvent(new Event("ended")); });
    expect(button("Use this input")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("disconnected");
    expect(startStudioSession).not.toHaveBeenCalled();
  });

  it("stops a permission result that arrives after the dialog closed", async () => {
    const mic = makeInput();
    let allow!: (s: MediaStream) => void;
    vi.mocked(captureMic).mockImplementationOnce(() => new Promise(resolve => { allow = resolve; }));
    open();
    await waitFor(() => expect(captureMic).toHaveBeenCalled());
    click("Close");
    await act(async () => allow(mic.stream));
    expect(mic.track.stop).toHaveBeenCalledOnce();
    expect(startStudioSession).not.toHaveBeenCalled();
  });
});
