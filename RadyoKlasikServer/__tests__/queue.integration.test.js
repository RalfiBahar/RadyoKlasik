const os = require("os");
const path = require("path");
const http = require("http");

// Wire env BEFORE requiring app/models (config/database binds DATABASE_URL at
// require time, and internal endpoints need the shared secret).
process.env.NODE_ENV = "test";
process.env.SECRET_KEY = process.env.SECRET_KEY || "test-secret";
process.env.INTERNAL_API_SECRET =
  process.env.INTERNAL_API_SECRET || "test-internal";
process.env.ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin";
const { TEST_DATABASE_URL } = require("./setup/testDb");
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.MEDIA_DIR =
  process.env.MEDIA_DIR ||
  path.join(os.tmpdir(), `rk-media-queue-${Date.now()}`);

// Mock the Liquidsoap telnet client so the queue contract can be exercised
// without the live stack. Records every command + push for assertions.
jest.mock("../services/liquidsoapClient", () => {
  let rid = 1000;
  return {
    command: jest.fn(async (cmd) => (cmd.endsWith(".queue") ? "" : "Done.")),
    pushRequest: jest.fn(async () => String(++rid)),
    setVar: jest.fn(async () => "Done."),
    skip: jest.fn(async () => "Done."),
    reachable: jest.fn(async () => true),
  };
});

const request = require("supertest");
const jwt = require("jsonwebtoken");
const axios = require("axios");
const WebSocket = require("ws");
const app = require("../app");
const studioSocket = require("../ws/studioSocket");
const liquidsoap = require("../services/liquidsoapClient");
const autopilot = require("../services/autopilot");
const nowPlaying = require("../services/nowPlaying");
const { runMigrations } = require("../config/migrate");
const { sequelize, Track, QueueItem, PlayHistory } = require("../models");

const INTERNAL = process.env.INTERNAL_API_SECRET;
const AUTH = `Bearer ${jwt.sign({ role: "admin" }, process.env.SECRET_KEY)}`;

let trackA;
let trackB;
let trackC;
let server;
let wsPort;

function makeTrack(title) {
  const suffix = Math.random().toString(36).slice(2, 10);
  return Track.create({
    title,
    artist: "Queue Tester",
    album: "Queue",
    type: "song",
    duration: 5,
    filePath: `tracks/${suffix}.mp3`,
    fileHash: `qhash-${suffix}`,
    replaygain: 0,
  });
}

