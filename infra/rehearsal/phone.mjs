// Temporary live-only iPhone test. No Docker or secret-file access required.
// Run with Node 22+ on the Mac while the private rehearsal is already running.
import http from "node:http";
import { randomBytes, randomInt } from "node:crypto";
import { networkInterfaces } from "node:os";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const loopback = "127.0.0.1";
const source = "http://localhost:8787";
const random = () => randomBytes(24).toString("hex");

function ipv4(value) {
  return value.split(".").reduce((n, octet) => (n << 8) | Number(octet), 0);
}

function page(title, body) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
    <style>
      *{box-sizing:border-box}body{background:#68eaac;margin:0;color:#11251c;font:16px/1.5 system-ui}
      main{width:min(94%,480px);margin:6vh auto;padding:28px;background:white;border-radius:16px}
      small{font-weight:700;letter-spacing:.08em}h1{font-size:26px;line-height:1.15}
      input,button{display:block;font:inherit;border:1px solid #14372a;padding:12px;width:100%;border-radius:10px;margin-top:10px}
      input,strong{font-size:25px;letter-spacing:.16em;font-variant-numeric:tabular-nums}
      button{background:#11251c;color:white;cursor:pointer}button.stop{background:white;color:#11251c}
      svg{display:block;width:168px;margin:8px auto}code{overflow-wrap:anywhere}
    </style><main><small>RADYO KLASIK · PRIVATE WI-FI</small><h1>${title}</h1>${body}</main></html>`;
}

// The QR contains only the Wi-Fi address. The separate pairing code never
// appears in a link or log. Use npm's bundled encoder if available.
function localQr(url) {
  try {
    const base = dirname(realpathSync(join(dirname(process.execPath), "npm")));
    const QR = createRequire(import.meta.url)(join(base, "../node_modules/qrcode-terminal/vendor/QRCode"));
    const qr = new QR(-1, 1);
    qr.addData(url);
    qr.make();
    const size = qr.getModuleCount();
    let path = "";
    for (let i = 0; i < size; i++)
      for (let j = 0; j < size; j++) {
        if (qr.isDark(i, j)) path += `M${j} ${i}h1v1h-1z`;
      }
    return `<svg role="img" aria-label="Wi-Fi address" viewBox="-4 -4 ${size + 8} ${size + 8}" shape-rendering="crispEdges"><path d="${path}"/></svg>`;
  } catch {
    return "";
  }
}

function upstream(path, agent) {
  return {
    host: loopback,
    port: 8787,
    path,
    headers: { host: "localhost", "user-agent": agent || "RK Phone Test", "accept-encoding": "identity" },
  };
}

async function read(path) {
  return new Promise((resolve, reject) => {
    const req = http.get(upstream(path), (res) => {
      const data = [];
      res.on("data", (chunk) => data.push(chunk));
      res.on("error", reject);
      res.on("end", () =>
        res.statusCode === 200
          ? resolve(Buffer.concat(data))
          : reject(new Error("Missing rehearsal resource")),
      );
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("Rehearsal timed out")));
  });
}

// Only the single artwork file named by the local station can be fetched.
// Never connect to an origin supplied in the metadata or by a phone.
export function artworkPath(thumb) {
  if (typeof thumb !== "string") return null;
  try {
    const url = new URL(thumb, source);
    if (url.origin !== source || !/^\/media\/artwork\/[\w-]+\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname))
      return null;
    return url.pathname;
  } catch {
    return null;
  }
}

export async function startPhone(iface = "en0", listenerRoot) {
  const net = networkInterfaces()[iface]?.find((i) => i.family === "IPv4" && !i.internal);
  const address = net?.address;
  if (!address || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))
    throw new Error("Choose a private Wi-Fi interface. No server started.");
  const sameSubnet = (ip) => ((ipv4(ip) ^ ipv4(address)) & ipv4(net.netmask)) === 0;
  const host = address + ":8788";
  const origin = "http://" + host;
  const control = "127.0.0.1:8789";
  // An optional private build lets us try listener changes without touching
  // the running containers. Paths below come only from the frozen allowlist.
  const listener = async (path) => {
    if (!listenerRoot) return read(path);
    if (path === "/") return readFile(join(listenerRoot, ".next/server/app/index.html"));
    if (path === "/icon.ico") return readFile(join(listenerRoot, ".next/server/app/icon.ico.body"));
    if (path.startsWith("/_next/static/")) return readFile(join(listenerRoot, ".next", path.slice(7)));
    return readFile(join(listenerRoot, "public", path));
  };
  const html = (await listener("/")).toString();
  if (!html.includes("PRIVATE REHEARSAL") || !html.includes("live-player"))
    throw new Error("Expected a running private listener at localhost:8787.");
  // Freeze the list of public assets at startup. Never forward arbitrary URLs,
  // query parameters, cookies, ranges or credentials. Only the audio request
  // keeps the browser's user agent for rehearsal listener statistics.
  const assets = new Set([
    "/logo.svg",
    "/logo.png",
    "/station-cover.png",
    "/icon.ico",
    "/background.svg",
    "/background-mobile.svg",
    "/soundwave.png",
    "/soundwave.gif",
  ]);
  for (const [, path] of html.matchAll(/(?:href|src)="(\/_next\/static\/[\w./-]+)"/g)) assets.add(path);
  const types = {
    js: "text/javascript",
    css: "text/css",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    avif: "image/avif",
    gif: "image/gif",
    svg: "image/svg+xml",
    ico: "image/x-icon",
    otf: "font/otf",
    woff2: "font/woff2",
  };
  const code = String(randomInt(10000000, 100000000));
  const stopKey = random();
  const sessions = new Map(),
    failures = new Map(),
    streams = new Set();
  const end = Date.now() + 7200000;
  const qr = localQr(origin + "/");
  let currentCover = null;
  const send = (res, status, body = "", type = "text/plain") => {
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(body);
  };
  async function phone(req, res) {
    const ip = req.socket.remoteAddress;
    if (req.headers.host !== host || !sameSubnet(ip) || Date.now() >= end) return send(res, 403);
    const path = req.url.split("?")[0];
    const session = /\brk_phone=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie || "")?.[1];
    if (path === "/pair" && req.method === "POST") {
      if (
        req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/x-www-form-urlencoded"
      )
        return send(res, 403);
      let entry = failures.get(ip);
      if (!entry || entry.until < Date.now()) entry = { n: 0, until: Date.now() + 60000 };
      failures.set(ip, entry);
      if (++entry.n > 6) return send(res, 429, "Try again in one minute.");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 80) return send(res, 413);
      }
      if (new URLSearchParams(body).get("code") !== code)
        return send(res, 403, "Incorrect code. Go back and try again.");
      if (sessions.size >= 8) return send(res, 429, "Pairing limit reached.");
      const key = random();
      sessions.set(key, ip);
      res.setHeader("Set-Cookie", "rk_phone=" + key + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=7200");
      res.setHeader("Location", "/");
      return send(res, 303);
    }
    if (!session || sessions.get(session) !== ip) {
      if (path !== "/" || req.method !== "GET") return send(res, 403);
      return send(
        res,
        200,
        page(
          "Pair your browser",
          `<form method="post" action="/pair">
        <label>Enter the eight digits shown on your Mac
        <input name="code" inputmode="numeric" autocomplete="off" pattern="[0-9]{8}" required maxlength="8"></label>
        <button>Open live radio</button></form>`,
        ),
        "text/html; charset=utf-8",
      );
    }
    if (path === "/listener-token" && req.method === "POST" && req.headers.origin === origin) {
      return send(res, 200, '{"access_token":"local-preview-only"}', "application/json");
    }
    if (req.method !== "GET") return send(res, 405);
    if (path === "/stream") {
      if (streams.size >= 4) return send(res, 503);
      const audio = http.get(upstream("/stream", req.headers["user-agent"]), (s) => {
        if (s.statusCode !== 200) {
          audio.destroy();
          return send(res, 502);
        }
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "Cache-Control": "no-store",
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        s.on("error", () => res.destroy());
        s.pipe(res);
      });
      streams.add(audio);
      audio.on("error", () => res.destroy());
      audio.setTimeout(20000, () => audio.destroy());
      res.on("close", () => {
        streams.delete(audio);
        audio.destroy();
      });
      return;
    }
    if (path === "/playout/nowplaying") {
      const { title, artist, album, thumb } = JSON.parse(await read(path));
      currentCover = artworkPath(thumb);
      return send(res, 200, JSON.stringify({ title, artist, album, thumb: currentCover }), "application/json");
    }
    if (path === currentCover) {
      return send(res, 200, await read(path), types[path.split(".").at(-1).toLowerCase()]);
    }
    // Use a fixed message so no actual station announcements are shared.
    if (path === "/recording/announcement")
      return send(
        res,
        200,
        JSON.stringify({
          announcement: "Private live test · Try the lock screen, then return here to pause.",
        }),
        "application/json",
      );
    if (path !== "/" && !assets.has(path)) return send(res, 404);
    const type = path === "/" ? "text/html; charset=utf-8" : types[path.split(".").at(-1)];
    if (!type) return send(res, 404);
    let body = path === "/" ? html : await listener(path);
    if (path === "/" || type === "text/javascript") body = body.toString().replaceAll(source, origin);
    if (type === "text/css")
      body =
        body.toString() +
        "\n.mast-inner nav,.head-tools,.preview-band div{display:none!important}.mast-inner{display:flex!important;justify-content:center;min-height:68px}.preview-band{min-height:32px}";
    send(res, 200, body, type);
  }
  const lan = http.createServer((req, res) => {
    phone(req, res).catch(() =>
      res.headersSent ? res.destroy() : send(res, 502, "Rehearsal is unavailable."),
    );
  });
  function disconnect() {
    for (const stream of streams) stream.destroy(new Error("Test ended"));
  }
  const local = http.createServer((req, res) => {
    if (req.headers.host !== control) return send(res, 403);
    if (req.method === "POST" && req.headers.origin === "http://" + control) {
      if (req.url === "/stop/" + stopKey) {
        res.once("finish", shutdown);
        return send(res, 200, "Private phone testing stopped. The Mac rehearsal is still running.");
      }
    }
    if (req.url !== "/" || req.method !== "GET") return send(res, 404);
    send(
      res,
      200,
      page(
        "Test live radio on iPhone",
        `
      <p>On the same trusted Wi-Fi, scan this code or open <code>${origin}/</code> in Safari and Chrome.</p>
      ${qr}<p>Enter this code in each browser<br><strong>${code}</strong></p>
      <p>${sessions.size} paired · ${streams.size} open streams · Ends at ${new Date(end).toLocaleTimeString()}</p>
      <p>Check the title, artist and cover on your lock screen. Tracks without a cover use the square Klasik logo. Keep your Mac awake.</p>
      <form method="post" action="/stop/${stopKey}"><button class="stop">Stop phone testing</button></form>
      <small>Live only · Local HTTP · No station credentials</small>`,
      ),
      "text/html; charset=utf-8",
    );
  });
  const timer = setTimeout(shutdown, end - Date.now());
  function shutdown() {
    clearTimeout(timer);
    disconnect();
    sessions.clear();
    for (const server of [lan, local]) {
      server.close();
      server.closeAllConnections();
    }
  }
  const listen = (server, port, ip) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, ip, resolve);
    });
  try {
    await listen(local, 8789, loopback);
    await listen(lan, 8788, address);
  } catch (e) {
    shutdown();
    throw e;
  }
  return { origin, control: "http://" + control, shutdown, end, qr: !!qr };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const test = await startPhone(process.argv[2], process.argv[3]);
  console.log(
    "Mac controls",
    test.control,
    "Phone",
    test.origin,
    "QR",
    test.qr,
    "until",
    new Date(test.end).toISOString(),
  );
  process.once("SIGTERM", test.shutdown);
  process.once("SIGINT", test.shutdown);
}
