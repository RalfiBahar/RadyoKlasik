const http = require("http");
const app = require("./app");
const studioSocket = require("./ws/studioSocket");
const ingest = require("./ws/ingest");
const calibration = require("./ws/calibration");
const autopilot = require("./services/autopilot");
const settings = require("./services/settings");
const scheduler = require("./services/scheduler");
const analyticsCollector = require("./services/analytics/collector");
const alerts = require("./services/monitoring/alerts");
const recordingStorage = require("./services/recordingStorage");

const PORT = process.env.PORT || 8001;

// Wrap the Express app in an explicit HTTP server so the WebSocket channels can
// share the same port:
//   /ws/studio  — queue:update + studio:state broadcasts (Phase 3/4)
//   /ws/ingest  — live DJ mic audio bridge (Phase 4)
//   /ws/calibrate — synthetic timing pulses to the private mixer input
// All attach with `noServer` + path-scoped upgrade listeners so they coexist.
const server = http.createServer(app);
studioSocket.init(server);
ingest.init(server);
calibration.init(server);

server.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
  // Push the current autopilot flag into Liquidsoap so the emergency-failover
  // gate matches the API on boot (e.g. AUTOPILOT_DEFAULT=false or a Liquidsoap
  // restart). Best-effort with retries; never blocks startup.
  // Phase 7: load persisted station settings (autopilot, break cadence,
  // timezone) before syncing, then start the schedule resolver.
  app.ready
    .then(() => settings.load())
    .then(() => {
      scheduler.start();
      analyticsCollector.start();
      alerts.start();
      recordingStorage.start();
      return autopilot.syncToLiquidsoapWithRetry();
    })
    .catch(() => {});
});
