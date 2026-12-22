const { EventEmitter } = require("events");

jest.mock("child_process", () => ({ spawn: jest.fn() }));
jest.mock("../ws/studioSocket", () => ({ broadcast: jest.fn() }));
jest.mock("../logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { spawn } = require("child_process");
const recorder = require("../services/recorder");

const later = seconds => new Date(Date.now() + seconds * 1000).toISOString();
function start(seconds, onInterrupted) {
  const proc = Object.assign(new EventEmitter(), { connected: true, send: jest.fn() });
  spawn.mockReturnValueOnce(proc);
  const scheduled = seconds && { slotId: "test", key: "2026-10-26/0", endsAt: later(seconds) };
  recorder.start({ title: "Evening radio", scheduled, onInterrupted });
  return proc;
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => {
  if (recorder.isRecording()) recorder.stop();
  jest.useRealTimers();
});

test("the scheduled timer stops the worker even if no scheduler tick arrives", () => {
  const first = start(30);
  jest.advanceTimersByTime(30000);
  expect(first.send).toHaveBeenCalledWith("stop", expect.any(Function));
  expect(recorder.status()).toMatchObject({ recording: false, scheduled: null });
});

test("an unexpected worker exit rearms the slot but an intentional stop never does", () => {
  const retry = jest.fn();
  const cancelled = start(60, retry);
  recorder.stop();
  cancelled.emit("close");
  expect(retry).not.toHaveBeenCalled();
  const interrupted = start(60, retry);
  interrupted.emit("close");
  expect(retry).toHaveBeenCalledTimes(1);
  expect(recorder.isRecording()).toBe(false);
});

test("a previous worker finishing cannot clear the new deadline or an edited stop time", () => {
  const previous = start(30);
  recorder.stop();
  const next = start(10);
  recorder.adjustScheduledEnd(later(20));
  previous.emit("close");
  jest.advanceTimersByTime(19000);
  expect(next.send).not.toHaveBeenCalled();
  expect(recorder.isRecording()).toBe(true);
  jest.advanceTimersByTime(1000);
  expect(next.send).toHaveBeenCalledTimes(1);
});

test("manual and extended automatic recordings retain the recorder safety limit", () => {
  const limit = recorder.status().maxHours * 3600;
  for (const seconds of [undefined, 60]) {
    const proc = start(seconds);
    recorder.adjustScheduledEnd(later(limit + 600));
    jest.advanceTimersByTime(limit * 1000 - 1);
    expect(proc.send).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(proc.send).toHaveBeenCalledTimes(1);
  }
});
