const http = require("node:http");
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");

process.env.SECRET_KEY = process.env.SECRET_KEY || "test-secret";
jest.mock("../services/liquidsoapClient", () => ({ command: jest.fn() }));
jest.mock("../services/liveSession", () => ({}));
jest.mock("child_process", () => ({ ...jest.requireActual("child_process"), spawn: jest.fn() }));

const { spawn } = require("child_process");
const { command } = require("../services/liquidsoapClient");
const calibration = require("../ws/calibration");
const token = jwt.sign({ role: "dj" }, process.env.SECRET_KEY);
const server = http.createServer();
const wss = calibration.init(server);
const connect = (key = token) => new WebSocket(
  `ws://127.0.0.1:${server.address().port}/ws/calibrate?token=${key}`
);
let encoder;
const state = (overrides = {}) => JSON.stringify({
  generation: 2, count: 0, ageMs: 0, busy: false, ...overrides,
});

beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
beforeEach(() => {
  spawn.mockReset();
  command.mockReset().mockResolvedValue(state());
  encoder = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stderr: new PassThrough(), kill: jest.fn(),
  });
  spawn.mockReturnValue(encoder);
});
afterEach(() => {
  for (const ws of wss.clients) ws.terminate();
});
afterAll(async () => {
  wss.close();
  await new Promise(resolve => server.close(resolve));
});

test("rejects listener tokens before opening an encoder", async () => {
  const ws = connect(jwt.sign({ name: "listener" }, process.env.SECRET_KEY));
  await expect(once(ws, "open")).rejects.toThrow(/401/);
  expect(spawn).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

test("an occupied input, or a mixer without a probe, cannot fall back to live", async () => {
  command.mockResolvedValueOnce(state({ busy: true })).mockResolvedValueOnce("Unknown command");
  expect((await once(connect(), "close"))[0]).toBe(1013);
  expect((await once(connect(), "close"))[0]).toBe(1011);
  expect(spawn).not.toHaveBeenCalled();
});

test("runs one private encoder, forwards pulses only from the new source and closes it", async () => {
  const events = [state({ count: 4 }), state({ count: 4 }),
    ...[1, 2, 3, 4].map(count => state({ generation: 3, busy: true, count, ageMs: 32 }))];
  command.mockImplementation(async () => events.shift());
  const ws = connect();
  const messages = [];
  ws.on("message", data => messages.push(String(data)));
  await once(ws, "message");
  expect(messages).toEqual(["ready"]);
  const args = spawn.mock.calls[0][1];
  expect(args.at(-1)).toMatch(/:18006\/timing$/);
  expect(args.join(" ")).not.toMatch(/\/live/);
  expect((await once(connect(), "close"))[0]).toBe(1013);
  expect(spawn).toHaveBeenCalledTimes(1);
  ws.send("ping");
  ws.send(Buffer.from("probe"));
  const [code] = await once(ws, "close");
  expect(code).toBe(1000);
  expect(messages[1]).toBe("pong");
  expect(messages.slice(2).map(m => JSON.parse(m).count)).toEqual([1, 2, 3, 4]);
  expect(encoder.kill).toHaveBeenCalledTimes(1);
  expect(command.mock.calls.every(([cmd]) => cmd === "studio.timing")).toBe(true);
});

test("rejects live control messages and cleans up the encoder", async () => {
  const ws = connect();
  await once(ws, "message");
  ws.send(JSON.stringify({ mode: "live" }));
  expect((await once(ws, "close"))[0]).toBe(1008);
  expect(encoder.kill).toHaveBeenCalledTimes(1);
});

test("a browser cancellation frees the private input", async () => {
  const ws = connect();
  await once(ws, "message");
  const stopped = new Promise(resolve => encoder.kill.mockImplementation(resolve));
  ws.close();
  await stopped;
  expect(encoder.stdin.destroyed).toBe(true);
});
