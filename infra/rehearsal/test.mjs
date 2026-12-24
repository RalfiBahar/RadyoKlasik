// Run only on an idle, isolated rehearsal. Uses no physical microphone.
// Node 24 and ffmpeg on the Mac. Leave the recorded show for manual replay.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const base = "http://localhost:8787";
const env = parseEnv(readFileSync(new URL(".env", import.meta.url), "utf8"));
const request = async (path, options = {}) => {
  const res = await fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(12000), ...options });
  if (!res.ok) throw new Error(`${path.split("?")[0]} returned ${res.status}`);
  return res;
};
const auth = (token) => token ? { Authorization: "Bearer " + token } : {};
const json = async (path, token, body) => {
  const res = await request(path, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...auth(token) },
    body: body && JSON.stringify(body),
  });
  return res.json();
};
async function until(label, get, attempts = 24) {
  for (let i = 0; i < attempts; i++) {
    const value = await get();
    if (value) return value;
    await sleep(500);
  }
  throw new Error("Timed out waiting for " + label);
}
async function preview(path, token) {
  const res = await request(path, { headers: { ...auth(token), Range: "bytes=100-1123" } });
  assert.equal(res.status, 206);
  assert.equal((await res.arrayBuffer()).byteLength, 1024);
}

assert.equal(env.POSTGRES_DB, "rehearsal");
const home = await request("/");
assert.match(await home.text(), /PRIVATE REHEARSAL/);
assert.match(await (await request("/panel/login")).text(), /PRIVATE REHEARSAL/);
const health = await json("/api/v1/health");
assert.equal(health.status, "ok");
assert(Object.values(health.services).every((s) => s === "up"));
execFileSync("ffmpeg", ["-version"]);
const { access_token: listener } = await json("/listener-token", null, {});
const { access_token: staff } = await json("/auth/studio_login", null, {
  username: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD,
});
assert(staff && listener && listener !== staff);
const api = (path, data) => json("/api/v1/" + path, staff, data);
const studio = "studio/session", recorder = "recordings/recorder";
assert.equal((await api(studio)).state, "idle");
assert.equal((await api(recorder)).recording, false);
const q = await api("queue");
assert(q.autodj.enabled && q.items.length === 0, "Run on an idle rehearsal with an empty queue");
const library = await api("library/tracks?type=song");
const track = library.items.find((t) => t.id !== q.nowPlaying?.trackId);
assert(track, "Need two or more tracks");
await preview(track.audioUrl, staff);
const { item } = await api("queue", { trackId: track.id });
assert.equal(item.track.id, track.id);
await api("playout/skip", {});
await until("queued song in public now-playing", async () =>
  (await json("/playout/nowplaying")).title === track.title, 80);
for (const path of ["/stream", "/stream-hd", "/stream-low"]) {
  const audio = await request(path);
  const reader = audio.body.getReader();
  assert((await reader.read()).value.byteLength > 0);
  await reader.cancel();
}
assert.match(await (await request("/hls/live.m3u8")).text(), /^#EXTM3U/);
console.log("Verified queue, listener metadata, track preview, all three streams and HLS.");
const title = "Private rehearsal · " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";
let mic, ws, session, recording;
try {
  await api(recorder + "/start", { title, artist: "Radyo Klasik" });
  recording = true;
  await sleep(3200);
  session = await api(studio + "/start", { mode: "voiceover", show: title });
  const query = new URLSearchParams({ token: staff, session: session.sessionId });
  ws = new WebSocket("ws://localhost:8787/ws/ingest?" + query);
  await until("microphone connection", () => ws.readyState === WebSocket.OPEN, 10);
  // Same transport as the studio's MediaRecorder, with a known frequency.
  mic = spawn("ffmpeg", ["-v", "error", "-re", "-f", "lavfi", "-i",
    "sine=frequency=997:sample_rate=48000:duration=10", "-c:a", "libopus",
    "-cluster_time_limit", "100", "-f", "webm", "pipe:1"], { stdio: ["ignore", "pipe", "inherit"] });
  mic.stdout.on("data", chunk => { if (ws.readyState === WebSocket.OPEN) ws.send(chunk); });
  await until("voiceover on air", async () => (await api(studio)).onAir);
  await sleep(8000);
  console.log("Synthetic microphone reached the on-air voiceover input.");
} finally {
  mic?.kill();
  ws?.close();
  try {
    if (session) {
      await api(studio + "/stop", { sessionId: session.sessionId });
      await sleep(5500);
    }
  } finally {
    if (recording) await api(recorder + "/stop", {});
  }
}
assert.equal((await api(studio)).state, "idle");
await until("AutoDJ", async () => (await api("playout/status")).source === "autodj", 80);
const rec = await until("listener archive", async () =>
  (await json("/recording/recordings", listener)).recordings.find(r => r.title === title));
const url = "/" + rec.stream + "?token=" + encodeURIComponent(listener);
await preview(url);
const mp3 = Buffer.from(await (await request(url)).arrayBuffer());
const pcm = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "8000",
  "-f", "s16le", "pipe:1"], { input: mp3, maxBuffer: 2 ** 22 });
// Measure the injected 997 Hz sine against the station's C, E and G test
// notes, one second at a time. A silent file or music-only mix fails.
const levels = [];
for (let i = 0; i + 16000 <= pcm.length; i += 16000) {
  let x = 0, y = 0;
  for (let j = 0; j < 8000; j++) {
    const sample = pcm.readInt16LE(i + j * 2) / 32768;
    const phase = (2 * Math.PI * 997 * j) / 8000;
    x += sample * Math.cos(phase);
    y += sample * Math.sin(phase);
  }
  levels.push(Math.hypot(x, y) / 4000);
}
const present = levels.filter(a => a > 0.005).length;
assert(present >= 3 && levels.length - present >= 2, "Microphone signal missing or continuous");
console.log(`Verified AutoDJ return and seekable ${rec.duration}s archive, including ${present}s of mic tone.`);
console.log(base + "/recordings/" + rec.id);