beforeAll(async () => {
  await runMigrations();
  trackA = await makeTrack("Queue A");
  trackB = await makeTrack("Queue B");
  trackC = await makeTrack("Queue C");

  // Real HTTP server so the studio WebSocket can attach (REST still goes
  // through supertest's own ephemeral server).
  server = http.createServer(app);
  studioSocket.init(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  wsPort = server.address().port;
}, 120000);

afterAll(async () => {
  // Clean up our rows so the shared test DB isn't polluted for other suites.
  await QueueItem.destroy({ where: {} });
  await PlayHistory.destroy({
    where: { trackId: [trackA.id, trackB.id, trackC.id] },
  });
  await Track.destroy({ where: { id: [trackA.id, trackB.id, trackC.id] } });
  await autopilot.set(true);
  await new Promise((resolve) => server.close(resolve));
  await sequelize.close();
});

beforeEach(async () => {
  await QueueItem.destroy({ where: {} });
  liquidsoap.command.mockClear();
  liquidsoap.pushRequest.mockClear();
  liquidsoap.setVar.mockClear();
  await autopilot.set(true);
});

describe("live jingle soundboard", () => {
  const endpoint = "/api/v1/playout/soundboard";
  const send = (payload, auth = AUTH) => request(app).post(endpoint).set("Authorization", auth).send(payload);

  test("plays only a library jingle at the requested level, without touching the queue", async () => {
    const pad = await makeTrack("Studio ID");
    try {
      await pad.update({ type: "jingle" });
      const state = { active: true, trackId: pad.id, key: 42, playing: true, remaining: 3 };
      const payload = { action: "play", trackId: pad.id, volume: 0.75 };
      liquidsoap.command.mockResolvedValueOnce(JSON.stringify(state));
      const played = await send(payload).expect(200);
      expect(played.body).toMatchObject({ ...state, title: pad.title });
      expect(liquidsoap.command).toHaveBeenLastCalledWith(
        `soundboard.play ${pad.id} 0.7500 ${path.resolve(process.env.MEDIA_DIR, pad.filePath)}`
      );
      liquidsoap.command.mockResolvedValueOnce("busy");
      await send(payload).expect(409);
      liquidsoap.command.mockResolvedValueOnce("stale");
      await send({ action: "stop", key: 41 }).expect(409);
      liquidsoap.command.mockResolvedValueOnce('{"active":false}');
      expect((await send({ action: "stop", key: 42 }).expect(200)).body).toBeNull();
      expect(liquidsoap.command).toHaveBeenLastCalledWith("soundboard.stop 42");
      expect(liquidsoap.pushRequest).not.toHaveBeenCalled();
      expect(await QueueItem.count()).toBe(0);
    } finally {
      await pad.destroy();
    }
  });

  test("refuses songs, arbitrary filenames, invalid levels, and listener tokens before sending a command", async () => {
    liquidsoap.command.mockClear();
    const play = { action: "play", trackId: trackA.id };
    await send(play).expect(404);
    await send({ ...play, trackId: "tracks/made-up.mp3" }).expect(400);
    await send({ ...play, volume: 1.5 }).expect(400);
    await send({ action: "stop" }).expect(400);
    const listener = "Bearer " + jwt.sign({}, process.env.SECRET_KEY);
    expect([401, 403]).toContain((await send(play, listener)).status);
    expect(liquidsoap.command).not.toHaveBeenCalled();
  });

  test("reports unavailable mixer status and prevents other DJs from taking over a live session", async () => {
    liquidsoap.command.mockRejectedValueOnce(new Error("offline"));
    await request(app).get(endpoint).set("Authorization", AUTH).expect(502);
    const live = require("../services/liveSession");
    const active = jest.spyOn(live, "isActive").mockReturnValue(true);
    const control = jest.spyOn(live, "canControl").mockReturnValue(false);
    try {
      await send({ action: "stop", key: 23 }).expect(403);
      await send({ action: "play", trackId: trackA.id }).expect(403);
    } finally {
      active.mockRestore();
      control.mockRestore();
    }
  });
});

describe("auth", () => {
  test("GET /api/v1/queue requires a JWT", async () => {
    const res = await request(app).get("/api/v1/queue");
    expect(res.status).toBe(401);
  });
});

describe("GET /api/v1/queue", () => {
  test("includes AutoDJ preview items when autopilot is on", async () => {
    const res = await request(app)
      .get("/api/v1/queue")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.autodj.enabled).toBe(true);
    expect(res.body.autodj.items.length).toBeGreaterThan(0);
    expect(res.body.autodj.items[0]).toMatchObject({
      source: "autodj",
      track: expect.objectContaining({ title: expect.any(String) }),
    });
  });

  test("omits AutoDJ preview items when autopilot is off", async () => {
    await autopilot.set(false);
    const res = await request(app)
      .get("/api/v1/queue")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.autodj).toEqual({ enabled: false, items: [] });
  });
});

describe("POST /api/v1/queue (add + order)", () => {
  test("adds 3 tracks that queue in order ahead of rotation", async () => {
    for (const t of [trackA, trackB, trackC]) {
      const res = await request(app)
        .post("/api/v1/queue")
        .set("Authorization", AUTH)
        .send({ trackId: t.id, requestedBy: "dj" });
      expect(res.status).toBe(201);
    }

    // Each add pushed a request URI to Liquidsoap (in order).
    expect(liquidsoap.pushRequest).toHaveBeenCalledTimes(3);

    const list = await request(app)
      .get("/api/v1/queue")
      .set("Authorization", AUTH);
    expect(list.status).toBe(200);
    expect(list.body.items.map((i) => i.track.title)).toEqual([
      "Queue A",
      "Queue B",
      "Queue C",
    ]);
    expect(list.body.items.map((i) => i.position)).toEqual([0, 1, 2]);
  });

  test("rejects a missing trackId / unknown track", async () => {
    const bad = await request(app)
      .post("/api/v1/queue")
      .set("Authorization", AUTH)
      .send({});
    expect(bad.status).toBe(400);

    const missing = await request(app)
      .post("/api/v1/queue")
      .set("Authorization", AUTH)
      .send({ trackId: "00000000-0000-0000-0000-000000000000" });
    expect(missing.status).toBe(404);
  });
});

