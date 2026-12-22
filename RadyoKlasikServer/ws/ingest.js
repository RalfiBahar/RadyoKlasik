const { WebSocketServer } = require("ws");
const { spawn } = require("child_process");
const { verifyStaffToken } = require("../services/staffAuth");
const liveSession = require("../services/liveSession");
const logger = require("../logger");

// Phase 4 — browser mic ingest transport (NEW in this phase).
//
//   studio browser --getUserMedia--> Opus/WebM frames --WS--> THIS --stdin-->
//   ffmpeg --(Icecast SOURCE)--> Liquidsoap input.harbor "/live" --> mixed into
//   the Icecast /stream.
//
// Binary WS messages are raw encoded audio chunks (MediaRecorder webm/opus or
// ogg/opus) piped to ffmpeg's stdin. Text (JSON) messages are control frames
// ({ mode, duckLevel, micGain }) applied to the live session. The WS is
// authenticated by the studio's staff JWT (?token=) plus the session reservation id
// (?session=) returned from POST /api/v1/studio/session/start.
//
// Mounted with `noServer` + a path-scoped upgrade listener so it coexists with
// the /ws/studio channel on the same HTTP server. Inert under jest (no init).

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";

function harborUrl(timing = false) {
  const host = process.env.LIQUIDSOAP_HOST || "liquidsoap";
  const port = timing ? 18006 : process.env.LIVE_HARBOR_PORT || 8005;
  const user = process.env.LIVE_HARBOR_USER || "source";
  const password = process.env.LIVE_HARBOR_PASSWORD || "hackme-live";
  const mount = timing ? "timing" : process.env.LIVE_HARBOR_MOUNT || "live";
  return `icecast://${user}:${password}@${host}:${port}/${mount}`;
}

let wss = null;

function init(server, { path = "/ws/ingest" } = {}) {
  if (wss) return wss;
  wss = new WebSocketServer({ noServer: true });
  wss.on("connection", handleConnection);

  server.on("upgrade", async (req, socket, head) => {
    let parsed;
    try {
      parsed = new URL(req.url, "http://localhost");
    } catch (_) {
      return;
    }
    // Not our path — leave the socket for other upgrade listeners (studio).
    if (parsed.pathname !== path) return;

    const token = parsed.searchParams.get("token");
    const sessionId = parsed.searchParams.get("session");
    if (!(await authorize(token, sessionId))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.sessionId = sessionId;
      wss.emit("connection", ws, req);
    });
  });

  logger.info(`ingest WebSocket listening on ${path}`);
  return wss;
}

async function authorize(token, sessionId) {
  if (!token || !sessionId) return false;
  try {
    const user = await verifyStaffToken(token);
    return liveSession.isValidSession(sessionId) && liveSession.canControl(user);
  } catch (_) {
    return false;
  }
}

function spawnEncoder({ timing = false } = {}) {
  // Decode whatever container/codec the browser sends (auto-probed) and
  // re-encode to MP3, publishing as an Icecast SOURCE to the harbor mount.
  const args = [
    "-hide_banner",
    "-loglevel", "warning",
    // Low-latency input: don't accumulate an input buffer and decode with
    // minimal delay (Phase A — tighten/stabilize mic-to-air latency).
    "-fflags", "+nobuffer",
    "-flags", "low_delay",
    ...(timing ? ["-protocol_whitelist", "pipe", "-format_whitelist", "matroska,webm,ogg,mov,mp4,m4a,3gp,3g2,mj2"] : []),
    "-i", "pipe:0",
    "-ac", "2",
    "-ar", "44100",
    "-c:a", "libmp3lame",
    "-b:a", "128k",
    // Disable the LAME bit reservoir so frames don't depend on future audio
    // (removes a few hundred ms of inter-frame latency) and flush every packet
    // to the harbor immediately instead of letting the muxer buffer.
    "-reservoir", "0",
    "-flush_packets", "1",
    "-content_type", "audio/mpeg",
    "-f", "mp3",
    harborUrl(timing),
  ];
  return spawn(FFMPEG, args, { stdio: ["pipe", "ignore", "pipe"] });
}

function handleConnection(ws) {
  const sessionId = ws.sessionId;
  logger.info("ingest: studio connected", { sessionId });

  let ffmpeg = null;
  let closed = false;

  try {
    ffmpeg = spawnEncoder();
  } catch (err) {
    logger.error("ingest: ffmpeg spawn failed", { error: String(err) });
    ws.close(1011, "encoder failed");
    return;
  }

  ffmpeg.on("error", (err) => {
    logger.error("ingest: ffmpeg error", { error: String(err) });
  });
  ffmpeg.stderr.on("data", (d) => {
    const line = d.toString().trim();
    if (line) logger.warn("ingest: ffmpeg", { line });
  });
  ffmpeg.on("close", (code) => {
    logger.info("ingest: ffmpeg exited", { code, sessionId });
    if (!closed) {
      try {
        ws.close(1011, "encoder closed");
      } catch (_) {}
    }
  });

  ws.on("message", async (data, isBinary) => {
    if (!liveSession.isValidSession(sessionId)) {
      ws.close(1000, "session ended");
      teardown();
      return;
    }
    if (isBinary) {
      if (ffmpeg && ffmpeg.stdin.writable) {
        ffmpeg.stdin.write(data);
      }
      return;
    }
    // Control frame (JSON).
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (_) {
      return;
    }
    try {
      await liveSession.applyControl(msg);
    } catch (err) {
      logger.warn("ingest: applyControl failed", { error: String(err) });
    }
  });

  const teardown = () => {
    if (closed) return;
    closed = true;
    logger.info("ingest: studio disconnected", { sessionId });
    if (ffmpeg) {
      try {
        ffmpeg.stdin.end();
      } catch (_) {}
      // Give ffmpeg a beat to flush, then ensure it's gone.
      setTimeout(() => {
        try {
          ffmpeg.kill("SIGKILL");
        } catch (_) {}
      }, 1500).unref?.();
    }
  };

  ws.on("close", teardown);
  ws.on("error", teardown);
}

module.exports = { init, authorize, harborUrl, spawnEncoder };
