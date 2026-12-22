# Self-Hosted Online Radio — Master Build Plan

> Goal: Replace the third-party **RadioJar** service with a **fully self-hosted** online radio platform that reproduces every RadioJar capability we use today: AutoDJ playout, song database + uploads, queuing/requests, scheduling/autopilot, dead-air failover, a browser **Virtual Studio** for live mic-over-music broadcasting, a **DJ host dashboard**, and listener **analytics**.
>
> This document is the single source of truth. Each phase is self-contained: open a new agent window, point it at the relevant phase, and it has the context, inputs, outputs, functionality, and tests it needs.

---

## Execution workflow (how to build this with Cursor agents)

**Do NOT build all phases in one chat.** Context windows degrade as they fill — the agent forgets earlier decisions, re-reads files, and drifts. Use one fresh agent window per phase (the doc carries the context, the chat is disposable).

### Per-phase kickoff prompt (copy/paste, edit the phase number + done list)
```
Read SELF_HOSTED_RADIO_PLAN.md, then implement Phase <N> (<name>).
Follow that phase's scope, inputs/outputs, key files, and tests exactly.
Phases <list already merged> are already merged. When done: run the
phase's tests, update this doc's checklist + add a short
"Status / decisions / gotchas" note under the phase, then summarize.
```

### Rules
- **Single branch for the whole plan**: all phases land on `feature/self-hosted-radio` (cut from `main`). Commit at the end of each phase = a clean checkpoint; no per-phase sub-branches.
- **Update the ledger**: at the end of every phase window, tick the parity checklist and add a `Status / decisions / gotchas` note under that phase. This is the most important habit — it prevents drift between windows.
- **Tell each window what's already done** so it doesn't redo merged work.
- **Re-verify the stack** at the start of each phase: `docker compose up`, `GET /api/v1/health`, stream plays.
- **Split big phases**: Phase 4 (Virtual Studio) and Phase 5 (Dashboard) should each span 2–3 windows by their sub-bullets.
- **Run tests for real**: ask the agent to actually run the integration/smoke tests, not just claim done.
- **Keep `.env.example` current** — it's the contract between phases.

### Sequencing
- `0 → 1 → 2 → 3 → 4` strictly sequential (each depends on the prior).
- Once backing APIs exist, **Phase 5 (dashboard UI)** and **Phase 6 (analytics)** can run in parallel windows (mostly different files); good candidates for background agents.

---

## 0. Context: where we are today

### Repos in this workspace
- `RadyoKlasik/` — backend monorepo.
  - `RadyoKlasikServer/` — **primary** Node/Express backend. EJS admin dashboard, JWT + session auth, SQLite via Sequelize. Records the live stream from `http://stream.radiojar.com/bw66d94ksg8uv` using `axios` + `fluent-ffmpeg` (`record.js`), stores MP3s + ID3 metadata + thumbnails, exposes `/recording`, `/chat`, `/notification`, `/auth`, `/dashboard` routes. Default port **8001**.
  - `RadyoKlasikServerFlask/` — legacy Flask equivalent (Dockerized). Reference only.
  - `RadyoKlasikMobile/` — Expo/React Native listener app.
- `radyo-klasik-web/` — **listener frontend**. Next.js 14 App Router + TypeScript + Tailwind. HTML5 `Audio` player pointed at `NEXT_PUBLIC_STREAM_URL` (already set to `https://stream.radyoklasik.online/stream`, falls back to RadioJar). REST chat via backend. Polls `GET /playout/nowplaying` (endpoint does **not exist on the backend yet** — we will build it). Deployed on Vercel. Branch `feature/self-hosted-streaming` already started the Icecast migration.

### Key facts that constrain the design
- The frontend **already expects** `GET /playout/nowplaying` returning `{ album, artist, title, thumb }`. Phase 2 must implement it.
- The existing **recording** feature should keep working — but record from **our own Icecast** instead of RadioJar.
- Auth today is a single admin (env-based) + a `shared_secret` → JWT flow. We will extend to multi-user (admin / DJ / guest DJ) roles.
- Media + DB today: MP3s on disk, SQLite. We will migrate to **PostgreSQL** + a media volume (S3-compatible MinIO optional).

### Target architecture (decided)
- **Icecast2** = stream distribution (mount points, multiple bitrates).
- **Liquidsoap** = playout engine: AutoDJ rotation, crossfades, scheduled playlists, jingle/break insertion, request queue, **live source takeover**, **dead-air failover**, loudness normalization, and metadata injection.
- **Node control-plane API** (extends `RadyoKlasikServer`) = orchestrates Liquidsoap (via its telnet/HTTP command server), owns the database, media uploads, auth, analytics aggregation, now-playing, queue, scheduling, WebRTC ingest bridge.
- **Next.js DJ dashboard** = the operator UI (general dashboard, library/upload, **Virtual Studio**, analytics, scheduling, DJ management). Can be a new app in `radyo-klasik-web` (e.g. `/studio` routes) or a separate `radyo-klasik-studio` Next app. Recommended: a separate authenticated app to keep the public listener bundle small.
- **Deployment**: Docker Compose on a persistent Linux VPS (Icecast, Liquidsoap, Node API, Postgres, MinIO optional, reverse proxy w/ TLS). Listener frontend stays on Vercel.

```mermaid
flowchart LR
  subgraph studio [DJ Virtual Studio - Next.js]
    Mic[Mic capture WebRTC]
    StudioUI[Library / Queue / Transport]
  end
  subgraph vps [VPS - Docker Compose]
    Node[Node Control Plane API]
    LS[Liquidsoap playout]
    Ice[Icecast2]
    PG[(PostgreSQL)]
    Media[(Media volume)]
  end
  Listener[Listener Frontend - Vercel + Mobile]

  Mic -->|WebRTC/WS audio| Node
  Node -->|harbor source| LS
  StudioUI -->|REST + WS| Node
  Node -->|telnet/HTTP cmds| LS
  Node --> PG
  Node --> Media
  LS -->|AutoDJ + live mix| Ice
  LS -->|metadata| Node
  Ice -->|MP3/AAC/HLS| Listener
  Node -->|/playout/nowplaying, /chat, /recording| Listener
```

### Conventions used in every phase
- **Branch strategy**: cut `feature/self-hosted-radio` from the default branch in `RadyoKlasik/`; the frontend continues on `feature/self-hosted-streaming`. All backend phases commit directly to the single `feature/self-hosted-radio` branch (no per-phase sub-branches).
- **API base**: control-plane API at `/api/v1/...` for new endpoints; keep legacy `/recording`, `/chat`, `/auth` working during migration.
- **Auth**: Bearer JWT. New role claim `role: admin|dj|guest`.
- **"Definition of done"** for each phase: code + migrations + tests (unit + integration) + a manual acceptance checklist all green, and the phase's smoke test passes against the Docker Compose stack.

---

## Phase 0 — Infrastructure scaffolding & Docker Compose stack ✅ COMPLETE

**Objective**: Stand up the full self-hosted stack locally and on the VPS so later phases have something to deploy into. No product features yet — just a streamable test loop.

**Decision (locked)**: Migrate the backend from SQLite to **PostgreSQL in this phase**. Rationale: high-frequency concurrent writes coming in later phases (analytics listener sessions, `PlayHistory` per track change, queue mutations) would cause SQLite lock contention; Postgres also fits the multi-container Compose topology and the analytics time-series query load. It's cheapest to switch now while there is essentially no data to migrate. Sequelize makes this mostly a dialect + DSN change.

**Scope / functionality**
- `infra/docker-compose.yml` with services: `icecast`, `liquidsoap`, `api` (Node), `postgres`, `caddy` (reverse proxy + TLS), optional `minio`.
- Icecast config (`infra/icecast/icecast.xml`): admin/source passwords from env, mounts `/stream` (MP3 128k) + `/stream-hd` (AAC 192k) placeholder, `<http-headers>` CORS for the web player.
- Minimal Liquidsoap script (`infra/liquidsoap/radio.liq`) that plays a single bundled test playlist to `/stream` and exposes a telnet command server on `127.0.0.1:1234`.
- Caddy reverse proxy mapping `stream.radyoklasik.online` → Icecast, `api.radyoklasik.online` → Node API, with automatic HTTPS.
- `.env.example` consolidating all secrets/keys (Icecast passwords, Liquidsoap telnet port, Postgres DSN, JWT secret, shared secret, MinIO keys).
- Postgres container + a healthcheck; Node API switched from SQLite to Postgres (Sequelize dialect change) with a no-op startup that just connects.

**Inputs**
- Env vars: `ICECAST_SOURCE_PASSWORD`, `ICECAST_ADMIN_PASSWORD`, `ICECAST_HOSTNAME`, `LIQUIDSOAP_TELNET_PORT`, `DATABASE_URL`, `JWT_SECRET`, `SHARED_SECRET_KEY`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `MEDIA_DIR`, (optional) `MINIO_ROOT_USER/PASSWORD`.
- A small bundled set of royalty-free test MP3s in `infra/liquidsoap/test-media/`.

**Outputs / artifacts**
- `docker compose up` yields a live MP3 stream at `https://<host>/stream` (or `:8000/stream` locally) playing the test loop.
- Icecast admin reachable; Liquidsoap telnet reachable from the `api` container only.
- Node API boots, connects to Postgres, responds `GET /api/v1/health` → `{ status: "ok", services: { db, icecast, liquidsoap } }`.

**Key files**
- `RadyoKlasik/infra/docker-compose.yml`
- `RadyoKlasik/infra/icecast/icecast.xml`
- `RadyoKlasik/infra/liquidsoap/radio.liq`
- `RadyoKlasik/infra/caddy/Caddyfile`
- `RadyoKlasik/RadyoKlasikServer/config/database.js` (Postgres)
- `RadyoKlasik/RadyoKlasikServer/controllers/healthController.js`

**Testing**
- Unit: `health` controller returns service statuses (mock socket checks).
- Integration: `docker compose up` in CI; assert `curl -sI http://localhost:8000/stream` returns `200` + `Content-Type: audio/mpeg`; assert `GET /api/v1/health` → 200.
- Manual acceptance: open the stream URL in VLC/browser and hear the test loop; confirm Caddy serves HTTPS.

### Status / decisions / gotchas (Phase 0)

**Status: DONE.** All work lives on the single plan branch `feature/self-hosted-radio` (cut from `main`). Stack builds and runs; smoke test green.

**What landed**
- `infra/docker-compose.yml` — services `postgres`, `icecast`, `liquidsoap`, `api`, `caddy`, plus optional `minio` (behind `--profile minio`). Private `radyonet` network; named volumes `pgdata`, `media`, `caddy_data`, `caddy_config`, `minio_data`.
- `infra/icecast/icecast.xml` — mounts `/stream` (MP3 128k) + `/stream-hd` (AAC 192k placeholder), `<http-headers>` CORS for the web player. Mounted **read-only**; secrets injected at container start.
- `infra/liquidsoap/radio.liq` — loops the bundled test playlist to `/stream`, `mksafe` (no dead air), telnet command server on `0.0.0.0:1234`.
- `infra/liquidsoap/test-media/*.mp3` — three synthesized royalty-free sine-tone clips (C4/E4/G4, 18s, 128k). A `.gitignore` negation re-includes them despite the global `*.mp3` ignore.
- `infra/caddy/Caddyfile` — reverse proxy `STREAM_DOMAIN → icecast:8000`, `API_DOMAIN → api:8001`, automatic HTTPS (domains via env so local vs VPS differ).
- `infra/.env.example` — consolidated cross-phase secrets contract (+ a gitignored `infra/.env` for local dev).
- `RadyoKlasikServer/Dockerfile` + `.dockerignore` — `node:20-bookworm-slim`, bundles `ffmpeg`/`curl`.
- `RadyoKlasikServer/config/database.js` — **SQLite → PostgreSQL** via single `DATABASE_URL` DSN (locked decision).
- `controllers/healthController.js` + `services/healthChecks.js` + `routes/healthRoutes.js` → `GET /api/v1/health` returns `{ status, services: { db, icecast, liquidsoap } }`. Mounted in `app.js` at `/api/v1`.
- Unit tests: `__tests__/healthController.test.js` (jest, 3/3 passing, socket checks mocked).

