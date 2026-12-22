const { WebSocketServer, WebSocket } = require("ws");
const { performance } = require("node:perf_hooks");
const { verifyStaffToken } = require("../services/staffAuth");
const mixer = require("../services/liquidsoapClient");
const { spawnEncoder } = require("./ingest");

// A single, short-lived test at a time. No live session, mode controls,
// user-supplied destinations or route from this input to the broadcast.
function init(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", async (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return;
    }
    if (url.pathname !== "/ws/calibrate") return;
    try {
      await verifyStaffToken(url.searchParams.get("token"));
    } catch {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (wss.clients.size > 1) return ws.close(1013, "Timing check in use");
      runProbe(ws);
    });
  });
  return wss;
}

async function timing() {
  const start = performance.now();
  const state = JSON.parse(await mixer.command("studio.timing", { timeout: 900 }));
  if (!Number.isSafeInteger(state.generation) || !Number.isSafeInteger(state.count) ||
      !Number.isFinite(state.ageMs) || typeof state.busy !== "boolean") {
    throw new Error("Missing timing input");
  }
  // The mixer timestamp predates the telnet response by roughly half a trip.
  state.ageMs += (performance.now() - start) / 2;
  return state;
}

async function runProbe(ws) {
  let encoder;
  let poll;
  let closed = false;
  let bytes = 0;
  let count = 0;
  const limit = setTimeout(() => finish(1000, "Timing check timed out"), 13000);
  function finish(code = 1011, reason = "Timing input unavailable") {
    if (closed) return;
    closed = true;
    clearTimeout(limit);
    clearTimeout(poll);
    if (encoder) {
      encoder.stdin.destroy();
      encoder.kill("SIGKILL");
    }
    if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
  }
  ws.on("close", () => finish());
  ws.on("error", () => finish());
  ws.on("message", (data, binary) => {
    bytes += data.length;
    if (!encoder || closed || bytes > 512 * 1024) return finish(1008, "Invalid test data");
    if (!binary) {
      if (data.toString() === "ping") ws.send("pong");
      else finish(1008, "Invalid test data");
      return;
    }
    if (!encoder.stdin.writable || !encoder.stdin.write(data)) {
      finish(1013, "Timing input overloaded");
    }
  });

  try {
    const before = await timing();
    if (closed) return;
    if (before.busy) return finish(1013, "Timing check in use");
    encoder = spawnEncoder({ timing: true });
    encoder.stderr.resume();
    encoder.on("error", () => finish());
    encoder.on("close", () => finish());
    encoder.stdin.on("error", () => finish());
    ws.send("ready");

    async function read() {
      try {
        const state = await timing();
        if (closed) return;
        // Ignore stale edges until the mixer accepts a fresh source.
        if (state.generation === before.generation + 1 && state.count > count) {
          count = state.count;
          ws.send(JSON.stringify({ count, ageMs: state.ageMs }));
          if (count >= 4) return finish(1000, "Complete");
        }
        poll = setTimeout(read, 150);
      } catch {
        finish();
      }
    }
    poll = setTimeout(read, 1000);
  } catch {
    finish();
  }
}

module.exports = { init };