describe("PATCH /api/v1/queue/reorder", () => {
  test("reorders pending items and rebuilds the Liquidsoap queue", async () => {
    const ids = [];
    for (const t of [trackA, trackB, trackC]) {
      const res = await request(app)
        .post("/api/v1/queue")
        .set("Authorization", AUTH)
        .send({ trackId: t.id });
      ids.push(res.body.item.id);
    }

    liquidsoap.command.mockClear();
    const reversed = [ids[2], ids[1], ids[0]];
    const res = await request(app)
      .patch("/api/v1/queue/reorder")
      .set("Authorization", AUTH)
      .send({ orderedIds: reversed });
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.id)).toEqual(reversed);

    // Reorder rebuilds the queue: clear + re-push in the new order.
    expect(liquidsoap.command).toHaveBeenCalledWith("requests.clear");
  });
});

describe("DELETE /api/v1/queue/:id", () => {
  test("removes a queued item", async () => {
    const add = await request(app)
      .post("/api/v1/queue")
      .set("Authorization", AUTH)
      .send({ trackId: trackA.id });
    const id = add.body.item.id;

    const del = await request(app)
      .delete(`/api/v1/queue/${id}`)
      .set("Authorization", AUTH);
    expect(del.status).toBe(200);
    expect(del.body.items.find((i) => i.id === id)).toBeUndefined();

    const missing = await request(app)
      .delete(`/api/v1/queue/${id}`)
      .set("Authorization", AUTH);
    expect(missing.status).toBe(404);
  });
});

describe("metadata hook flips queued items as they air", () => {
  test("queue_item_id moves a pending item to playing and writes request PlayHistory", async () => {
    const add = await request(app)
      .post("/api/v1/queue")
      .set("Authorization", AUTH)
      .send({ trackId: trackB.id });
    const id = add.body.item.id;

    const before = await PlayHistory.count({ where: { source: "request" } });
    const meta = await request(app)
      .post("/api/v1/playout/metadata")
      .set("X-Internal-Secret", INTERNAL)
      .send({
        title: "Queue B",
        artist: "Queue Tester",
        track_id: trackB.id,
        queue_item_id: id,
        source: "request",
      });
    expect(meta.status).toBe(200);

    // It is no longer in the pending list (it is now on air).
    const list = await request(app)
      .get("/api/v1/queue")
      .set("Authorization", AUTH);
    expect(list.body.items.find((i) => i.id === id)).toBeUndefined();
    expect(list.body.nowPlaying.source).toBe("request");

    const item = await QueueItem.findByPk(id);
    expect(item.status).toBe("playing");

    const after = await PlayHistory.count({ where: { source: "request" } });
    expect(after).toBe(before + 1);
  });
});

describe("now-playing recovery", () => {
  test("queue state recovers the deck from Icecast after an API restart", async () => {
    nowPlaying.clear();
    const spy = jest.spyOn(axios, "get").mockResolvedValueOnce({
      data: {
        icestats: {
          source: {
            title: "Queue Tester - Queue B",
            stream_start_iso8601: "2026-06-08T02:09:46+0000",
          },
        },
      },
    });

    const list = await request(app)
      .get("/api/v1/queue")
      .set("Authorization", AUTH);

    expect(list.status).toBe(200);
    expect(list.body.nowPlaying).toMatchObject({
      title: "Queue B",
      artist: "Queue Tester",
      source: "autodj",
      trackId: trackB.id,
    });
    spy.mockRestore();
  });
});