**Smoke test results (local)**
- `GET /api/v1/health` → `200 {"status":"ok","services":{"db":"up","icecast":"up","liquidsoap":"up"}}`.
- `GET http://localhost:8000/stream` → `200`, `Content-Type: audio/mpeg`; captured bytes decode cleanly as MP3 44.1kHz stereo 128k (VLC-playable).

**Decisions**
- Postgres migration done now (per locked decision): added `pg`/`pg-hstore`, **removed `sqlite3`** (also dodges native-build pain in the Docker image). Local non-docker dev now needs a Postgres (default DSN `postgres://radyo:radyo@localhost:5432/radyoklasik`).
- Icecast image: `libretime/icecast:2.4.4`. Its default entrypoint rewrites the mounted config **in place** from env (would leak secrets into the committed file), so we override the entrypoint to `sed` the `@TOKEN@` placeholders from env into `/tmp/icecast.xml` and run from there; the repo file stays read-only and secret-free.
- Liquidsoap telnet binds `0.0.0.0:1234` (not `127.0.0.1`) so the `api` container can reach it over `radyonet`; the port is **not published** to the host, so it stays api-only (satisfies the spec intent).

**Gotchas (read before Phase 1)**
- **HEAD on `/stream` returns 400** — that's normal Icecast behavior. Use `GET` for the smoke test, not `curl -I`.
- **Host port shadowing**: if a local `node server.js` (default port 8001) is running, it shadows the container on `localhost:8001` and you'll get a 404 for `/api/v1/health` from the host. Verify via `docker compose exec api curl localhost:8001/api/v1/health`, or stop the local server. Port 8000/8001 are forwarded by Docker/OrbStack.
- **Benign startup error**: `models/recording.js` calls `sequelize.sync({ alter: true })` at import while `app.js` also syncs, racing to `CREATE TABLE "Recordings"` → one logs a duplicate-type error (`23505`). App continues fine (`db: "up"`). Phase 1 should centralize schema into proper migrations and drop the per-model `sync()` calls.
- **jest on Node 25 locally**: `jest-environment-node` trips on Node 25's experimental Web Storage. Run with `NODE_OPTIONS=--no-experimental-webstorage` locally; the Docker/CI image is Node 20 where `npm test` works as-is (don't bake the flag into the npm script — Node 20 rejects it).
- **Caddy is VPS-oriented**: locally it can't get public certs for the real domains; the local smoke test hits Icecast `:8000` and the API `:8001` directly (Caddy is not started by the core smoke-test `up`).
- **`savonet/liquidsoap:v2.2.5` is ~1.3 GB** — first pull is slow; budget for it.

**Run it**: `cd RadyoKlasik/infra && cp .env.example .env && docker compose up --build` (add `--profile minio` for object storage). Core-only: `docker compose up -d postgres icecast liquidsoap api`.

---

## Phase 1 — Media library & database

**Objective**: A proper music database + upload/ingest pipeline. Reproduces RadioJar's **Media Library** (the Library screenshot: Songs / Jingles / Commercials, artists, albums, playlists, tags, upload tracks).

**Scope / functionality**
- Postgres schema (Sequelize models + migrations):
  - `Track` (id, title, artist, album, type[`song|jingle|commercial`], duration, filePath, fileHash, size, bitrate, sampleRate, loudnessLufs, replaygain, waveformJson, artworkPath, tags[], playCount, createdAt).
  - `Artist`, `Album` (optional normalization or denormalized strings + lookup tables).
  - `Playlist`, `PlaylistItem` (ordered), `Tag`, `TrackTag`.
  - `User` (id, username, email, passwordHash, role, micPreferencesJson), `Show`, `Episode` (used in later phases but tables created here).
  - `PlayHistory` (trackId, startedAt, source[`autodj|live|request`]).
- Upload pipeline (`POST /api/v1/library/tracks`, multipart):
  - Store file to `MEDIA_DIR` (or MinIO), compute hash (dedupe), `ffprobe` for duration/bitrate, extract ID3 (`node-id3`/`music-metadata`), generate **waveform JSON** (ffmpeg/audiowaveform) for the studio UI, run **EBU R128 loudness** analysis (`ffmpeg -af ebur128`) and store LUFS for normalization in Phase 2, extract embedded artwork or accept uploaded thumbnail.
- CRUD + listing endpoints with pagination, search, filter by type, tag, artist, album, playlist. Mirrors the Library UI (paged 15/page, type counts, artists/albums/playlists/tags counts, total size).
- Bulk operations: tag, delete, add-to-playlist.

**Inputs**
- `POST /api/v1/library/tracks` — multipart `file` + optional `{ title, artist, album, type, tags[] }`.
- `GET /api/v1/library/tracks?type=&q=&tag=&artist=&page=&pageSize=&sort=`.
- `PATCH /api/v1/library/tracks/:id` — `{ title?, artist?, album?, type?, tags?, artworkAssetId? }`.
- `DELETE /api/v1/library/tracks/:id`.
- Playlist: `POST /api/v1/playlists`, `POST /api/v1/playlists/:id/items`, `PATCH .../reorder`, `DELETE`.

**Outputs**
- Track JSON: `{ id, title, artist, album, type, duration, bitrate, loudnessLufs, waveformUrl, artworkUrl, tags, playCount, createdAt }`.
- List JSON: `{ items: Track[], page, pageSize, total, counts: { all, song, jingle, commercial }, totalSizeMb }`.

**Key files**
- `RadyoKlasik/RadyoKlasikServer/models/{track,artist,album,playlist,playlistItem,tag,user,show,episode,playHistory}.js`
- `RadyoKlasik/RadyoKlasikServer/migrations/*`
- `RadyoKlasik/RadyoKlasikServer/controllers/libraryController.js`, `playlistController.js`
- `RadyoKlasik/RadyoKlasikServer/services/mediaIngest.js` (ffprobe/ffmpeg/waveform/loudness)
- `RadyoKlasik/RadyoKlasikServer/routes/libraryRoutes.js`

**Testing**
- Unit: ingest service parses a fixture MP3 → correct duration/bitrate/LUFS; hash dedupe rejects duplicates; waveform JSON shape valid.
- Integration: upload a fixture → row created, file on disk, artwork + waveform generated; list/filter/search return expected; pagination correct; delete removes file + row.
- Manual: upload 5 tracks of each type, confirm counts and total size match the Library UI expectations.

### Status / decisions / gotchas (Phase 1)

**Status: DONE.** All work is on the single plan branch `feature/self-hosted-radio`. The full media DB schema, the upload/ingest pipeline, and the library/playlist CRUD endpoints are implemented and verified for real against the Docker Compose stack (health green, stream still plays, live end-to-end upload exercised the ingest pipeline). Tests: **23/23 passing** (unit + integration).

**What landed**
- **Models** (`models/*.js` + `models/index.js`): `Track`, `Artist`, `Album`, `Tag`, `TrackTag` (join), `Playlist`, `PlaylistItem` (ordered), `User` (table `Users`, roles admin/dj/guest, `micPreferencesJson`), `Show`, `Episode`, `PlayHistory`. UUID PKs; denormalized `artist`/`album` strings on `Track` plus FK links to `Artists`/`Albums`. Associations are centralized in `models/index.js`; no model has side effects on import.
- **Migrations** (`migrations/*` + `config/migrate.js`): schema is now managed by **Sequelize migrations** run at startup via **Umzug** (tracked in the standard `SequelizeMeta` table, so `npx sequelize-cli db:migrate` also works — `.sequelizerc` + `config/sequelize-cli.js` provided). `20260602000001-legacy-tables` moves the previously sync()'d `Recordings`/`NotificationTokens` into migrations; `20260602000002-library-schema` creates the Phase 1 tables. **The Phase 0 duplicate-table race is gone**: removed `sequelize.sync()` from `models/recording.js` and `app.js`. Startup log now shows a clean `Migrations: applying … / done`.
- **Ingest service** (`services/mediaIngest.js`): sha256 hash (dedupe key), `ffprobe` (duration/bitrate/sampleRate), **EBU R128** integrated loudness + LRA via `ffmpeg -af ebur128` (parsed from stderr) → stores LUFS and a derived `replaygain` (= −18 LUFS reference − integrated), and a compact **waveform JSON** (decode → mono PCM @ 8 kHz → 1000 normalized peaks).
- **Library API** (`controllers/libraryController.js`, `routes/libraryRoutes.js`): `POST /api/v1/library/tracks` (multipart `file` [+ optional `artwork`]), `GET /api/v1/library/tracks` (pagination, `q` search, filter by `type`/`tag`/`artist`/`album`/`playlist`, `sort`/`order`, returns `{ items, page, pageSize, total, counts:{all,song,jingle,commercial}, totalSizeMb }`), `GET /tracks/:id`, `GET /tracks/:id/waveform`, `PATCH /tracks/:id`, `DELETE /tracks/:id` (removes row + file), and `POST /api/v1/library/bulk` (`tag` | `delete` | `addToPlaylist`).
- **Playlist API** (`controllers/playlistController.js`, `routes/playlistRoutes.js`): `POST/GET/PATCH/DELETE /api/v1/playlists`, `POST /:id/items`, `PATCH /:id/reorder`, `DELETE /:id/items/:itemId`. Positions are kept dense on insert/reorder/remove.
- **Media serving**: `app.use("/media", express.static(MEDIA_DIR))`; uploads stored under `MEDIA_DIR/tracks/<sha256>.<ext>` and artwork under `MEDIA_DIR/artwork/` (`config/storage.js`).

**Decisions**
- **Migrations over sync** via Umzug at boot (single source of truth) — directly fixes the Phase 0 gotcha. Compatible with sequelize-cli (same `SequelizeMeta`).
- **Auth**: new `/api/v1/library` + `/api/v1/playlists` routes are protected by the existing `tokenRequired` JWT middleware. Get a token via `POST /auth/generate_token { "shared_secret": <SHARED_SECRET_KEY> }`. Full role-based auth + user management is deferred to Phase 7 (the `Users` table is created now so later phases have it).
- **Legacy `models/user.js` left untouched** (env-based admin used by `authController`). The Sequelize User model lives in `models/userAccount.js` to avoid a filename clash that would break auth.
- **Tag extraction uses `node-id3` (CJS)** instead of `music-metadata` (ESM-only) in the ingest path, so the module is require-able under jest without `--experimental-vm-modules`.
- **File extension** is taken from the uploaded filename first (mime `audio/mpeg` maps to `mpga`, not `mp3`).
- **`infra/docker-compose.yml`**: published Postgres `5432:5432` for host-run tooling/integration tests (the API/Liquidsoap still use the in-network `postgres` host).
- New deps: `umzug` (prod); `supertest`, `sequelize-cli` (dev).

**How tests were run (for real)**
- Canonical run is **inside the Node 20 image on the compose network** (matches the prod runtime and reaches the dockerized Postgres):
  ```
  cd RadyoKlasik/infra && docker compose up -d --build postgres icecast liquidsoap api
  cd ../RadyoKlasikServer && docker run --rm --network radyoklasik_radyonet \
    -e NODE_ENV=test -e SECRET_KEY=test-secret \
    -e TEST_DATABASE_URL=postgres://radyo:dev-postgres-pw@postgres:5432/radyoklasik_test \
    -e MEDIA_DIR=/tmp/rk-media-test -v "$PWD":/app -v /app/node_modules \
    radyoklasik-api bash -lc "npm install --no-save jest supertest && npx jest --no-watchman --runInBand"
  ```
  Result: **3 suites, 23 tests, all green** (`mediaIngest` unit, `healthController` unit, `library.integration` integration). The integration suite provisions a clean `radyoklasik_test` DB (jest `globalSetup`) and runs migrations against it.
- Live smoke: uploaded a synthesized 3 s MP3 → `201` with `duration≈3.03`, `bitrate≈129k`, `sampleRate=44100`, `loudnessLufs=-22.2`, `replaygain=4.2`, waveform URL, file on disk as `<sha256>.mp3`; list reflected `counts`/`totalSizeMb`; delete removed row + file. `GET /api/v1/health` → `ok`; `GET :8000/stream` → `200 audio/mpeg` throughout.

