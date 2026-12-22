const { planSlots, syncRecording } = require("../services/scheduler");

const TZ = "Europe/Istanbul";
const weekly = (overrides = {}) => ({
  id: "weekly", title: "Evening show", dayOfWeek: 1, startMinute: 0,
  durationMinutes: 60, recordBefore: 2, recordAfter: 3, autoRecord: true,
  async update(values) { Object.assign(this, values); }, ...overrides,
});

function setup(slots) {
  let job = {};
  const recorder = {
    status: () => ({ recording: !!job.recording, scheduled: job.scheduled }),
    start: jest.fn(values => { job = { recording: true, ...values }; }),
    stop: jest.fn(() => { job = {}; }),
    adjustScheduledEnd: jest.fn(),
  };
  const tick = async (date, activeId) => {
    const now = new Date(date);
    const { windows } = planSlots(slots, now, TZ);
    await syncRecording(windows, activeId, +now, recorder);
  };
  return { recorder, tick };
}

test("starts before midnight, never duplicates a tick and includes the tail", async () => {
  const { recorder, tick } = setup([weekly()]);
  await tick("2026-10-25T20:57:59Z");
  expect(recorder.start).not.toHaveBeenCalled();
  await tick("2026-10-25T20:58:00Z");
  await tick("2026-10-25T21:00:04Z", "weekly");
  expect(recorder.start).toHaveBeenCalledTimes(1);
  expect(recorder.status().scheduled).toEqual({
    slotId: "weekly", key: "2026-10-26/0", endsAt: "2026-10-25T22:03:00.000Z",
  });
  await tick("2026-10-25T22:02:59Z");
  expect(recorder.stop).not.toHaveBeenCalled();
  await tick("2026-10-25T22:03:00Z");
  expect(recorder.stop).toHaveBeenCalledTimes(1);
});

test("an early stop holds after reloading the slot, then resets next week", async () => {
  const slot = weekly();
  const { recorder, tick } = setup([slot]);
  await tick("2026-10-25T21:12:00Z", "weekly");
  recorder.stop();
  const reloaded = setup([{ ...slot }]);
  await reloaded.tick("2026-10-25T21:15:00Z", "weekly");
  expect(reloaded.recorder.start).not.toHaveBeenCalled();
  await reloaded.tick("2026-11-01T21:00:00Z", "weekly");
  expect(reloaded.recorder.start).toHaveBeenCalledTimes(1);
});

test("a one-off overnight slot waits for a manual recording and never starts for padding alone", async () => {
  const slot = weekly({ dayOfWeek: null, date: "2026-10-25", startMinute: 1420, title: null, show: { title: "Moonlight" } });
  const { recorder, tick } = setup([slot]);
  recorder.start({ title: "Manual" });
  await tick("2026-10-25T20:50:00Z", "weekly");
  expect(recorder.stop).not.toHaveBeenCalled();
  expect(recorder.start).toHaveBeenCalledTimes(1);
  recorder.stop();
  await tick("2026-10-25T21:30:00Z", "weekly");
  expect(recorder.start).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Moonlight" }));
  expect(recorder.status().scheduled.endsAt).toBe("2026-10-25T21:43:00.000Z");
  const later = setup([{ ...slot, lastRecordingKey: null }]);
  await later.tick("2026-10-25T21:41:00Z");
  await later.tick("2026-11-01T21:30:00Z", "weekly");
  expect(later.recorder.start).not.toHaveBeenCalled();
});

test("an edit changes the deadline and opting out ends only the scheduled job", async () => {
  const slot = weekly();
  const { recorder, tick } = setup([slot]);
  await tick("2026-10-25T21:00:00Z", "weekly");
  slot.recordAfter = 10;
  await tick("2026-10-25T21:01:00Z", "weekly");
  expect(recorder.adjustScheduledEnd).toHaveBeenCalledWith("2026-10-25T22:10:00.000Z");
  slot.autoRecord = false;
  await tick("2026-10-25T21:02:00Z", "weekly");
  expect(recorder.stop).toHaveBeenCalledTimes(1);
});

test("adjacent shows get separate recordings when their padding overlaps", async () => {
  const { recorder, tick } = setup([weekly(), weekly({ id: "later", startMinute: 60 })]);
  await tick("2026-10-25T21:00:00Z", "weekly");
  await tick("2026-10-25T21:58:00Z", "weekly");
  expect(recorder.status().scheduled.slotId).toBe("weekly");
  await tick("2026-10-25T22:00:00Z", "later");
  expect(recorder.status().scheduled.slotId).toBe("later");
  expect(recorder.start).toHaveBeenCalledTimes(2);
});

test("computes the nearest station slot, with one-off precedence and no second drift", () => {
  const slots = [weekly(), weekly({ id: "once", date: "2026-10-26" })];
  const next = planSlots(slots, new Date("2026-10-25T20:59:39Z"), TZ).next;
  expect(next.slotId).toBe("once");
  expect(next.startsAt).toBe("2026-10-25T21:00:00.000Z");
  expect(planSlots(slots, new Date("2026-10-25T21:00:01Z"), TZ).next.startsAt)
    .toBe("2026-11-01T21:00:00.000Z");
});
