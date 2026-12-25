const axios = require("axios");
const ffmpeg = require("fluent-ffmpeg");
const { format } = require("date-fns");
const crypto = require("crypto");
const { PassThrough } = require("stream");
const fs = require("fs");
const path = require("path");
const { probe } = require("./services/mediaIngest");
const { RECORDINGS_DIR } = require("./config/appData");

// Icecast sends buffered audio immediately on connection. Keep the final
// wall-clock interval, or that pre-roll replaces the end of the programme.
// Measure the actual file so a source without a burst doesn't lose audio.
async function trimRecording(filePath, elapsed) {
  const { duration } = await probe(filePath);
  if (!Number.isFinite(duration) || duration <= 0 || elapsed <= 0) {
    throw new Error("No recording audio was captured");
  }
  const start = duration - elapsed;
  if (start <= 0.1) return duration; // allow for MP3 frame padding

  const temp = filePath + ".trim.mp3";
  try {
    await new Promise((resolve, reject) => {
      ffmpeg(filePath)
        .seekInput(start)
        .audioCodec("copy")
        .on("end", resolve)
        .on("error", reject)
        .save(temp);
    });
    await fs.promises.rename(temp, filePath);
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
  return elapsed;
}

async function recordStream(url) {
  if (!url) throw new Error("No URL provided.");
  const id = crypto.randomBytes(6).toString("hex");
  const filePath = path.join(RECORDINGS_DIR, `${format(new Date(), "ddMMyyyy")}_LiveProgramme${id}.mp3`);
  const input = new PassThrough();
  const controller = new AbortController();
  let source;
  let stoppedAt;
  const stop = (msg) => {
    if (msg !== "stop" || stoppedAt) return;
    stoppedAt = Date.now();
    if (!source) {
      controller.abort();
      return;
    }
    source.unpipe(input);
    source.destroy();
    input.end();
  };

  process.on("message", stop);
  try {
    await fs.promises.mkdir(RECORDINGS_DIR, { recursive: true });
    const response = await axios.get(url, { responseType: "stream", signal: controller.signal,
      headers: { "User-Agent": "RadyoKlasikRecorder/1" } });
    const startedAt = Date.now();
    source = response.data;
    // Keep a partial programme if the stream ends unexpectedly.
    source.once("error", () => stop("stop"));
    source.once("end", () => { stoppedAt ??= Date.now(); });
    source.pipe(input);
    await new Promise((resolve, reject) => {
      ffmpeg(input)
        .audioCodec("libmp3lame")
        .format("mp3")
        .on("end", resolve)
        .on("error", reject)
        .save(filePath);
    });
    const duration = await trimRecording(filePath, ((stoppedAt ?? Date.now()) - startedAt) / 1000);
    return { status: "finished", filePath, duration };
  } finally {
    process.off("message", stop);
    source?.destroy();
  }
}

if (require.main === module) {
  recordStream(process.argv[2]).then(
    (result) => process.send(result, () => process.exit(0)),
    (err) => process.send({ status: "error", error: err.message }, () => process.exit(1))
  );
}

module.exports = { trimRecording };
