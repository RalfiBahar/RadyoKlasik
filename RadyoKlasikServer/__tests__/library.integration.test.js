const os = require("os");
const path = require("path");
const fs = require("fs");

// Wire env BEFORE requiring app/models (config/database binds DATABASE_URL at
// require time).
process.env.NODE_ENV = "test";
process.env.SECRET_KEY = process.env.SECRET_KEY || "test-secret";
// Legacy models/user.js hashes ADMIN_PASSWORD at import time (via authRoutes),
// so provide defaults before requiring the app.
process.env.ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "test-admin";
const { TEST_DATABASE_URL } = require("./setup/testDb");
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.MEDIA_DIR =
  process.env.MEDIA_DIR || path.join(os.tmpdir(), `rk-media-test-${Date.now()}`);

const request = require("supertest");
const jwt = require("jsonwebtoken");
const { makeMp3Buffer } = require("./helpers/fixtures");
const app = require("../app");
const { runMigrations } = require("../config/migrate");
const { sequelize } = require("../models");
const { TRACKS_DIR } = require("../config/storage");

const AUTH = `Bearer ${jwt.sign({ role: "admin" }, process.env.SECRET_KEY)}`;

let songBuf;
let jingleBuf;
let songId;
let jingleId;
let playlistId;

beforeAll(async () => {
  await runMigrations();
  songBuf = await makeMp3Buffer({ freq: 440, duration: 2 });
  jingleBuf = await makeMp3Buffer({ freq: 660, duration: 1 });
}, 120000);

afterAll(async () => {
  await sequelize.close();
});

describe("library upload + ingest", () => {
  test("rejects upload without a token", async () => {
    const res = await request(app)
      .post("/api/v1/library/tracks")
      .attach("file", songBuf, { filename: "x.mp3", contentType: "audio/mpeg" });
    expect(res.status).toBe(401);
  });

  test("uploads a song and ingests metadata + waveform", async () => {
    const res = await request(app)
      .post("/api/v1/library/tracks")
      .set("Authorization", AUTH)
      .field("title", "Test Song")
      .field("artist", "Sine Wave")
      .field("album", "Frequencies")
      .field("type", "song")
      .field("tags", "test,electronic")
      .attach("file", songBuf, {
        filename: "song.mp3",
        contentType: "audio/mpeg",
      });

    expect(res.status).toBe(201);
    expect(res.body.id).toBeDefined();
    expect(res.body.title).toBe("Test Song");
    expect(res.body.type).toBe("song");
    expect(res.body.duration).toBeGreaterThan(1.5);
    expect(res.body.bitrate).toBeGreaterThan(0);
    expect(typeof res.body.loudnessLufs).toBe("number");
    expect(res.body.waveformUrl).toBe(
      `/api/v1/library/tracks/${res.body.id}/waveform`
    );
    expect(res.body.tags.sort()).toEqual(["electronic", "test"]);
    songId = res.body.id;
  });

  test("stored the audio file on disk", () => {
    const files = fs.readdirSync(TRACKS_DIR);
    expect(files.some((f) => f.endsWith(".mp3"))).toBe(true);
  });

  test("rejects an identical upload as a duplicate (hash dedupe)", async () => {
    const res = await request(app)
      .post("/api/v1/library/tracks")
      .set("Authorization", AUTH)
      .attach("file", songBuf, {
        filename: "dup.mp3",
        contentType: "audio/mpeg",
      });
    expect(res.status).toBe(409);
    expect(res.body.match).toBe("file");
    expect(res.body.track.id).toBe(songId);
  });

  test("serves the generated waveform JSON", async () => {
    const res = await request(app)
      .get(`/api/v1/library/tracks/${songId}/waveform`)
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.peaks)).toBe(true);
    expect(res.body.peaks.length).toBeGreaterThan(0);
  });

  test("uploads a jingle of a different type", async () => {
    const res = await request(app)
      .post("/api/v1/library/tracks")
      .set("Authorization", AUTH)
      .field("title", "Station Jingle")
      .field("type", "jingle")
      .attach("file", jingleBuf, {
        filename: "jingle.mp3",
        contentType: "audio/mpeg",
      });
    expect(res.status).toBe(201);
    expect(res.body.type).toBe("jingle");
    jingleId = res.body.id;
  });
});