**Gotchas (read before Phase 2)**
- **Node 25 locally can't run the integration suite**: `jsonwebtoken` → `buffer-equal-constant-time` uses the removed `SlowBuffer`, crashing on `require`. Unit suites that don't touch JWT (`mediaIngest`, `healthController`) still run locally with `NODE_OPTIONS=--no-experimental-webstorage npx jest --no-watchman`. **Run the full suite in the Node 20 container (above).**
- **Host port 5432 shadowing**: if a local Postgres is running on the host it will answer on `localhost:5432` instead of the container (you'll see `role "radyo" does not exist`). Running tests *inside* the compose network (using host `postgres`) sidesteps this.
- **Migrations assume a fresh-ish DB**: the legacy-tables migration `createTable`s `Recordings`/`NotificationTokens`. If you point at an old DB where Phase 0's `sync()` already created them (without a `SequelizeMeta` row), the first migration will fail with "already exists". Dev fix: reset the volume (`docker compose down -v` then `up`) — there is essentially no data to migrate.
- **ffmpeg/ffprobe required** for ingest (present in the API image and assumed on PATH locally). Override with `FFMPEG_PATH`/`FFPROBE_PATH` if needed.

**Run it**: `cd RadyoKlasik/infra && cp .env.example .env && docker compose up --build`. Then `POST /auth/generate_token` for a JWT and hit `/api/v1/library/*`.

---

## Phase 2 — AutoDJ playout engine (Liquidsoap) + now-playing

**Objective**: Replace RadioJar's automated playout. Liquidsoap continuously streams from the library with crossfades, jingle rotation, normalization, and **dead-air failover**, and reports now-playing back to the API (powering the existing `GET /playout/nowplaying`).

**Scope / functionality**
- Liquidsoap `radio.liq` upgraded to:
  - Pull the active rotation from a **playlist file the API regenerates** (`MEDIA_DIR/playout/rotation.m3u`) or via `request.dynamic` calling the API for the next track (recommended: `request.dynamic` → `GET /api/v1/playout/next` so the DB drives selection).
  - **Crossfade** (`crossfade(fade_in, fade_out, smart)`), **ReplayGain/normalization** using the LUFS computed in Phase 1 (`amplify`/`normalize`).
  - **Jingle/break insertion** every N tracks or on schedule (`rotate`/`switch` with a jingles source).
  - **Failover chain**: `fallback(track_sensitive=false, [ live_or_requests, autodj, mksafe(emergency_playlist) ])` so there is never dead air.
  - **Metadata hook**: `on_metadata` posts `{ title, artist, album, source }` to `POST /api/v1/playout/metadata` (internal secret) so the API caches now-playing and writes `PlayHistory`.
  - Liquidsoap **command server** (telnet/HTTP) enabled for the API to push requests, skip, reload rotation.
- Node endpoints:
  - `GET /api/v1/playout/next` (called by Liquidsoap `request.dynamic`) → returns the next track file path honoring rotation rules.
  - `POST /api/v1/playout/metadata` (internal) → updates now-playing cache + `PlayHistory`.
  - `GET /playout/nowplaying` (public, **already consumed by the frontend**) → `{ album, artist, title, thumb }`.
  - `GET /api/v1/playout/status` → `{ source, listeners, uptime, currentTrack, autopilot }`.

**Inputs**
- Liquidsoap → API: `GET /api/v1/playout/next`, `POST /api/v1/playout/metadata`.
- API → Liquidsoap: telnet commands (`request.push <uri>`, `<source>.skip`, `rotation.reload`).

**Outputs**
- Continuous AutoDJ stream on Icecast `/stream` with smooth crossfades and correct loudness.
- `GET /playout/nowplaying` returns live, accurate metadata that the existing web/mobile players render.

**Key files**
- `RadyoKlasik/infra/liquidsoap/radio.liq` (rotation, crossfade, failover, jingles, metadata hook, command server)
- `RadyoKlasik/RadyoKlasikServer/controllers/playoutController.js`
- `RadyoKlasik/RadyoKlasikServer/services/liquidsoapClient.js` (telnet/HTTP command wrapper)
- `RadyoKlasik/RadyoKlasikServer/routes/playoutRoutes.js`

**Testing**
- Unit: `liquidsoapClient` formats/sends commands (mock socket); `/playout/next` rotation logic (no immediate repeats, jingle cadence).
- Integration: bring up stack with a seeded library; assert stream stays up for 5 min; `nowplaying` changes per track; killing the rotation source falls back to emergency playlist (no dead air); metadata POST writes `PlayHistory`.
- Manual: listen for crossfades + jingle insertion; confirm loudness is consistent across tracks.

### Status / decisions / gotchas (Phase 2)

**Status: DONE.** All work is on the single plan branch `feature/self-hosted-radio`. The Liquidsoap playout engine is now DB-driven (AutoDJ rotation, ReplayGain normalization, crossfades, jingle cadence, dead-air failover, now-playing metadata hook), the four playout endpoints + the telnet command client are implemented, and a starter rotation is auto-seeded. Verified for real against the Docker Compose stack. Tests: **46/46 passing** (Phase 1's 23 + 23 new), plus a full live E2E (rotation, crossfades, per-track now-playing, PlayHistory writes, dead-air failover, telnet client).

**What landed**
- **`infra/liquidsoap/radio.liq`** (rewritten from the Phase 0 test loop):
  - **DB-driven rotation** via `request.dynamic` → `GET /api/v1/playout/next` (with `X-Internal-Secret` header); the API returns a single `annotate:` URI carrying `title/artist/album/track_id/source/liq_amplify` + the absolute file path under the shared media volume. `retry_delay=3.` so it recovers automatically when the API is briefly down.
  - **Loudness normalization** using the Phase 1 ReplayGain: the API converts `replaygain` (dB) → a linear factor and passes it as the `liq_amplify` annotation; `amplify(1., override="liq_amplify", …)` applies it per track.
  - **Crossfade** between tracks (`crossfade(duration/fade_in/fade_out=CROSSFADE_DURATION)`).
  - **Dead-air failover**: `fallback(track_sensitive=false, [autodj, emergency])` then a final `mksafe`. `emergency` is the bundled `/srv/test-media` playlist wrapped in `mksafe` (infallible). Verified: stopping the API keeps the stream alive on the emergency source with zero dead air, and AutoDJ resumes within one retry on restart.
  - **Now-playing metadata hook**: `autodj.on_track(...)` POSTs `{title,artist,album,track_id,source}` to `POST /api/v1/playout/metadata` (internal secret) so the API caches now-playing and writes `PlayHistory`.
  - **Telnet command server** stays on `0.0.0.0:1234` (api-only, not published) for skip/push/probe.
- **Node endpoints** (`controllers/playoutController.js`, `routes/playoutRoutes.js`, mounted in `app.js`):
  - `GET /api/v1/playout/next` (internal secret) → `annotate:` URI for the next track; 404 + empty body when the library is empty (Liquidsoap then uses its fallback).
  - `POST /api/v1/playout/metadata` (internal secret) → updates the now-playing cache + writes a `PlayHistory(trackId, source, startedAt)` row (and bumps `playCount`).
  - `GET /playout/nowplaying` (**public, no `/api/v1` prefix**) → exactly `{ album, artist, title, thumb }` the frontend expects.
  - `GET /api/v1/playout/status` (JWT) → `{ source, listeners, uptime, currentTrack, autopilot }` (listeners from Icecast `status-json.xsl`, best-effort).
- **`services/liquidsoapClient.js`** — telnet command wrapper (`command`, `skip`, `pushRequest`, `reachable`); one short-lived connection per command, reads to the `END` terminator. Verified live: `version => Liquidsoap 2.2.5`, `reachable => true` from the api container.
- **`services/rotation.js`** — pure `chooseNext(state, pools)` selection (no immediate repeats + jingle cadence, `AUTODJ_JINGLE_EVERY` default 4) plus a small runtime-state wrapper. Cleanly unit-testable.
- **`services/nowPlaying.js`** — in-memory now-playing cache (see decision below; **no new migration**).
- **`middlewares/internalAuth.js`** — `internalOnly` guard (shared `INTERNAL_API_SECRET` header) for the Liquidsoap↔API endpoints.
- **`scripts/seedRotation.js`** — seeds a starter rotation by running the Phase 1 ingest over `SEED_MEDIA_DIR` (the bundled clips, mounted into the api container at `/srv/test-media`); 2 songs + 1 jingle. Idempotent (sha256 dedupe; no-op once the library has tracks). Runs on boot when `SEED_ON_START!="false"`, and standalone via `node scripts/seedRotation.js [--force]`.
- **`infra/docker-compose.yml`**: mounted the `media` volume into the **liquidsoap** container (`:ro`) so it can read tracks selected by `/playout/next`; added `API_BASE`/`INTERNAL_API_SECRET`/`CROSSFADE_DURATION`/`EMERGENCY_MEDIA_DIR` to liquidsoap and `INTERNAL_API_SECRET`/`SEED_ON_START`/`SEED_MEDIA_DIR` + the `test-media` seed mount to the api. **`infra/.env.example`** updated with the new contract vars.

**Decisions**
- **DB drives selection (`request.dynamic` → `/playout/next`)** rather than a regenerated `.m3u`, so rotation rules live in one testable place. **Jingle cadence is computed in the API** (`/playout/next`), not via a Liquidsoap `rotate`/`switch` jingles source — this is what the Phase 2 unit test ("no immediate repeats, jingle cadence") targets and keeps the cadence DB-controlled. A single AutoDJ source therefore already interleaves jingles.
- **Now-playing is in-memory, not persisted** (no migration): a track change is cheap and is re-pushed by Liquidsoap on the next track, so a restart just shows empty metadata until the next `on_track`. (The spec explicitly only requires a migration *if* you persist it.)
- **Auth split**: the internal `/playout/next` + `/playout/metadata` use the shared `INTERNAL_API_SECRET` header (server-to-server), `/playout/status` uses the existing `tokenRequired` JWT, and `/playout/nowplaying` is public.
- **Normalization via `liq_amplify` annotation** (linear factor from Phase 1 `replaygain`) rather than `enable_replaygain_metadata()` re-analysis at play time — reuses the loudness we already computed at ingest, zero extra CPU on air.

**Gotchas (read before Phase 3)**
- **Liquidsoap `on_track` must be attached pre-crossfade.** Attaching the metadata hook to the post-`crossfade`/`fallback` source fired **only once** (per-track boundaries are smeared by the crossfade buffer). Attach it to the AutoDJ source right after `amplify` (before `crossfade`) — then it fires once per track as expected.
- **The metadata POST must run in `thread.run` with a one-shot `data` getter.** Running `http.post` directly in the `on_track` callback (and passing a constant string to `data`, which never signals end-of-body) hangs the callback queue after the first call — audio keeps playing (separate clock) but no further metadata posts fire. Fix: wrap in `thread.run(...)` and feed `data` a getter that yields the body once then `""`.
- **String interpolation can't nest quotes.** `"#{m["title"]}"` is a **parse error** in Liquidsoap; bind `title = m["title"]` first, then interpolate `#{title}`. Validate any `radio.liq` change with `liquidsoap --check` before restarting (the container restart-loops on a bad script).
- **`response.status_code` from `http.post` logs as `100`** (the interim `100-continue`) and `523` when the API is unreachable — both are cosmetic in our logs; the API still receives/processes every reachable POST (confirmed by `PlayHistory` + now-playing updates).
- **Liquidsoap needs read access to `MEDIA_DIR`.** It now mounts the `media` volume at `/var/media:ro`; `MEDIA_DIR` must match between api and liquidsoap so the absolute path in the `annotate:` URI resolves in both.
- **Host port 8001 shadowing (still applies).** A stray local `node server.js` will answer on `localhost:8001` instead of the container (you'll see `Cannot GET /api/v1/health`); stop it, then re-create the api container so Docker rebinds the published port.

**Run it**: `cd RadyoKlasik/infra && cp .env.example .env && docker compose up --build`. The api seeds a starter rotation on first boot; the stream plays AutoDJ immediately. `GET /playout/nowplaying` for live metadata, `POST /auth/generate_token` then `GET /api/v1/playout/status` for operator status.

---

## Phase 3 — Queue & request management

**Objective**: Reproduce the Virtual Studio **NEXT/queue** panel and the **Add** action: operators queue specific tracks to play next, reorder, remove, and skip; toggle autopilot.

**Scope / functionality**
- A Liquidsoap `request.queue` (or `request.equeue`) spliced ahead of AutoDJ in the fallback chain so queued items play before rotation resumes.
- API queue model mirrored in the DB (`QueueItem`: trackId, position, requestedBy, status) kept in sync with Liquidsoap.
- Endpoints:
  - `GET /api/v1/queue` → ordered upcoming items + the currently playing item.
  - `POST /api/v1/queue` → `{ trackId, position? }` pushes to Liquidsoap request queue.
  - `PATCH /api/v1/queue/reorder` → `{ orderedIds: [] }`.
  - `DELETE /api/v1/queue/:id` → remove a queued item.
  - `POST /api/v1/playout/skip` → skip current track.
  - `POST /api/v1/playout/autopilot` → `{ enabled: boolean }` (when off, only queued/live content plays; when empty + off the stream goes to **intentional off-air silence** — the emergency playlist is gated to automation only, see Phase 5 note).
- Real-time updates over WebSocket (`/ws/studio`) so the studio queue panel updates live.

**Inputs**
- `POST /api/v1/queue { trackId }`, `PATCH /api/v1/queue/reorder { orderedIds }`, `DELETE /api/v1/queue/:id`, `POST /api/v1/playout/skip`, `POST /api/v1/playout/autopilot { enabled }`.

**Outputs**
- `GET /api/v1/queue` → `{ nowPlaying: Track, items: [{ id, track, requestedBy, addedAt }] }`.
- WS event `queue:update` broadcast on any change.

**Key files**
- `RadyoKlasik/RadyoKlasikServer/controllers/queueController.js`
- `RadyoKlasik/RadyoKlasikServer/services/queueSync.js` (DB ↔ Liquidsoap reconciliation)
- `RadyoKlasik/RadyoKlasikServer/ws/studioSocket.js`
- `infra/liquidsoap/radio.liq` (add `request.queue` to fallback chain)

**Testing**
- Unit: reorder logic; queue→Liquidsoap command mapping.
- Integration: add 3 tracks → they play in order ahead of rotation; reorder reflected; skip advances; autopilot off + empty queue → failover policy holds; WS clients receive `queue:update`.
- Manual: drive the queue from a REST client and hear the order change live.

### Status / decisions / gotchas (Phase 3)

**Status: DONE.** All work is on the single plan branch `feature/self-hosted-radio`. The operator request queue is implemented end-to-end: a Liquidsoap request queue spliced ahead of AutoDJ, a DB-mirrored `QueueItem` model + migration kept in sync via `services/queueSync.js`, the queue/skip/autopilot endpoints, and live `queue:update` broadcasts over `/ws/studio`. Verified for real against the Docker Compose stack (live: queued items air in order ahead of rotation as `source=request`; reorder rebuilds the Liquidsoap queue; skip advances; autopilot-off + empty queue fails over to the emergency playlist with no dead air; a live WS client received `queue:update`). Tests: **65/65 passing** (Phase 2's 46 + 19 new).

**What landed**
- **`infra/liquidsoap/radio.liq`**: added `requests = request.queue(id="requests")` spliced ahead of AutoDJ — `program = fallback(track_sensitive=false, [requests, autodj])`, then crossfade, then `fallback(track_sensitive=false, [program, emergency])` + `mksafe`. Queued items are normalized (`amplify` w/ `liq_amplify`) and report now-playing via the same metadata hook. The icecast output got an explicit `id="radio_out"` so the API can skip the current track regardless of source (`radio_out.skip`).
- **Node endpoints**: `GET/POST /api/v1/queue`, `PATCH /api/v1/queue/reorder { orderedIds }`, `DELETE /api/v1/queue/:id` (`controllers/queueController.js`, `routes/queueRoutes.js`), plus `POST /api/v1/playout/skip` and `POST /api/v1/playout/autopilot { enabled }` (added to `playoutController` + `playoutRoutes`). All JWT-protected (`tokenRequired`). `GET /api/v1/queue` → `{ nowPlaying, items: [{ id, track, requestedBy, status, position, addedAt }] }`.
- **`models/queueItem.js` + `migrations/20260603000001-queue-items.js`**: `QueueItem(trackId, position, requestedBy, status[pending|playing|done|removed], liqRid)`. The DB owns ORDER (position); Liquidsoap holds the live pending queue. Registered + associated (belongsTo `Track`) in `models/index.js`.
- **`services/queueSync.js`** (DB ↔ Liquidsoap reconciliation): `pushItem` (append: `requests.push <annotate-uri>`), `reconcile` (remove/reorder: `requests.clear` + re-push pending in position order), `markStarted` (metadata hook flips a queued item → playing/done via the round-tripped `queue_item_id`), `skipCurrent` (`radio_out.skip`), `getState`/`broadcastUpdate`.
- **`services/playoutUri.js`**: extracted the shared `annotate:` URI builder (now takes `{ source, extra }`) so the playout controller and queueSync both use it without a circular dependency. Queued items carry `source="request"` + `queue_item_id`.
- **`services/autopilot.js`**: in-memory autopilot flag (default from `AUTOPILOT_DEFAULT`). When off, `GET /api/v1/playout/next` 404s so AutoDJ produces nothing — queued/live content still plays. `/playout/status` reports the real flag. The flag is also mirrored into Liquidsoap (`var.set autopilot_on`) so the emergency failover is gated to automation only — see the Phase 5 note for the silence-on-off policy.
- **`ws/studioSocket.js`** + **`server.js`**: a `ws` `WebSocketServer` mounted at `/ws/studio` (Express wrapped in an explicit `http.Server`). `broadcast("queue:update", state)` is called on every queue change and on each track boundary; inert (no-op) when no server/clients (so it's safe under jest/supertest). Added `ws` to deps (lockfile updated).
- **`infra/.env.example`**: documented `LIQUIDSOAP_QUEUE_ID`, `LIQUIDSOAP_OUTPUT_ID`, `AUTOPILOT_DEFAULT`.

**Decisions**
- **`request.queue`, not `request.equeue`**: the spec suggested `request.queue` *(or request.equeue)*, but `request.equeue` does **not exist in Liquidsoap 2.2.5** (`--check`: "this value has no method `equeue`"; it was deprecated/removed by 2.4). `request.queue` only registers `push`/`queue`/`skip` over telnet (no per-item remove). So the **DB is the source of truth for order** and the API rebuilds the Liquidsoap pending queue on remove/reorder via a registered custom `requests.clear` command (built on the source's script-level `set_queue` method) + re-push. Append is a fast-path single `push`.
- **`track_sensitive=false` for `[requests, autodj]`** (per the spec example). Combined with the crossfade above the fallback, a freshly-queued item takes over at the next track boundary (the current AutoDJ track finishes, then the queue plays in order), then rotation resumes when the queue empties.
- **Source label is fixed per on_track hook, not via annotation.** The `source` annotation key does **not** round-trip through Liquidsoap (Phase 2 never noticed because AutoDJ's default was already "autodj"). So `make_on_track("autodj")` / `make_on_track("request")` fix the source per source; the custom `queue_item_id` annotate key **does** round-trip and lets the metadata hook mark the exact `QueueItem` as aired (→ `PlayHistory.source = "request"`).
- **Autopilot enforced in the API** (`/playout/next` 404s when off) rather than via a Liquidsoap switch — keeps the policy in one testable place. (Phase 5 update: the flag is *also* pushed into Liquidsoap as `autopilot_on` to gate the emergency bed, so autopilot-off now means real silence, not the emergency playlist.)
- **Queue state is broadcast, not just stored**: the metadata hook also drives `queue:update` so the studio NEXT panel reflects items leaving the queue as they air.

**Gotchas (read before Phase 4)**
- **`request.equeue` is gone in 2.2.5** — use `request.queue` + `set_queue`-backed custom commands (above) for editability.
- **AutoDJ's skip command is `autodj.flush_and_skip`, not `autodj.skip`** (request.dynamic only registers `flush_and_skip`). The Phase 2 `liquidsoapClient` unit test passes `autodj.skip` against a *mock* telnet, so it doesn't catch this. Phase 3's skip uses the **output** source instead (`radio_out.skip`), which robustly skips whatever is on air. If you need to skip a specific source, prefer `radio_out.skip` or `requests.skip`.
- **Queued items air FAST in the dev stack** (18s test clips + `track_sensitive=false`): a queued item often flips to `playing` (and leaves the pending list) within a second or two of being added, so live "add 3 then read back 3 pending" is racy. The deterministic ordering/reorder assertions live in the jest integration suite (Liquidsoap client mocked); the live verification confirms the *behavior* (order ahead of rotation, reorder rebuilds the LS queue, skip advances).
- **`reconcile` (clear + re-push) reassigns RIDs**; the already-prefetched head request (in Liquidsoap's primary queue) can still play before a reorder takes full effect. Acceptable for a queue panel; the DB stays authoritative.
- **`source` annotation doesn't round-trip** (see decision) — never rely on annotate `source` server-side; fix it per on_track hook.
- **Tests still run in the Node 20 container on the compose network.** New deps mean the **api image must be rebuilt** before the canonical test run (the run mounts host source but reuses the image's `node_modules`, so `ws` must be baked in): `docker compose up -d --build api` first. Baseline is now **65/65**.
- **Host port 8001 shadowing (still applies).** A stray local `node server.js` shadows the container; stop it and recreate the api container.

**Run it**: `cd RadyoKlasik/infra && cp .env.example .env && docker compose up --build`. `POST /auth/generate_token` for a JWT, then `POST /api/v1/queue { trackId }` to enqueue, `PATCH /api/v1/queue/reorder`, `DELETE /api/v1/queue/:id`, `POST /api/v1/playout/skip`, `POST /api/v1/playout/autopilot { enabled }`; subscribe to `ws://<api>/ws/studio` for `queue:update`.

---

## Phase 4 — Live DJ: Virtual Studio engine (WebRTC mic over music)

> The most important phase. Reproduce RadioJar's Virtual Studio audio behavior: a DJ talks over the music live; music **ducks** under voice; the live source can **take over** the stream; if the DJ disconnects, **AutoDJ resumes with no dead air**.

**Objective**: Browser microphone → server → mixed into the live Icecast stream, with voice-activated ducking and seamless live/auto handoff.

**Scope / functionality**
- **Ingest path**: Studio browser captures mic via `getUserMedia`, encodes Opus, sends to a Node **WebRTC/WHIP ingest** (or WebSocket PCM/Opus fallback). Node bridges audio to Liquidsoap `input.harbor` (Icecast SOURCE protocol) via ffmpeg, OR Liquidsoap consumes an SRT/WHIP input directly. Recommended v1: browser → WS (Opus) → Node → ffmpeg → `input.harbor` mount `/live`.
- **Live takeover**: `fallback(track_sensitive=false, [ input.harbor("/live"), queue, autodj, emergency ])`. When `/live` is active it overrides AutoDJ with a crossfade; on disconnect, fallback returns to queue/AutoDJ.
- **Voice-over ducking** (talk over music, not replace it): when DJ is in "voice-over" mode, the AutoDJ/music source continues but is **amplified down** while the mic is active. Implement side-chain ducking in Liquidsoap (`amplify` driven by a mic level/RMS gate) so music dips to a configurable level (per-DJ preference) under voice and rises when silent — exactly RadioJar's auto compressor behavior.
- **Modes**: (a) full live takeover (mic replaces music), (b) voice-over (mic + ducked music), toggled in the studio (`Autofeed ON/OFF` in the screenshot).
- **Monitoring**: studio plays the current air feed (with `Deck Out`/`Listen` toggle), shows the live waveform + remaining time of current track (screenshot), `Autoplay` toggle, output volume.
- **Per-DJ mic preferences**: input device, input gain, silence threshold, voice-over duck level, timeout — stored on `User.micPreferencesJson` (from Phase 1) and applied at connect.
- **Resilience**: if the studio WS/WebRTC drops, Liquidsoap fails back to AutoDJ within a configurable timeout; the DJ can reconnect and resume.

**Inputs**
- WS/WebRTC ingest stream from the studio (Opus frames) + control messages `{ mode: "live"|"voiceover", duckLevel, micGain }`.
- `POST /api/v1/studio/session/start` / `stop` → reserves the `/live` mount, returns ingest credentials/endpoint.

**Outputs**
- Live audio mixed into Icecast `/stream`; `GET /playout/nowplaying` shows the live show metadata (DJ/show name) while live.
- WS `studio:state` events (`onAir`, `mode`, `levels`).

**Key files**
- `RadyoKlasik/RadyoKlasikServer/ws/ingest.js` (WebRTC/WS audio ingest → ffmpeg → harbor)
- `RadyoKlasik/RadyoKlasikServer/services/liveSession.js`
- `infra/liquidsoap/radio.liq` (`input.harbor`, ducking, live fallback)
- Studio client audio module (Phase 5 UI) — `src/app/studio/audio/*`

**Testing**
- Unit: ducking gain function; session state machine (idle→live→voiceover→idle); fallback timeout config.
- Integration: connect a synthetic Opus source → `/live` overrides AutoDJ within crossfade window; disconnect → AutoDJ resumes < timeout with no dead air; voice-over mode ducks music to target dB then restores; nowplaying reflects live show.
- Manual acceptance: talk into the mic on the studio page, hear music duck under voice and restore; switch to full-live and back; pull the network and confirm AutoDJ saves the air.

### Status / decisions / gotchas (Phase 4)

**Status: DONE (engine + ingest + control plane).** All work is on the single
plan branch `feature/self-hosted-radio`. The live DJ pipeline is implemented
end-to-end: browser-style Opus over WS → Node ffmpeg → Liquidsoap
`input.harbor` "/live", spliced into the air via `smooth_add` with voice-over
ducking + full-takeover, a `liveSession` state machine + `/api/v1/studio/*`
endpoints, per-DJ mic prefs applied at connect, live now-playing, `studio:state`
events over the EXISTING `/ws/studio`, and resilient auto-failback to AutoDJ on
disconnect. Verified for real against the Docker Compose stack. Tests: **92/92
passing** (Phase 3's 65 + 27 new: `liveSession` unit + `studio.integration`).
The studio *UI* (mic capture, monitor/LISTEN, waveform, Autofeed toggle) is
Phase 5.

**What landed**
- **`infra/liquidsoap/radio.liq`** (Phase 4 additions): an `input.harbor`
  (`id="live"`, mount `/live`, dedicated SOURCE password, `timeout`, `buffer=2.`)
  on a port that lives on the private `radyonet` only (NOT published to the
  host). Three telnet-settable `interactive.float`s drive the live behavior with
  no script reload: `live_music_gain` (master music gain — 1.0 voice-over/idle,
  **0.0 full takeover**), `live_duck` (the `smooth_add` `p` = voice-over duck
  level), `live_mic_gain` (per-DJ input gain on the mic). The air is
  `radio = smooth_add(duration=live_fade, p={live_duck()}, normal=music, special=live)`
  where `music = amplify({live_music_gain()}, fallback([program, emergency]))`.
  `smooth_add` is the talkover operator: it auto-ducks `normal` to `p` while the
  mic (`special`) has audio and restores it when silent — RadioJar's auto
  compressor behavior. The harbor `on_connect`/`on_disconnect` POST to
  `/api/v1/playout/harbor` (the authoritative "audio is flowing" signal), and
  `on_disconnect` **resets `live_music_gain` to 1.0 in-process** so a dropped
  studio never leaves dead air, even mid full-takeover. `rms(id="live_rms")` +
  a registered `studio.level` telnet command expose the mic RMS (0..1) for
  metering.
- **`ws/ingest.js`** (NEW transport): a `ws` server at `/ws/ingest` (`noServer`
  + path-scoped upgrade) that authenticates the studio JWT (`?token=`) + the
  session reservation (`?session=`), spawns ffmpeg (`pipe:0` → MP3 →
  `icecast://…@liquidsoap:<harbor>/live`), pipes binary WS frames to ffmpeg
  stdin, and applies JSON control frames (`{ mode, duckLevel, micGain }`) to the
  session.
- **`services/liveSession.js`**: the idle→live→voiceover→idle state machine +
  Liquidsoap control plane. Pure helpers (`transition`, `duckGain`,
  `normalizePrefs`, `modeVars`) are unit-tested; the stateful singleton reserves
  the mount, loads `User.micPreferencesJson`, pushes `var.set` for the mode,
  drives live now-playing, schedules the configurable auto-failback, and
  broadcasts `studio:state`.
- **`controllers/studioController.js` + `routes/studioRoutes.js`**:
  `POST /api/v1/studio/session/start` (returns `{ sessionId, mode, ingest:{ path,
  mount, query:{session} } }`), `/session/stop`, `/session/mode`, `GET /session`
  (JWT-protected).
- **`controllers/playoutController.js`**: new internal `POST /api/v1/playout/harbor`
  ({event:"connect"|"disconnect"}); the metadata hook now **holds public
  now-playing on the live show while on air** (so an autodj/request `on_track`
  underneath can't clobber it) while stashing the music-bed track as a shadow,
  and `services/nowPlaying.js` gained `setShadow`/`promoteShadow` so a live drop
  restores the underlying AutoDJ track instantly.
- **`ws/studioSocket.js`**: refactored to `noServer` + a path-scoped upgrade
  listener (non-destructive for other paths) so `/ws/studio` and `/ws/ingest`
  coexist on one HTTP server; REUSED for the new `studio:state` events (no second
  state channel). `server.js` wires both.
- **`infra/docker-compose.yml` + `.env.example`**: `LIVE_HARBOR_*`,
  `LIVE_FALLBACK_TIMEOUT_MS`, `LIVE_DUCK_LEVEL`, `LIVE_SILENCE_THRESHOLD`,
  `LIVE_FADE_DURATION`. The harbor port is `expose`d on `radyonet` only.

**Live verification (against the Docker Compose stack)**
- Synthetic Opus (ffmpeg sine → libopus/ogg) streamed into `/ws/ingest` → the
  container's ingest ffmpeg connected as a SOURCE (`live.status: source client
  connected`); `studio.level` metered ≈ `0.059` (above the 0.05 duck threshold),
  buffer filled to ~1.9s — so voice-over ducking engages.
- Voice-over kept `live_music_gain = 1.0`; a WS control frame `{mode:"live"}`
  switched to full takeover → `live_music_gain = 0.0`.
- Dropping the studio → harbor `on_disconnect` reset `live_music_gain` to `1.0`
  instantly; `GET /stream` stayed `200 audio/mpeg` (no dead air); the API failed
  back to idle after the 8 s window. Now-playing reflected the live show
  (`title`/`artist` = show/DJ) while on air.

**Decisions**
- **`smooth_add` for voice-over, master-gain cut for full takeover.** Liquidsoap
  2.2.5's `smooth_add(normal, special, p)` IS the talkover/auto-duck operator
  (it tracks the special's volume and fades the normal to `p`). Full takeover
  ("mic replaces music") can't be `p=0` alone (music would return during mic
  silence), so a separate master `amplify({live_music_gain()})` gates the music
  to 0 for takeover. Single consumption of the `live` source (one `smooth_add`)
  avoids the clock/double-pull pitfalls of feeding a harbor into two operators.
- **Ingest transport = browser→WS Opus→Node ffmpeg→harbor (the plan's
  recommended v1)** rather than in-Liquidsoap WHIP/SRT — keeps the browser
  contract simple and reuses the existing `ws` dependency (no new deps, so the
  api image only needs a rebuild to bake the new *source*, not new modules).
- **Failback is belt-and-suspenders.** The harbor `on_disconnect` restores the
  music gain locally (instant, API-independent); the API additionally schedules
  a `LIVE_FALLBACK_TIMEOUT_MS` teardown to idle and promotes the shadow
  now-playing. `smooth_add`'s `normal=music` (emergency-backed) means the air is
  never silent regardless.
- **Now-playing while live is API-owned**, not driven by a live `on_track` (a
  mic has no track marks): `liveSession` sets it on harbor-connect and the
  metadata hook is suppressed-but-shadowed during the broadcast.

**Gotchas (read before Phase 5)**
- **`null` is a function in Liquidsoap** — `amplify(override=null, …)` fails
  `--check`; use `override=null()`. **`smooth_add` has no `id=` argument.** Probe
  unknown operator signatures with `docker exec … liquidsoap -h <op>` and always
  `liquidsoap --check` before restart (the container restart-loops on a bad
  script).
- **Interactive vars are set over telnet as `var.set <name> = <value>`** (read
  with `var.get`, list with `var.list`). The API formats floats to 4 dp.
- **The harbor port stays on `radyonet`** (not host-published); the api reaches
  `liquidsoap:8005` for the ingest ffmpeg. `LIVE_HARBOR_PASSWORD` is a required
  env (`:?`) — add it to `infra/.env` (dev value `dev-live-source`) or compose
  up fails.
- **`/ws/studio` + `/ws/ingest` coexist only because both use `noServer` +
  path-scoped, non-destructive upgrade listeners.** A `WebSocketServer({server,
  path})` aborts non-matching upgrades, which would break the second socket —
  don't revert to that form.
- **Live now-playing reverts to AutoDJ at the next track boundary** if no music
  metadata was captured during a very short session (the shadow is empty); in
  practice an autodj `on_track` fires within a track length and populates it. The
  deterministic shadow-promotion is covered by the jest integration suite.
- **Tests still run in the Node 20 container on the compose network.** No new npm
  deps were added, but the api image must be rebuilt (`docker compose up -d
  --build api`) before live verification because the running container uses baked
  source (not the host mount the test run uses). Baseline is now **92/92**.

**Run it**: `cd RadyoKlasik/infra && cp .env.example .env && docker compose up
--build`. `POST /auth/generate_token` → JWT, then `POST /api/v1/studio/session/start`
→ open `ws://<api>/ws/ingest?token=<jwt>&session=<id>` and stream Opus frames
(send `{mode:"live"|"voiceover", duckLevel, micGain}` JSON frames to control);
subscribe to `ws://<api>/ws/studio` for `studio:state`.

---

## Phase 5 — DJ host dashboard / panel (Next.js)

> Build the operator UI matching the provided screenshots: (a) **General Dashboard**, (b) **Media Library / Upload**, (c) **Virtual Studio**. This phase wires the UIs to Phases 1–4 + 6.

**Objective**: A polished, authenticated DJ/admin web app reproducing the RadioJar operator experience.

**Scope / functionality** (a separate Next.js app `radyo-klasik-studio`, or `/studio` routes in the existing web app — recommend separate app for auth isolation)
- **Auth & roles**: login, JWT with `role`, route guards (`admin` sees everything; `dj` sees studio + library + own shows; `guest` time-boxed studio access).
- **General Dashboard** (screenshot 1): online listeners + countries (live from Phase 6), world map heat, average connections, average listening time, **last played tracks**, **broadcast link settings** (host/port/mount/credentials surfaced read-only), today/yesterday comparison.
- **Media Library / Upload** (screenshot 6): paginated table (artist/title/album/duration/tags), type filters (All/Songs/Jingles/Commercials), artists/albums/playlists/tags counts, total size, search, bulk select → edit/delete/tag/playlist, **Upload tracks** modal with drag-drop + progress, artwork management. Backed by Phase 1.
- **Virtual Studio** (screenshot 4) — the centerpiece:
  - Top bar: ON AIR indicator + current time, **Autofeed ON/OFF**, Lobby/Facebook toggles (stub the social ones), settings gear, **LISTEN** monitor toggle.
  - Now-playing card: artwork, title/artist, **live waveform** + elapsed/remaining, transport (play/pause/next).
  - Center controls: **Autoplay** toggle, **Deck Out**, output volume slider, **mic on/off** button.
  - Left: **Stations library** browser with tabs (All/Songs/Jingles/Commercials), **search**, **+Add** to queue, per-row "add to queue" / "play next".
  - Right: **queue panel** (NEXT + upcoming) with drag-reorder, remove, source badges (USER/BREAK), backed by Phase 3 + live WS updates.
- **Analytics page** (screenshot 2,3,5): Listeners, Track reports, Monthly tracks tabs; charts (sessions, listening minutes, GB, device, regional map, hourly table); period selector; export. Backed by Phase 6.
- **Scheduling & DJ management** pages — UI shells here, logic in Phase 7.

**Inputs/Outputs**: consumes all `/api/v1/*` endpoints from Phases 1–4 & 6; subscribes to `/ws/studio` for queue + studio state.

**Key files**
- `radyo-klasik-studio/` (new Next.js app) or `radyo-klasik-web/src/app/studio/*`
- Components: `StudioPlayer`, `Waveform`, `LibraryBrowser`, `QueuePanel`, `TransportControls`, `MicControl`, `DashboardStats`, `AnalyticsCharts`.

**Testing**
- Unit/component: queue drag-reorder calls correct API; mic toggle drives studio session; library filters/search; auth guards redirect by role.
- Integration (Playwright): login → upload track → it appears in library → add to queue → see it in NEXT panel → skip → nowplaying updates; go on air → ON AIR indicator lights.
- Manual acceptance: side-by-side with the screenshots, confirm each control exists and works.

### Status / decisions / gotchas (Phase 5)

**Status: DONE (operator UI).** All work is on the single plan branch
`feature/self-hosted-radio` in a **new separate Next.js app
`RadyoKlasik/radyo-klasik-studio/`** (the recommended auth-isolated app, kept out
of the public listener bundle). The three screenshots are reproduced: General
Dashboard, Media Library / Upload, and the Virtual Studio centerpiece; Analytics
and Scheduling/DJ-management are UI shells (Phase 6/7). Built across the three
suggested windows (A scaffold+auth → B library → C studio), each committed +
pushed separately. **Component/unit tests: 34/34 (Vitest)**, production `next
build` green, backend API tests **94/94 (Jest in the Node 20 API container)**,
and a full **live end-to-end** through the app's own proxy against
the Docker stack (login → library → add to queue → queue reflects → skip →
nowplaying → studio session start/stop, plus `/ws/studio` greeting + role guard
401).

**What landed**
- **App**: Next.js **14.2.35** (App Router) + TypeScript + Tailwind. `npm run
  dev` on **:3001**. REST/auth/media are **proxied via Next rewrites**
  (`next.config.mjs`, `STUDIO_API_URL`) so the browser is same-origin (no CORS);
  WebSockets connect **directly** via `NEXT_PUBLIC_WS_URL` (WS upgrades aren't
  proxied). `.env.example` is the env contract; README documents per-page APIs.
- **Auth & roles** (`src/lib/{auth,token,permissions}.ts(x)`): shared-secret →
  `POST /auth/generate_token` → JWT in `localStorage`; role stored client-side
  (see decision); `SectionGuard` + role-filtered sidebar enforce admin/dj/guest.
- **API client** (`src/lib/api.ts`): typed wrappers for all Phase 1–4 endpoints;
  `XMLHttpRequest` upload with progress; 401 clears auth.
- **Dashboard** (`DashboardStats`): live `playout/status` + `nowplaying`
  (listeners/source/uptime/now-playing), **read-only broadcast link settings**
  card (password masked), listener-map + last-played stubbed for Phase 6.
- **Media Library** (`library/*`): paginated table (artwork/title/artist/album/
  duration/type/tags), type filter sidebar w/ live counts, debounced search, tag
  filter, total size, sortable columns, bulk tag/delete, per-row edit/delete,
  drag-drop **UploadModal** (multi-file, per-file progress, dedupe/error states).
- **Virtual Studio** (`studio/*`): `StudioConsole` (ON AIR + clock top bar,
  Lobby/Facebook stubs, WS-status badge, 3-col layout) driven by
  `useStudioRealtime` (initial GETs + `/ws/studio` `queue:update`/`studio:state`
  + polled status). `StudioPlayer`+`Waveform` (now-playing + `/tracks/:id/
  waveform` peaks + elapsed/remaining), `LibraryBrowser` (+Add / play-next),
  `QueuePanel` (HTML5 drag-reorder → `PATCH /queue/reorder`, remove, USER/BREAK
  badges, live), `TransportControls` (skip + Autoplay/autopilot), `Monitor`
  (LISTEN/Deck Out/volume on the public stream), `MicControl` (mic on/off →
  `studio/session/start` + `getUserMedia` + `/ws/ingest` MediaRecorder Opus;
  Autofeed = voiceover↔live; mic-gain/duck control frames; level meter).
- **Analytics** (`AnalyticsCharts`) + **Scheduling/DJ** pages = labelled shells.

**Decisions**
- **Separate app, not `/studio` routes in `radyo-klasik-web`** (per the plan's
  recommendation) for auth isolation + a small listener bundle. It lives **inside
  the `RadyoKlasik/` repo** so it rides the same `feature/self-hosted-radio`
  branch and ledger (rather than the listener repo's branch).
- **Roles are client-side for now.** `generate_token` issues a JWT with an
  **empty payload (no role claim)** — real role-based backend auth is Phase 7. So
  the login screen picks a role and `permissions.ts` guards routes client-side.
  When Phase 7 adds a `role` claim, read it from the JWT instead of the picker.
- **Next rewrites for REST, direct WS.** REST/media are proxied so the browser
  is same-origin; WS can't be proxied by rewrites so it uses `NEXT_PUBLIC_WS_URL`.
  **Caveat (fixed):** Next's rewrite proxy **forwards the browser `Origin`
  header** to the backend, so the backend CORS allowlist must include the studio
  origin — otherwise `cors()` throws and every proxied request 500s (the login
  POST returned a 148-byte Express error page). `app.js` now allows
  `http://localhost:3001/3000` + `https://studio.radyoklasik.online` (and an
  `EXTRA_CORS_ORIGINS` env), and adds `PATCH`/`OPTIONS` to the allowed methods.
- **Bumped Next 14.2.5 → 14.2.35** (the `next-14` patched dist-tag) to clear the
  known 14.2.5 security advisory while staying on the requested Next 14 line.
- **Mic ingest = `MediaRecorder` (webm/ogg Opus) → binary WS frames**, matching
  the Phase 4 `ws/ingest.js` contract (ffmpeg auto-probes the container). Control
  frames `{ mode, duckLevel, micGain }` go over the same socket.
- **Vitest + Testing Library** (not Jest) — lighter for a TS/Next app. Mock
  `@/lib/api` and `@/lib/mic` for component tests.
- **Autopilot OFF now means real off-air silence** (changed during Phase 5
  studio testing, by operator request). Originally the Liquidsoap chain always
  fell through to the bundled emergency playlist, so toggling Autoplay off in
  the studio kept audio playing (the test tones) instead of going silent — and
  because emergency has no `on_track` hook, now-playing *froze*, making it look
  like skip/playout was stuck. **Fix:** `radio.liq` gained an
  `autopilot_on = interactive.bool` that gates the emergency source via a
  single-predicate `switch` (`emergency_gate`). The API mirrors the flag over
  telnet (`liquidsoapClient.setVar` → `var.set autopilot_on = …`) on every
  toggle (`playoutController.autopilot`) and on boot with retries
  (`autopilot.syncToLiquidsoapWithRetry` from `server.js`). Net behavior:
  emergency is an **automation-only** safety net (covers API/library gaps while
  autopilot is ON); with autopilot OFF + empty queue + no live mic the chain is
  fallible and `mksafe` streams blank. **Verified** with `ffmpeg volumedetect`:
  OFF ⇒ `-91 dB` (digital silence), ON ⇒ real audio (~-30 dB mean); `radio_out.skip`
  still advances on any source. (Skip was *not* broken — short test clips +
  frozen emergency metadata made it merely look so.)
- **Studio deck clears on real dead air.** With autopilot off the now-playing
  cache would otherwise stay frozen on the last track (no `on_track` fires when
  the chain goes to mksafe blank), leaving a stale song on the deck after a
  skip. Added a `blank.detect(id="dead_air")` on the **pre-gain** music bed
  (so a full-takeover `music_gain=0` is *not* mistaken for silence;
  `threshold=-60 dB`, `max_blank=2.5s` only trips on the true digital-zero
  blank). It POSTs `{silent}` to a new internal `POST /api/v1/playout/airstate`
  (`on_blank`→true, `on_noise`→false). The API sets a `silent` flag in
  `services/nowPlaying.js` — `get()` returns null while silent (deck/public
  player empty) but **keeps** the cached track so `on_noise` can restore it
  (a brief quiet passage can't permanently blank the deck); a real `set()`/track
  change clears the flag. `airstate` is **ignored while a live DJ is on air**
  (the public now-playing then reflects the live show, not the muted bed) and
  broadcasts `queue:update` so the studio deck empties immediately rather than
  waiting for the 5 s status poll. Frontend: `StudioConsole` now trusts the
  WS-pushed `queue.nowPlaying` once loaded (a null = empty deck) instead of
  falling back to the stale polled status, and `StudioPlayer` shows an
  `OFF AIR · SILENT` badge. **Verified**: skip with autopilot off + empty queue
  ⇒ `/playout/nowplaying` and `queue.nowPlaying` both go null within ~3 s;
  re-enabling autopilot repopulates them.
- **Live talk-over latency — Phase A (timing-tightening).** A DJ can't *react*
  to a monitor and land a word on an exact beat over a networked mic chain — the
  error equals (monitor delay + mic delay), so you can only *anticipate* against
  a low-latency monitor with a small, **constant** mic delay. The studio LISTEN
  is the public Icecast stream (5–15 s buffered) — the worst feed to cue against.
  Phase A reduces & stabilizes the **mic-to-air** path so anticipation is
  learnable: harbor prebuffer `2.0 → 0.5 s` (new `LIVE_HARBOR_BUFFER` env, the
  dominant knob), `MediaRecorder` timeslice `250 → 120 ms`, and ffmpeg ingest
  low-latency flags (`-flags low_delay`, libmp3lame `-reservoir 0`,
  `-flush_packets 1`) — budget drops from ~3 s to ~0.8–1.2 s. UI: a **cue
  marker** on the deck waveform (amber line at `progress + air_latency/duration`,
  `NEXT_PUBLIC_AIR_LATENCY_MS`, default 900) shows where a word spoken *now*
  lands, the Monitor is relabelled "confidence check, delayed — don't cue from
  it," and `StudioPlayer` shows the mic→air estimate. Verified: Liquidsoap
  parses with the new buffer, a live harbor source still connects/mixes/fails
  back cleanly at 0.5 s, studio typechecks. **Trade-off:** lower buffer = tighter
  timing but less jitter tolerance (raise `LIVE_HARBOR_BUFFER` if the mic
  stutters). **Phase B (deferred):** a WebRTC monitor return (~150–300 ms) for
  true beat-by-ear monitoring — needs a WebRTC gateway beside Liquidsoap.
- **Audit fix after Phase A:** `MicControl` now sends its first
  `{ mode, duckLevel, micGain }` control frame only from the ingest WebSocket
  `onOpen` callback (previously it could be dropped before the socket opened).
  If `getUserMedia` or ingest startup fails after `studio/session/start`, the UI
  now calls `studio/session/stop` to release the reserved live session instead
  of leaving the backend stuck in an active-but-not-on-air state. Tests cover
  both regressions.

**Gotchas (read before Phase 6/8)**
- **Node 25 + jsdom localStorage clash.** Node 25's experimental Web Storage
  collides with jsdom (`Cannot initialize local storage without a
  --localstorage-file path`). Fixed by installing a deterministic in-memory
  `localStorage` in `vitest.setup.ts` (version-independent — no
  `--no-experimental-webstorage` flag needed).
- **Dev-server file-watcher EMFILE — can be FATAL.** `next dev` spams
  `Watchpack Error: EMFILE: too many open files, watch` from the macOS
  kqueue/FSEvents watcher limit (independent of `ulimit -n`, which can be 1M and
  still hit it). When it storms at startup it can stop Next enumerating
  `src/app` entirely → **every route 404s** (only `/_not-found` compiles). Fix:
  use **polling watchers** — the `dev` script now sets
  `WATCHPACK_POLLING=true CHOKIDAR_USEPOLLING=true`. If you still see it, clear
  `.next` and restart. (Earlier note called this "non-fatal"; it is not.)
- **Host port 8001 shadowing still applies** to anything the studio proxies to:
  a stray local `node server.js` answers instead of the container. Verify the
  API via `docker exec radyoklasik-api-1 curl -fsS localhost:8001/api/v1/health`.
- **`/stream` GET is an infinite body** — never `curl` it without `--max-time`
  (the Monitor uses an `<audio>` element, so this only bites manual testing).
- **Phase 6 endpoints don't exist yet**: Dashboard listener-map/last-played and
  the whole Analytics page are placeholders; wire them when Phase 6 lands. The
  Dashboard `broadcast link` host/port are display-only env values
  (`NEXT_PUBLIC_BROADCAST_*`) — point them at the real harbor/relay in deploy.
- **Deploy contract**: set `STUDIO_API_URL=https://api.radyoklasik.online` and
  `NEXT_PUBLIC_WS_URL=wss://api.radyoklasik.online`; the harbor used for external
  encoders isn't host-published (Phase 4), so the broadcast card is informational
  until/unless a public SOURCE relay is added (Phase 9).

**Run it**: `cd RadyoKlasik/radyo-klasik-studio && cp .env.example .env.local &&
npm install && npm run dev` → http://localhost:3001 (needs the Docker stack up).
Log in with `dev-shared`. `npm test` for the component/unit suite; `npm run
build` to typecheck/produce the production build.

---

## Phase 6 — Analytics & reporting

**Objective**: Reproduce RadioJar's analytics (screenshots 2,3,5): listeners over time, total sessions, listening minutes/hours, GBs, **regional** (country) stats with map, **hourly** stats, **device** stats, **track reports**, **monthly tracks**, with period selection and export.

**Scope / functionality**
- **Collector**: poll Icecast `admin/stats` (or `status-json.xsl`) for live listener count + per-connection data; capture connect/disconnect events (Icecast access log tailing or mount stats) to build **sessions** with duration, bytes, IP → **GeoIP** (MaxMind GeoLite2) for country, **User-Agent** parsing for device (iPhone/Android/iPad/Desktop, matching screenshot 5).
- **Storage**: `ListenerSession` (id, mount, ip, country, device, startedAt, endedAt, durationSec, bytes), aggregated rollups (`hourly`, `daily`) for fast queries.
- **Track reports**: from `PlayHistory` (Phase 2) — most played, by period, monthly.
- Endpoints:
  - `GET /api/v1/analytics/listeners?period=today|yesterday|7d|30d` → time series + KPIs (avg sessions/hour, total sessions, avg listening minutes, total listening hours, total GB).
  - `GET /api/v1/analytics/regional?period=` → `[{ country, sessions, uniqueIps, tlh, pct }]`.
  - `GET /api/v1/analytics/hourly?period=` → per-hour rows.
  - `GET /api/v1/analytics/devices?period=` → `[{ device, sessions, avgMinutes, pct }]`.
  - `GET /api/v1/analytics/tracks?period=` and `.../tracks/monthly`.
  - `GET /api/v1/analytics/export?type=&period=&format=csv`.

**Inputs**: period query params; internal Icecast stats credentials.

**Outputs**: JSON series + KPI objects feeding the dashboard/analytics charts; CSV export.

**Key files**
- `RadyoKlasik/RadyoKlasikServer/services/icecastStats.js` (poller)
- `RadyoKlasik/RadyoKlasikServer/services/geoip.js`, `userAgent.js`
- `RadyoKlasik/RadyoKlasikServer/models/listenerSession.js` + rollup models/migrations
- `RadyoKlasik/RadyoKlasikServer/controllers/analyticsController.js`
- `RadyoKlasik/RadyoKlasikServer/jobs/aggregateAnalytics.js` (cron)

**Testing**
- Unit: UA→device classification; GeoIP lookup; session duration math; rollup aggregation.
- Integration: feed synthetic Icecast stats + access log → sessions created; regional/hourly/device endpoints return correct aggregates; export produces valid CSV.
- Manual: generate a few listeners, confirm online count + country map + device split look right.

---

### Status / decisions / gotchas (Phase 6)

**Status: DONE.** Collector, storage, endpoints, Analytics page and live
Dashboard cards. Backend tests 147/147 (incl. `__tests__/analytics.test.js`).

- **Icecast 2.4.4 has no X-Forwarded-For support** (verified: no such config
  key in the binary), so behind Caddy every listener's IP is Caddy's. Sessions
  therefore come from **Caddy's JSON access log** for the stream site
  (`/var/log/caddy/stream-access.log`, shared `caddylogs` volume, read by the
  API) — real client IP, UA, bytes — written when the listener disconnects.
  Direct (non-proxied) listeners are tracked live from Icecast
  `admin/listclients`; clients whose IP is Caddy's (`STREAM_PROXY_IP`, fixed at
  `172.28.0.10` on a fixed `172.28.0.0/24` radyonet subnet) are skipped there
  so nothing is double counted.
- **Caddy logs `duration: 0` for proxied streams**, so session length is
  derived from bytes: `(size − 64 KiB Icecast burst) / (kbps·1000/8)`
  (`STREAM_BITRATE_KBPS`, default 128). Sub-5 s requests are ignored (probes).
- A **per-minute `ListenerSnapshots`** row (Icecast listener count) drives
  listeners-over-time, peak/avg and listening hours — so long sessions count
  before they end.
- IPs are stored only as a **salted SHA-256** (`ANALYTICS_IP_SALT`, falls back
  to `SECRET_KEY`) for unique counts. Country via **geoip-lite 2.0.3** (bundled
  GeoLite2, no licence key; lazy-loaded; `GEOIP_ENABLED=false` disables; adds
  ~115 MB to the image and some RAM). Retention: `ANALYTICS_RETENTION_DAYS`
  (400). Behind Cloudflare/CDN add Caddy `trusted_proxies` so `client_ip` is
  the listener.
- Endpoints `/api/v1/analytics/{live,listeners,regional,hourly,devices,tracks,
  tracks/monthly,export}`; periods today/yesterday/7d/30d/YYYY-MM in the
  station timezone. `live` is admin+DJ (dashboard); the rest admin-only.
- Local test of the proxied path without TLS: `curl -H "Host: stream.localhost"
  http://localhost/stream`.

---

## Phase 7 — Scheduling, autopilot & DJ management

**Objective**: Reproduce RadioJar's autopilots/schedules/breaks + **DJ & shows management** (drag-and-drop scheduling, access control, per-DJ preferences, collaborative shows, show/episode profiles).

**Scope / functionality**
- **Scheduler**: time-based playlist/show scheduling. `ScheduleSlot` (showId or playlistId, dayOfWeek/RRULE, startTime, endTime, priority). A scheduler service computes the active source and instructs Liquidsoap (`switch` predicates by time, or API-driven rotation swap).
- **Breaks/jingles automation**: configurable cadence + scheduled breaks; commercials rotation.
- **Shows & episodes**: `Show` (title, tagline, logo, cover), `Episode`; assign DJs to shows; show profile editing (matches DJ Management features).
- **DJ management**: create users with roles; **access control** so a DJ can only go live during their scheduled slot or with a granted window (guest one-time tokens); per-DJ mic preferences (used in Phase 4).
- **Autopilot policy**: when no live show and autopilot on → AutoDJ; scheduled playlist overrides default rotation during its window.
- Endpoints: `CRUD /api/v1/shows`, `/api/v1/schedule`, `/api/v1/users` (admin), `POST /api/v1/users/:id/guest-token`.

**Inputs**: schedule CRUD payloads (RRULE-based), show/episode payloads (multipart for logo/cover), user CRUD.

**Outputs**: active-schedule resolution feeding playout; DJ access decisions enforced at studio session start (Phase 4 checks schedule).

**Key files**
- `RadyoKlasik/RadyoKlasikServer/controllers/{showController,scheduleController,userController}.js`
- `RadyoKlasik/RadyoKlasikServer/services/scheduler.js`
- `infra/liquidsoap/radio.liq` (time-based `switch`)
- Studio UI: calendar/drag-drop scheduling pages (Phase 5 shells filled in).

**Testing**
- Unit: RRULE expansion; active-slot resolution at a given timestamp; access-window enforcement.
- Integration: schedule a playlist for a window → it airs in that window then reverts; DJ outside window denied live; guest token grants one-time access then expires.
- Manual: drag a show onto the calendar, confirm it airs on schedule.

---

### Status / decisions / gotchas (Phase 7)

**Status: DONE.** Migration `20261026000001-scheduling-users`, backend tests
(`scheduler.test.js`, `phase7.integration.test.js`), studio pages Scheduling /
DJ Management / Playlists, verified in the browser as admin and as a DJ.

- **Real staff auth (security fix).** The listener web app ships
  `NEXT_PUBLIC_SHARED_SECRET` in its public bundle, and the shared-secret JWT
  used to pass `tokenRequired` on every `/api/v1` operator route — anyone could
  skip tracks, delete the library or go live. Now: `POST /auth/studio_login`
  (per-user bcrypt password, or the env `ADMIN_USERNAME`/`ADMIN_PASSWORD`
  bootstrap admin) issues `{sub, role, name}` JWTs, and **all `/api/v1`
  operator routes and both WebSockets (`/ws/studio`, `/ws/ingest`) require a
  staff role** (`services/staffAuth.js`). Roleless shared-secret tokens get 403
  there but still work on the legacy listener routes (`/chat`, `/recording`,
  ...). Disabled users / expired guests are rejected on the next request.
- **Guests:** `POST /api/v1/users/guest` creates a time-boxed guest user and
  returns a token; the studio link is `/guest#<token>` (fragment, so it never
  hits logs). Guests are studio-only.
- **Schedule:** weekly (`dayOfWeek`) or one-off (`date`) slots in the station
  timezone (`settings.timezone`, default Europe/Istanbul), may cross midnight;
  one-offs override weekly; the most recently started overlapping slot wins.
  A slot's playlist (or its show's playlist) narrows AutoDJ to that playlist's
  songs (shuffled or in order); jingles/commercials still come from the whole
  library. Switching is **soft** (the current track finishes). With
  `enforceSchedule` on, DJs may only go live during a slot of a show they host
  (from 10 min before); admins always can.
- **Settings persisted** (`StationSettings`): autopilot (no longer resets to ON
  on API restart), jingle/commercial cadence, timezone, enforceSchedule.
- **Episodes** are logged the first time a show's session reaches air.
- Boot order: `app.ready` (migrations) → settings → scheduler/collector.

---

## Phase 8 — Listener frontend & mobile integration

**Objective**: Point the existing public listener apps fully at the self-hosted stack and remove RadioJar fallbacks.

**Scope / functionality**
- `radyo-klasik-web`: confirm `NEXT_PUBLIC_STREAM_URL` → Icecast mount; remove RadioJar fallback in `Player.tsx`; ensure `/playout/nowplaying` (Phase 2) drives `NowPlayingContext`; verify chat/recordings still work; add HD/standard mount selector if multi-bitrate.
- Mobile app: update stream URL + `now_playing` source from RadioJar API to our `/playout/nowplaying`.
- Keep the existing **recording** feature but record from our Icecast mount instead of `stream.radiojar.com` (update `record.js` source URL/env).

**Inputs/Outputs**: same frontend contracts; only stream + nowplaying sources change.

**Key files**
- `radyo-klasik-web/src/app/components/Player.tsx`, `context/NowPlayingContext.tsx`, `.env`
- `RadyoKlasik/RadyoKlasikServer/record.js` (record from self-hosted mount)
- `RadyoKlasikMobile/app/index.tsx`

**Testing**
- Integration: web + mobile play self-hosted stream; nowplaying matches air; recording captures the self-hosted stream and saves correctly.
- Manual: full listen-through on web + mobile with no RadioJar references in network calls.

---

### Status (Phase 8, partial)

- `radyo-klasik-web`: RadioJar fallbacks removed (Player defaults to the
  self-hosted stream, now-playing from `/playout/nowplaying`; all-null =
  off-air → station tagline). Dead `useNowPlayingfggg.ts` deleted. Verified
  playing from the local Icecast with no RadioJar requests.
- `/playout/nowplaying` returns an **absolute** artwork URL (`PUBLIC_API_URL`,
  else the request host) so other origins can load it.
- Recorder records from `RECORD_STREAM_URL` (default
  `http://icecast:8000/stream`); `/recording/get_redirect` returns
  `PUBLIC_STREAM_URL` and no longer leaves a live stream socket open.
- **Not done:** mobile app (RadyoKlasikMobile) still points at RadioJar.

### Panel stabilization (Oct 2026)

Bugs found by driving the studio in a browser, all fixed with tests:
queue adds cut the current song (`fallback(track_sensitive=false)` → `true`);
AutoDJ "next" list was a random re-roll that never matched what aired (now a
committed plan: `rotation.takeNext/upcoming/markAired`); Liquidsoap's
`smooth_add` also attenuated the **mic** to `1−p` and ignored duck-level
changes mid-show (replaced by a per-frame duck ramp + unity mic, verified with
`astats`); a full-takeover session cut the music before the mic connected
(dead air during the permission prompt) and a never-connected session stayed
reserved forever (now applied on harbor connect + 30 s connect timeout); the
panel reserved the session before asking for mic permission; going off air
without a track change left "Live" as now-playing; a recovered deck after an
API restart used Icecast's stream start (now PlayHistory); top bar showed OFF
AIR while AutoDJ was broadcasting; fake Lobby/Facebook toggles removed; studio
clock and schedule labels use station time; browser AGC disabled on the mic.

---

## Phase 9 — Hardening, scaling, observability & deployment

**Objective**: Production-readiness matching RadioJar's "infinite scale / no single point of failure / multiple encodings / stream protection".

**Scope / functionality**
- **Multi-bitrate / multi-codec**: Liquidsoap outputs MP3 128k, AAC 192k, and **HLS** (`output.file.hls`) served via Caddy/CDN; Icecast relays for scale.
- **Stream protection / listener management**: optional token-authenticated mounts; geo/role limits.
- **Observability**: structured logs (winston already present), Prometheus metrics (listeners, source up/down, queue depth), alerting (dead-air, source disconnect), Icecast + Liquidsoap health probes.
- **Backups**: Postgres dumps + media volume snapshots; restore runbook.
- **Security**: rotate Icecast/source passwords, secrets via env/secret store, rate limiting, CORS lockdown, audit the `upload_artwork`/`delete_all_notification_tokens` auth gaps noted in the current backend.
- **CI/CD**: build/test pipeline; deploy Compose to VPS; zero-downtime reload of Liquidsoap config.
- **Load test**: simulate N listeners; verify Icecast/CDN scaling.

**Key files**
- `infra/docker-compose.prod.yml`, `infra/caddy/Caddyfile` (HLS + CDN), `infra/liquidsoap/radio.liq` (multi-encoder + HLS)
- `RadyoKlasik/RadyoKlasikServer/metrics/*`, `.github/workflows/*`

**Testing**
- Integration: all mounts + HLS playable; metrics endpoint exposes expected gauges; backup→restore round-trip succeeds.
- Load: k6/locust simulate listeners; assert stable under target concurrency.
- Manual: chaos test (kill Liquidsoap, kill source) → alerts fire, failover holds.

---

### Status / decisions / gotchas (Phase 9)

**Status: DONE.** Runbook: `infra/OPERATIONS.md`. Backend tests 156/156.

- **Streams:** `/stream` MP3 128k (unchanged), `/stream-hd` AAC-LC 192k
  (fdk-aac), `/stream-low` HE-AAC 64k (`aot="mpeg4_he_aac"` — Liquidsoap 2.2
  has no `_v1` suffix), HLS (`output.file.hls`, ffmpeg AAC 128k + 64k in
  MPEG-TS, 4 s segments) into the `hls` volume, served by Caddy at `/hls/`.
  HLS needs `temp_dir` on the same volume (atomic renames) and a `volume-init`
  one-shot to chown the volume to Liquidsoap's uid 10000. HLS listeners are
  counted from the Caddy log (segment runs per IP+UA) in analytics, the live
  listener count and metrics.
- **Monitoring:** `/metrics` (prom-client; bearer `METRICS_TOKEN`; Caddy 404s it
  publicly) + built-in alert rules → `ALERT_WEBHOOK_URL` (Slack/Discord/
  generic). Chaos-tested: stopping Liquidsoap fired playout-down, mounts-off-air
  and HLS-stale within ~60 s and resolved within 30 s of restart. HLS freshness
  uses the newest variant playlist (the master `live.m3u8` is written once).
- **Backups:** `backup` service (postgres:16-alpine): daily `pg_dump -Fc`,
  weekly media tar, retention, optional rclone offsite; `restore.sh`. Round
  trip verified into a scratch DB (identical counts) and folder.
- **Production:** `docker-compose.prod.yml` (only 80/443/8005 published, no
  seeding, bounded logs, studio container behind Caddy with security headers),
  `scripts/gen-env.sh` (random secrets), `scripts/deploy.sh` (pull, backup,
  build, health-check), `.github/workflows/ci.yml`. Studio image = Next
  standalone (339 MB); its lockfile was regenerated with npm 10 (npm 11 on the
  dev Mac produced one `npm ci` in Node 20 rejected).
- **Security:** legacy admin actions (`/recording/start|stop|remove|replace|
  upload_artwork|...`, `/notification/send_notification`,
  `delete_all_notification_tokens`, announcement POST) now need the EJS admin
  session or a staff admin token — the public shared-secret token could
  previously push notifications to every app user. Login rate limit
  (10/15 min/IP), chat limit (20/min/IP), `trust proxy` for real client IPs
  (verified the client IP survives Caddy → studio → API).
- **Load test** (`infra/loadtest/listeners.js`): 900 concurrent listeners, all
  real-time, TTFB p95 349 ms, Icecast 6.8% CPU / 8.5 MB. Bandwidth is the limit
  (~115 Mbps at 900 × 128k) → CDN for HLS if the audience grows.
- **Legacy data persistence (found during the local walkthrough):** the
  recorder, recording thumbnails, chat (`chatHistory.json`) and announcement
  were written *inside* the API container and lost on every rebuild/deploy.
  They now live on the `appdata` volume (`APP_DATA_DIR`, `config/appData.js`;
  URLs unchanged, default thumbnail seeded on boot), are included in the
  weekly files backup, and `restore.sh media` restores them (it previously
  extracted through a read-only mount — fixed and tested against the live
  volumes). `scripts/importLegacy.js` imports the old server's SQLite
  Recordings + NotificationTokens, MP3s, thumbnails, chat and announcement
  (idempotent; verified on synthetic data in an isolated DB). The EJS admin
  dashboard (recordings, thumbnails, chat, announcements, notifications) keeps
  working through its session login (covered by a test).
- **Not done:** stream protection (token-authenticated mounts) — not needed
  for a free public station; Grafana dashboards (metrics are ready for any
  scraper).

---

### One panel, one admin domain (Oct 2026)

- The panel is served at `api.<domain>/panel` (Next `basePath`; Caddy sends
  `/panel*` to the `studio` container, `/` redirects there, everything else to
  the API). The separate studio domain is gone; the legacy EJS dashboard stays
  at `/auth/login` → `/dashboard`, unchanged.
- Recordings, listener chat, announcement and push moved into the panel via new
  `/api/v1/{recordings,chat,announcement,notifications}` routes on the same
  storage as the legacy routes (website, app and EJS dashboard see the same
  data). One shared recorder (`services/recorder.js`) for both panels, with a
  6 h safety stop and the show on air as default title; ID3 tagging is now
  synchronous so archive sizes include the artwork. Push removes
  DeviceNotRegistered tokens and keeps a send history; the legacy token save
  no longer crashes on a re-registered token. DJs can record and moderate
  chat (also from a chat tab in the studio); announcement/push are admin-only.

---

## Phase 10 — Cutover & RadioJar decommission

**Objective**: Migrate production to self-hosted and retire RadioJar.

**Scope / functionality**
- Migrate existing media/metadata into the new library (if any lives in RadioJar) and seed rotation.
- DNS: point `stream.radyoklasik.online` at the VPS Icecast/CDN; confirm web (`NEXT_PUBLIC_STREAM_URL`) + mobile already target it.
- Parallel-run window: keep RadioJar as emergency fallback for a defined period, then disable.
- Final acceptance against the full RadioJar feature checklist below; cancel RadioJar.

**Testing**
- Full end-to-end production smoke: AutoDJ airs, DJ goes live with mic-over-music, queue/skip work, analytics populate, scheduled show airs, listeners on web + mobile, recordings save.

---

## Backlog

- **Mobile app (RadyoKlasikMobile)** — deferred by the owner (Oct 2026): point
  it at the self-hosted stream + `/playout/nowplaying`, verify push and past
  programmes on real devices, ship through the stores. Blocks the final
  RadioJar cancellation (Phase 10), not the server deploy.
- Listener website: HD / low-bandwidth / HLS quality selector; announcement on
  the desktop layout.

## RadioJar feature parity checklist (acceptance criteria)

- [x] Continuous AutoDJ playout with crossfades and loudness normalization (Phase 2 ✅)
- [x] Media library: songs, jingles, commercials, artists, albums, playlists, tags, search, paging, total size (Phase 1 ✅ backend/API; Phase 5 ✅ UI: paginated table, type filters + counts, search, total size, bulk ops)
- [x] Upload tracks (drag-drop + metadata + artwork + waveform) (Phase 1 ✅ ingest: metadata/artwork/waveform/loudness; Phase 5 ✅ drag-drop upload modal w/ per-file progress)
- [x] Queue / request management: add, reorder, remove, skip, play-next (Phase 3 ✅ backend/API: request queue spliced ahead of AutoDJ, QueueItem mirror, /api/v1/queue + skip + autopilot, /ws/studio queue:update; Phase 5 ✅ UI: drag-reorder QueuePanel + LibraryBrowser add/play-next + live WS)
- [x] Virtual Studio: browser mic broadcasting, **voice-over ducking**, live takeover, monitoring, transport, autoplay/autofeed toggles (Phase 4 ✅ engine/ingest/control: input.harbor "/live", smooth_add voice-over ducking + full-takeover master-gain cut, ws/ingest browser→ffmpeg→harbor, liveSession state machine + /api/v1/studio/*, per-DJ mic prefs, live now-playing, studio:state over /ws/studio, auto-failback to AutoDJ on drop; Phase 5 ✅ studio UI: ON AIR + clock, Autofeed voiceover/live, LISTEN monitor, now-playing card + waveform, transport, library browser + queue, mic on/off → session/start + /ws/ingest capture, level meter)
- [x] Dead-air failover / cloud automation (Phase 2 ✅ rotation-source failover → emergency playlist + mksafe, no dead air; live-DJ disconnect handoff in Phase 4)
- [x] DJ & shows management: roles, access control, guest DJs, per-DJ mic prefs, show/episode profiles, collaborative shows (Phase 7 ✅ — multiple hosts per show)
- [x] Scheduling / autopilots / breaks (Phase 7 ✅)
- [x] Analytics: listeners, sessions, listening time, GB, regional, hourly, device, track reports, monthly, export (Phase 6 ✅ — country list rather than a world map)
- [x] Multiple stream outputs / encodings + scaling (Phase 9 ✅ — MP3 128k, AAC 192k, HE-AAC 64k, HLS; load-tested to 900 listeners; mount tokens not needed)
- [x] Broadcast link settings surfaced (host/port/mount/credentials) (Phase 5 ✅ read-only Dashboard card; source password masked)
- [ ] Public listener web + mobile fully on self-hosted stream + nowplaying (Phase 8 — web ✅, mobile pending)
- [x] Recording of the live stream preserved (Phase 8 ✅ — records from Icecast)
- [x] Optional automatic recording of one-off and weekly slots with start and end padding
- [x] Virtual Studio queue timing, show overrun warnings and live jingle soundboard

## Dependency order (run phases sequentially)
0 → 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10. Phases 5 and 6 can overlap once their backing APIs (1–4 / 6 collector) exist; everything else is strictly sequential.