describe("music transport", () => {
  const url = "/api/v1/playout/deck";
  const post = (body, auth = AUTH) => request(app).post(url).set("Authorization", auth).send(body);
  const asRole = (role) => `Bearer ${jwt.sign({ role }, process.env.SECRET_KEY)}`;
  const state = () => ({
    key: 42, trackId: trackA.id, source: "autodj", duration: 50,
    position: 11.2, paused: true, transitioning: false, active: true,
  });

  test("returns the song under the live mic without changing public metadata", async () => {
    nowPlaying.setShadow({ trackId: trackA.id, title: "Bed" });
    nowPlaying.set({ source: "live", title: "Live DJ" });
    liquidsoap.command.mockResolvedValueOnce(JSON.stringify(state()));
    const res = await request(app).get(url).set("Authorization", AUTH);
    expect(res.body).toMatchObject({ ...state(), title: "Bed" });
    expect(liquidsoap.command).toHaveBeenLastCalledWith("deck.status operator");
    expect(nowPlaying.get().title).toBe("Live DJ");
    nowPlaying.clear();
  });

  test("requires staff to read and admin or DJ to change the music", async () => {
    expect((await request(app).get(url)).status).toBe(401);
    liquidsoap.command.mockResolvedValueOnce(JSON.stringify({ active: false }));
    const idle = await request(app).get(url).set("Authorization", asRole("guest"));
    expect(idle.body).toBeNull();
    expect(liquidsoap.command).toHaveBeenLastCalledWith("deck.status");
    expect((await post({ key: 42, action: "pause" }, asRole("guest"))).status).toBe(403);
    liquidsoap.command.mockResolvedValueOnce(JSON.stringify(state()));
    const res = await post({ key: 42, action: "pause" }, asRole("dj"));
    expect(res.body.paused).toBe(true);
    expect(liquidsoap.command).toHaveBeenLastCalledWith("deck.control 42 pause");
  });

  test("forwards an absolute seek, rejects stale plays and reports mixer outages", async () => {
    liquidsoap.command.mockResolvedValueOnce(JSON.stringify(state()));
    expect((await post({ key: 42, action: "seek", position: 11.2 })).status).toBe(200);
    expect(liquidsoap.command).toHaveBeenLastCalledWith("deck.control 42 seek 11.200");
    for (const reason of ["stale", "transition"]) {
      liquidsoap.command.mockResolvedValueOnce(reason);
      expect((await post({ key: 42, action: "resume" })).status).toBe(409);
    }
    liquidsoap.command.mockRejectedValueOnce(new Error("offline"));
    expect((await post({ key: 42, action: "pause" })).status).toBe(502);
  });

  test.each([
    { key: 0, action: "pause" }, { key: "42\nquit", action: "pause" },
    { key: 42, action: "pause\nquit" }, { key: 42, action: "seek", position: -1 },
    { key: 42, action: "seek", position: "2" }, { key: 42, action: "seek" },
  ])("rejects invalid commands before contacting the mixer %j", async (body) => {
    const count = liquidsoap.command.mock.calls.length;
    expect((await post(body)).status).toBe(400);
    expect(liquidsoap.command.mock.calls.length).toBe(count);
  });
});

describe("POST /api/v1/playout/skip", () => {
  test("skips the current track via the music deck", async () => {
    const res = await request(app)
      .post("/api/v1/playout/skip")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(liquidsoap.command).toHaveBeenCalledWith("deck.skip");
  });

  test("requires a JWT", async () => {
    const res = await request(app).post("/api/v1/playout/skip");
    expect(res.status).toBe(401);
  });
});

describe("POST /api/v1/playout/autopilot", () => {
  test("toggling autopilot off stops AutoDJ rotation (next 404s), on resumes", async () => {
    const off = await request(app)
      .post("/api/v1/playout/autopilot")
      .set("Authorization", AUTH)
      .send({ enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.autopilot).toBe(false);

    // With autopilot off + (no rotation) Liquidsoap's /next yields nothing, so
    // the failover policy (queue, else emergency) keeps air alive.
    const nextOff = await request(app)
      .get("/api/v1/playout/next")
      .set("X-Internal-Secret", INTERNAL);
    expect(nextOff.status).toBe(404);

    const on = await request(app)
      .post("/api/v1/playout/autopilot")
      .set("Authorization", AUTH)
      .send({ enabled: true });
    expect(on.body.autopilot).toBe(true);

    const nextOn = await request(app)
      .get("/api/v1/playout/next")
      .set("X-Internal-Secret", INTERNAL);
    expect(nextOn.status).toBe(200);
    expect(nextOn.text).toMatch(/^annotate:/);
  });

  test("rejects a non-boolean enabled", async () => {
    const res = await request(app)
      .post("/api/v1/playout/autopilot")
      .set("Authorization", AUTH)
      .send({ enabled: "yes" });
    expect(res.status).toBe(400);
  });
});

describe("/ws/studio broadcasts queue:update", () => {
  test("a connected client receives queue:update on a queue change", async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${wsPort}/ws/studio?token=${AUTH.slice(7)}`
    );
    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    const got = new Promise((resolve) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.event === "queue:update") resolve(msg);
      });
    });

    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error("no queue:update within 5s")), 5000);
    });

    await request(app)
      .post("/api/v1/queue")
      .set("Authorization", AUTH)
      .send({ trackId: trackC.id });

    const msg = await Promise.race([got, timeout]);
    clearTimeout(timer);
    expect(msg.event).toBe("queue:update");
    expect(Array.isArray(msg.data.items)).toBe(true);
    expect(msg.data.items.some((i) => i.track.id === trackC.id)).toBe(true);

    await new Promise((resolve) => {
      ws.on("close", resolve);
      ws.close();
    });
  });
});