describe("library listing + filtering", () => {
  test("lists with counts, total size and pagination metadata", async () => {
    const res = await request(app)
      .get("/api/v1/library/tracks?page=1&pageSize=15")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.page).toBe(1);
    expect(res.body.pageSize).toBe(15);
    expect(res.body.total).toBe(2);
    expect(res.body.counts).toMatchObject({ all: 2, song: 1, jingle: 1 });
    expect(res.body.totalSizeMb).toBeGreaterThan(0);
    expect(res.body.items.length).toBe(2);
  });

  test("filters by type", async () => {
    const res = await request(app)
      .get("/api/v1/library/tracks?type=jingle")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].id).toBe(jingleId);
  });

  test("filters by tag", async () => {
    const res = await request(app)
      .get("/api/v1/library/tracks?tag=electronic")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.id)).toContain(songId);
  });

  test("searches by query", async () => {
    const res = await request(app)
      .get("/api/v1/library/tracks?q=Station")
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.id)).toContain(jingleId);
  });
});

describe("track update", () => {
  test("patches title and tags", async () => {
    const res = await request(app)
      .patch(`/api/v1/library/tracks/${songId}`)
      .set("Authorization", AUTH)
      .send({ title: "Renamed Song", tags: ["chill"] });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe("Renamed Song");
    expect(res.body.tags).toEqual(["chill"]);
  });

  test("classical metadata is saved and written into the file's own tags", async () => {
    const res = await request(app)
      .patch(`/api/v1/library/tracks/${songId}`)
      .set("Authorization", AUTH)
      .send({ title: "Clair de lune", artist: "Seong-Jin Cho", composer: "Claude Debussy", year: 1905, genre: "Classical" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ composer: "Claude Debussy", year: 1905, genre: "Classical", fileTags: { written: true } });
    const file = path.join(TRACKS_DIR, fs.readdirSync(TRACKS_DIR).find((f) => res.body.audioUrl && f.endsWith(".mp3") && fs.statSync(path.join(TRACKS_DIR, f)).size > 0 && require("node-id3").read(path.join(TRACKS_DIR, f)).title === "Clair de lune"));
    const tags = require("node-id3").read(file);
    expect(tags).toMatchObject({ title: "Clair de lune", artist: "Seong-Jin Cho", composer: "Claude Debussy", genre: "Classical" });
  });

  test("recognizes the edited MP3 as the original audio and leaves no extra file", async () => {
    const before = fs.readdirSync(TRACKS_DIR);
    const { Track } = require("../models");
    const track = await Track.findByPk(songId);
    const edited = fs.readFileSync(path.join(TRACKS_DIR, path.basename(track.filePath)));
    expect(edited.equals(songBuf)).toBe(false);
    const res = await request(app).post("/api/v1/library/tracks")
      .set("Authorization", AUTH).attach("file", edited, "new-name.mp3");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ match: "audio", track: { id: songId, title: "Clair de lune" } });
    expect(fs.readdirSync(TRACKS_DIR)).toEqual(before);
  });

  test("two concurrent uploads keep just one playable copy", async () => {
    const audio = await makeMp3Buffer({ freq: 835, duration: 2 });
    const upload = () => request(app).post("/api/v1/library/tracks")
      .set("Authorization", AUTH).attach("file", audio, "concurrent.mp3");
    const [created, duplicate] = (await Promise.all([upload(), upload()]))
      .sort((a, b) => a.status - b.status);
    expect([created.status, duplicate.status]).toEqual([201, 409]);
    expect(duplicate.body.track.id).toBe(created.body.id);
    const stream = await request(app).get(created.body.audioUrl).set("Authorization", AUTH);
    expect(stream.status).toBe(200);
    expect(Number(stream.headers["content-length"])).toBe(audio.length);
    await request(app).delete(`/api/v1/library/tracks/${created.body.id}`).set("Authorization", AUTH);
  });

  test("rejects an empty title and a non-numeric year", async () => {
    const t = await request(app).patch(`/api/v1/library/tracks/${songId}`).set("Authorization", AUTH).send({ title: " " });
    expect(t.status).toBe(400);
    const y = await request(app).patch(`/api/v1/library/tracks/${songId}`).set("Authorization", AUTH).send({ year: "soon" });
    expect(y.status).toBe(400);
  });

  test("replacing the artwork embeds it in the file", async () => {
    // 1x1 PNG
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const res = await request(app)
      .post(`/api/v1/library/tracks/${songId}/artwork`)
      .set("Authorization", AUTH)
      .attach("artwork", png, { filename: "cover.png", contentType: "image/png" });
    expect(res.status).toBe(200);
    expect(res.body.artworkUrl).toMatch(/^\/media\/artwork\//);
    expect(res.body.fileTags.written).toBe(true);
    const { Track } = require("../models");
    const song = await Track.findByPk(songId);
    const embedded = path.join(TRACKS_DIR, path.basename(song.filePath));
    const duplicate = await request(app).post("/api/v1/library/tracks")
      .set("Authorization", AUTH).attach("file", embedded);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ match: "audio", track: { id: songId } });
  });

  test("serves the track audio and bulk-updates metadata", async () => {
    const audio = await request(app).get(`/api/v1/library/tracks/${songId}/audio`).set("Authorization", AUTH);
    expect(audio.status).toBe(200);
    const bulk = await request(app)
      .post("/api/v1/library/bulk")
      .set("Authorization", AUTH)
      .send({ action: "update", trackIds: [songId], fields: { album: "Suite bergamasque", genre: "Impressionism" } });
    expect(bulk.body).toMatchObject({ affected: 1, fileErrors: 0 });
    const t = await request(app).get(`/api/v1/library/tracks/${songId}`).set("Authorization", AUTH);
    expect(t.body).toMatchObject({ album: "Suite bergamasque", genre: "Impressionism", composer: "Claude Debussy" });
  });
});

