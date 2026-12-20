const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { trimRecording } = require("../record");
const { probe } = require("../services/mediaIngest");

test("the recorder drops Icecast pre-roll and keeps the last second of the show", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-trim-"));
  try {
    const file = path.join(dir, "show.mp3");
    const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
    // Two seconds of buffered silence followed by one second of actual show.
    execFileSync(ffmpeg, [
      "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=724:duration=1",
      "-af", "adelay=2000:all=1", "-c:a", "libmp3lame", file,
    ]);
    const original = fs.readFileSync(file);
    expect(await trimRecording(file, 4)).toBeCloseTo(3, 0);
    expect(fs.readFileSync(file).equals(original)).toBe(true);

    await trimRecording(file, 1);
    const { duration } = await probe(file);
    expect(Math.abs(duration - 1)).toBeLessThan(0.1);
    const samples = execFileSync(ffmpeg, [
      "-loglevel", "error", "-i", file, "-ac", "1", "-ar", "8000", "-f", "s16le", "-",
    ]);
    let loud = 0;
    for (let i = 0; i < samples.length; i += 2) {
      if (Math.abs(samples.readInt16LE(i)) > 500) loud++;
    }
    expect(loud).toBeGreaterThan(6000);
    expect(fs.readdirSync(dir)).toEqual(["show.mp3"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