describe("playlists", () => {
  test("creates a playlist", async () => {
    const res = await request(app)
      .post("/api/v1/playlists")
      .set("Authorization", AUTH)
      .send({ name: "Morning Rotation", description: "AM mix" });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe("Morning Rotation");
    playlistId = res.body.id;
  });

  test("adds two items in order", async () => {
    const r1 = await request(app)
      .post(`/api/v1/playlists/${playlistId}/items`)
      .set("Authorization", AUTH)
      .send({ trackId: songId });
    expect(r1.status).toBe(201);
    const r2 = await request(app)
      .post(`/api/v1/playlists/${playlistId}/items`)
      .set("Authorization", AUTH)
      .send({ trackId: jingleId });
    expect(r2.status).toBe(201);
    expect(r2.body.playlist.items.map((i) => i.track.id)).toEqual([
      songId,
      jingleId,
    ]);
  });

  test("reorders items", async () => {
    const get = await request(app)
      .get(`/api/v1/playlists/${playlistId}`)
      .set("Authorization", AUTH);
    const ids = get.body.items.map((i) => i.id);
    const reversed = [...ids].reverse();

    const res = await request(app)
      .patch(`/api/v1/playlists/${playlistId}/reorder`)
      .set("Authorization", AUTH)
      .send({ orderedIds: reversed });
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => i.track.id)).toEqual([songId, jingleId].reverse());
    expect(res.body.items.map((i) => i.position)).toEqual([0, 1]);
  });

  test("removes an item and keeps positions dense", async () => {
    const get = await request(app)
      .get(`/api/v1/playlists/${playlistId}`)
      .set("Authorization", AUTH);
    const firstItemId = get.body.items[0].id;

    const res = await request(app)
      .delete(`/api/v1/playlists/${playlistId}/items/${firstItemId}`)
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBe(1);
    expect(res.body.items[0].position).toBe(0);
  });

  test("deletes the playlist", async () => {
    const res = await request(app)
      .delete(`/api/v1/playlists/${playlistId}`)
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
  });
});

describe("track delete", () => {
  test("deletes a track and removes its file", async () => {
    const filesBefore = fs
      .readdirSync(TRACKS_DIR)
      .filter((f) => f.endsWith(".mp3")).length;

    const res = await request(app)
      .delete(`/api/v1/library/tracks/${jingleId}`)
      .set("Authorization", AUTH);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);

    const after = await request(app)
      .get(`/api/v1/library/tracks/${jingleId}`)
      .set("Authorization", AUTH);
    expect(after.status).toBe(404);

    const filesAfter = fs
      .readdirSync(TRACKS_DIR)
      .filter((f) => f.endsWith(".mp3")).length;
    expect(filesAfter).toBe(filesBefore - 1);
  });
});
