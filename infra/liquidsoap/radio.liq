# Radyo Klasik playout engine — Phase 2 (AutoDJ) + Phase 3 (request queue).
#
# - Rotation is driven by the control-plane DB: request.dynamic fetches each
#   next track from GET /api/v1/playout/next (which returns an `annotate:` URI).
#   When autopilot is OFF the API returns 404, so AutoDJ produces nothing.
# - Phase 3: an editable request queue (request.equeue, id="requests") is
#   spliced AHEAD of AutoDJ in the fallback chain, so operator-queued items play
#   before rotation resumes. The API pushes / removes / lists queued items over
#   the telnet command server and keeps a DB mirror (QueueItem) in sync.
# - Loudness is normalized per-track using the ReplayGain computed at ingest
#   (Phase 1), carried in the `liq_amplify` annotation.
# - Tracks crossfade into each other.
# - A fallback chain guarantees there is never dead air: if neither queued nor
#   AutoDJ audio is available (e.g. autopilot off + empty queue, API down) a
#   bundled emergency playlist takes over, and mksafe streams blank as a last
#   resort.
# - On each new track, on_track POSTs metadata to /api/v1/playout/metadata so
#   the API caches now-playing and writes PlayHistory (source "request" for
#   queued items, carrying queue_item_id so the API can mark it as aired).
# - The telnet command server lets the API push requests / skip / probe.

# --- Settings -------------------------------------------------------------
# Command server (telnet). Bound to 0.0.0.0 so the `api` container can reach it
# over the private compose network. NOT published to the host (api-only).
settings.server.telnet := true
settings.server.telnet.bind_addr := "0.0.0.0"
settings.server.telnet.port := 1234

settings.log.stdout := true
settings.log.level := 3

# Read a value from the environment, falling back to a default if unset/empty.
def env_or(key, default) =
  v = environment.get(key)
  if v == "" then default else v end
end

icecast_host = env_or("ICECAST_HOST", "icecast")
icecast_port = int_of_string(env_or("ICECAST_PORT", "8000"))
source_password = env_or("ICECAST_SOURCE_PASSWORD", "hackme")
api_base = env_or("API_BASE", "http://api:8001")
internal_secret = env_or("INTERNAL_API_SECRET", "dev-internal")
emergency_dir = env_or("EMERGENCY_MEDIA_DIR", "/srv/test-media")
crossfade_dur = float_of_string(env_or("CROSSFADE_DURATION", "3.0"))

# --- Phase 4: live DJ harbor ---------------------------------------------
# The studio browser mic is bridged into Liquidsoap as an Icecast SOURCE on an
# input.harbor mount inside this container (Node runs ffmpeg: browser -> WS Opus
# -> ffmpeg -> icecast://.../live). The port lives on the private compose
# network only (NOT published to the host).
live_harbor_port = int_of_string(env_or("LIVE_HARBOR_PORT", "8005"))
live_harbor_user = env_or("LIVE_HARBOR_USER", "source")
live_harbor_password = env_or("LIVE_HARBOR_PASSWORD", "hackme-live")
# Seconds the harbor tolerates silence/stalls before declaring the source dead
# and failing back to AutoDJ (the configurable failback window).
live_harbor_timeout = float_of_string(env_or("LIVE_HARBOR_TIMEOUT", "10.0"))
# Harbor prebuffer (seconds). This is part of the mic-to-mixer delay, which
# also includes browser capture, encoding, network and decoding. Phase
# A lowered it from 2.0 to 0.5 for tight, *consistent* live talk-over timing.
# Lower = tighter timing but less tolerant of network jitter (risk of dropouts);
# raise it again if the live mic stutters on a poor connection.
live_harbor_buffer = float_of_string(env_or("LIVE_HARBOR_BUFFER", "0.5"))
# Default voice-over duck level (portion of music amplitude kept under voice);
# overridden per-DJ at connect via the telnet interactive var.
live_duck_level = float_of_string(env_or("LIVE_DUCK_LEVEL", "0.25"))
# Cross/fade duration for the live mic fading in/out over the music.
live_fade = float_of_string(env_or("LIVE_FADE_DURATION", "0.8"))

next_url = "#{api_base}/api/v1/playout/next"
meta_url = "#{api_base}/api/v1/playout/metadata"
harbor_url = "#{api_base}/api/v1/playout/harbor"
airstate_url = "#{api_base}/api/v1/playout/airstate"

# --- AutoDJ: DB-driven rotation ------------------------------------------
# request.dynamic calls the API for each next track. The API returns an
# `annotate:` URI carrying title/artist/album/track_id/source/liq_amplify and
# the absolute file path under the shared media volume.
def fetch_next() =
  response = http.get(next_url, headers=[("X-Internal-Secret", internal_secret)])
  code = response.status_code
  body = string.trim("#{response}")
  if code == 200 and body != "" then
    log(level=4, "playout/next -> #{body}")
    request.create(body)
  else
    log(level=2, "playout/next unavailable (HTTP #{code})")
    null()
  end
end

# Keep the music deck separate from public "now playing" during a live show.
# A play has its own key even for consecutive copies of the same song.
deck_key = ref(0)
deck_id = ref("")
deck_source = ref("")
deck_length = ref(0.)
deck_offset = ref(0.)
deck_cue = ref(-1.)
deck_paused = ref(false)
deck_last_seen = ref(0.)
mic_connected = ref(false)

# --- Now-playing metadata hook -------------------------------------------
# POST track metadata to the API (cache now-playing + write PlayHistory). The
# annotate fields arrive here as metadata keys. The POST runs in its own thread
# (thread.run) so a slow/hung request can never block the streaming callback
# queue, and `data` is a one-shot getter that yields the body once then "" to
# correctly signal end-of-body. Attached to the AutoDJ source *before*
# crossfade, where each request produces a clean track boundary.
# Build an on_track handler that posts metadata with a fixed `source`. The
# `source` annotation key is NOT relied upon to round-trip through Liquidsoap
# (it does not), so the playout source is fixed per hook: "autodj" for rotation
# and "request" for the queue. queue_item_id (a custom annotate key) does
# round-trip, letting the API mark the matching QueueItem as aired.
def make_on_track(default_source) =
  def on_track_meta(m) =
    deck_id := m["track_id"]
    deck_source := default_source
    deck_length := float_of_string(default=0., m["deck_duration"])
    deck_offset := 0.
    deck_cue := -1.
    deck_key := int_of_float(time() * 1000.)
    title = m["title"]
    payload =
      json.stringify(
        {
          title = title,
          artist = m["artist"],
          album = m["album"],
          track_id = m["track_id"],
          queue_item_id = m["queue_item_id"],
          source = default_source
        }
      )
    def task() =
      sent = ref(false)
      def body() =
        if sent() then "" else sent := true; payload end
      end
      response =
        http.post(
          meta_url,
          headers=
            [
              ("Content-Type", "application/json"),
              ("X-Internal-Secret", internal_secret)
            ],
          data=body
        )
      code = response.status_code
      log(level=3, "playout/metadata POST -> HTTP #{code} (#{title})")
    end
    thread.run(task)
  end
  on_track_meta
end

autodj = request.dynamic(id="autodj", retry_delay=3., fetch_next)

# Per-track loudness normalization from Phase 1 ReplayGain (annotate
# `liq_amplify`, a linear factor). amplify reads it via its default override.
autodj = amplify(id="normalize", 1., override="liq_amplify", autodj)

# Report now-playing at each AutoDJ track change (pre-crossfade boundary).
autodj.on_track(make_on_track("autodj"))

# --- Request queue (Phase 3) ---------------------------------------------
# A request queue the API drives over telnet:
#   requests.push <uri>   -> enqueue (returns a request id / RID)
#   requests.queue        -> list pending RIDs (order)
#   requests.clear        -> drop all pending items (registered below)
# request.queue has no per-item removal over telnet, so the API treats its DB
# QueueItem table as the source of truth for order and rebuilds the Liquidsoap
# pending queue (clear + re-push in order) on remove/reorder. Items are pushed
# as `annotate:` URIs carrying source="request" and a queue_item_id, so the
# metadata hook reports them as requests and the API can mark the matching
# QueueItem as aired. Empty => fallible => AutoDJ resumes.
requests = request.queue(id="requests")

# Expose a clear command (request.queue only registers push/queue/skip). Uses
# the source's set_queue method to empty the user (secondary) queue so the API
# can rebuild it from its DB mirror.
def clear_requests(_) =
  requests.set_queue([])
  "Done."
end
server.register(
  namespace="requests",
  description="Clear all pending queued requests.",
  usage="clear",
  "clear",
  clear_requests
)

# Normalize queued items with the same ReplayGain override as rotation.
requests = amplify(id="req_normalize", 1., override="liq_amplify", requests)

# Report now-playing for queued items too (pre-crossfade boundary).
requests.on_track(make_on_track("request"))

# Queued items play ahead of rotation; when the queue empties, AutoDJ resumes.
# track_sensitive=true: a freshly-queued item waits for the current track to
# end (like RadioJar's queue) instead of cutting the song off mid-play. The
# operator can still "play now" by queueing at the front and pressing Skip.
deck =
  fallback(id="program", track_sensitive=true, [requests, autodj])

# A newly selected source can initially report zero remaining, even after
# silence. Limit lookahead to one frame until the real end of the song.
# The lower-level cross operator accepts a dynamic duration in 2.2.
def fade_window() =
  left = deck.remaining()
  if left > 0. and left <= crossfade_dur then
    crossfade_dur
  else
    settings.frame.duration()
  end
end

def mix_tracks(outgoing, incoming) =
  cross.simple(
    fade_in=crossfade_dur,
    fade_out=crossfade_dur,
    initial_fade_out_metadata=outgoing.metadata,
    initial_fade_in_metadata=incoming.metadata,
    outgoing.source, incoming.source
  )
end

program =
  metadata.deduplicate(
    id="program_xfade",
    cross(conservative=false, duration=fade_window, mix_tracks, deck)
  )

# During a crossfade the decoder has already read the start of the next
# song. Account for those queued samples and disallow jumps until it drains.
def deck_buffer() =
  left = program.remaining()
  if left >= 0. and left <= crossfade_dur and deck.remaining() > left + 0.1 then
    left
  else
    0.
  end
end

def deck_status(viewer) =
  if viewer == "operator" then deck_last_seen := time() end
  buffer = deck_buffer()
  json.stringify({
    key = deck_key(),
    trackId = deck_id(),
    source = deck_source(),
    active = deck_id() != "" and (deck_paused() or deck.is_ready()),
    paused = deck_paused(),
    duration = deck_length(),
    crossfade = crossfade_dur,
    transitioning = buffer > 0.,
    position = if deck_cue() >= 0. then deck_cue() else max(0., deck.elapsed() + deck_offset() - buffer) end
  })
end

# Liquidsoap 2.2 FFmpeg seeks relative to duration - remaining. After a
# rewind this reference can differ from the audible playhead. elapsed()
# only counts samples pulled, so keep the display offset separately.
def seek_music(key, target) =
  delta = target - (deck_length() - deck.remaining())
  moved = deck.seek(delta)
  if key != deck_key() then
    "stale"
  elsif abs(moved - delta) > 0.15 then
    "unavailable"
  else
    deck_offset := target - deck.elapsed()
    "ok"
  end
end

# While paused the decoder doesn't pull new samples or refresh remaining().
# Apply only the final cue once, just before the decoder starts again.
def resume_music() =
  target = deck_cue()
  deck_cue := -1.
  result = if target >= 0. then seek_music(deck_key(), target) else "ok" end
  deck_paused := false
  result
end

def deck_control(args) =
  parts = string.split(separator=" ", args)
  key = int_of_string(default=0, list.nth(default="", parts, 0))
  action = list.nth(default="", parts, 1)
  target = float_of_string(default=-1., list.nth(default="", parts, 2))
  if key != deck_key() or deck_id() == "" or (not deck_paused() and not deck.is_ready()) then
    "stale"
  elsif action == "resume" then
    result = resume_music()
    if result == "ok" then deck_status("") else result end
  elsif deck_buffer() > 0. then
    "transition"
  elsif action == "pause" then
    deck_last_seen := time()
    deck_paused := true
    deck_status("")
  elsif action == "seek" and target >= 0. and target < deck_length() and deck.remaining() >= 0. then
    if deck_paused() then
      deck_cue := target
      deck_status("")
    else
      result = seek_music(key, target)
      if result == "ok" then deck_status("") else result end
    end
  else
    "unavailable"
  end
end

server.register(namespace="deck", "status", deck_status)
server.register(namespace="deck", "control", deck_control)

# --- Emergency / dead-air failover ---------------------------------------
# The emergency playlist is an AUTOMATION safety net: it covers AutoDJ gaps
# (API down, empty library) WHILE autopilot is on. When the operator turns
# autopilot OFF they want genuine off-air silence rather than the emergency
# bed, so emergency is gated by `autopilot_on` — an interactive bool the API
# mirrors over telnet (`var.set autopilot_on = true|false`) whenever autopilot
# toggles. With autopilot OFF and nothing queued/live, the chain falls through
# to mksafe blank (silence) instead of the emergency playlist.
autopilot_on = interactive.bool("autopilot_on", true)

emergency =
  playlist(
    id="emergency",
    mode="randomize",
    reload_mode="watch",
    emergency_dir
  )
# A single (predicate, source) switch is FALLIBLE when the predicate is false,
# so when autopilot is off the music fallback below skips emergency and reaches
# mksafe blank (silence). track_sensitive=false so flipping autopilot off drops
# the emergency bed promptly rather than waiting for the current clip to end.
emergency =
  switch(
    id="emergency_gate",
    track_sensitive=false,
    [({autopilot_on()}, emergency)]
  )

# Music failover chain: [program (requests -> autodj), emergency]. With
# autopilot on, emergency keeps the music bed alive (never dead air); with
# autopilot off + empty queue, the chain is fallible and mksafe streams blank
# (intentional off-air silence).
music = fallback(id="music", track_sensitive=false, [program, emergency])
music = mksafe(music)

# --- Dead-air detection (clears the studio deck) -------------------------
# When the music bed is genuinely silent (autopilot off + empty queue + no
# live), the now-playing cache would otherwise stay frozen on the last track,
# leaving a stale song on the studio deck. blank.detect watches the bed and
# tells the API to clear (on_blank) / restore (on_noise) now-playing so the UI
# deck empties on real off-air silence. Detection runs on the PRE-gain bed (the
# `music_gain` full-takeover cut is applied later) so muting music for a live
# takeover is NOT mistaken for dead air. threshold=-60 dB only ever trips on the
# mksafe blank (true silence ≈ -91 dB); real audio after ReplayGain never sits
# below it for max_blank seconds, so quiet passages won't falsely blank it.
def notify_air(silent) =
  payload = json.stringify({ silent = silent })
  def task() =
    sent = ref(false)
    def body() =
      if sent() then "" else sent := true; payload end
    end
    response =
      http.post(
        airstate_url,
        headers=
          [
            ("Content-Type", "application/json"),
            ("X-Internal-Secret", internal_secret)
          ],
        data=body
      )
    log(level=3, "playout/airstate silent=#{silent} -> HTTP #{response.status_code}")
  end
  thread.run(task)
end

music =
  blank.detect(
    id="dead_air",
    max_blank=2.5,
    min_noise=0.3,
    threshold=-60.,
    track_sensitive=false,
    on_noise=fun() -> notify_air(false),
    fun() -> notify_air(true),
    music
  )

# Hold the decoder by pulling silence instead, after dead-air detection
# and before the mic mix. All encoders stay connected and the mic stays live.
def skip_music(_) =
  deck_cue := -1.
  music.skip()
  deck_paused := false
  "Done."
end
server.register(namespace="deck", "skip", skip_music)

# A closed or disconnected studio must not leave the station silent forever.
# An open DJ/admin studio refreshes the deck every two seconds. Keep the hold
# throughout a live mic session even if the browser throttles background tabs.
def hold_music() =
  if deck_paused() and not mic_connected() and time() - deck_last_seen() > 60. then
    result = resume_music()
    log("Resuming unattended music deck (#{result})")
  end
  deck_paused()
end
music = switch(track_sensitive=false, [(hold_music, blank()), ({true}, music)])

# --- Phase 4: live DJ mix + voice-over ducking ---------------------------
# Two interactive (telnet-settable) controls drive the live behavior so the API
# can switch modes per session / per DJ without reloading the script:
#   live_music_gain  master music gain. 1.0 for voice-over/idle; the API sets
#                    it to 0.0 for FULL TAKEOVER (mic replaces music). The
#                    harbor on_disconnect handler resets it to 1.0 so AutoDJ
#                    resumes instantly on a dropped studio connection.
#   live_duck        smooth_add `p` = portion of music amplitude kept while the
#                    mic is talking (the per-DJ voice-over duck level). The API
#                    sets it from User.micPreferencesJson at connect.
music_gain = interactive.float(min=0., max=1., "live_music_gain", 1.)
live_duck = interactive.float(min=0., max=1., "live_duck", live_duck_level)
# Per-DJ input gain applied to the mic (from User.micPreferencesJson).
mic_gain = interactive.float(min=0., max=4., "live_mic_gain", 1.)

# Notify the API when the live SOURCE actually connects/disconnects (the
# authoritative "audio is flowing" signal, independent of the WS). Runs in a
# thread with a one-shot body getter (same gotcha-avoidance as the metadata
# hook: a constant `data` string hangs the callback queue).
def notify_harbor(event) =
  payload = json.stringify({ event = event })
  def task() =
    sent = ref(false)
    def body() =
      if sent() then "" else sent := true; payload end
    end
    response =
      http.post(
        harbor_url,
        headers=
          [
            ("Content-Type", "application/json"),
            ("X-Internal-Secret", internal_secret)
          ],
        data=body
      )
    log(level=3, "playout/harbor #{event} -> HTTP #{response.status_code}")
  end
  thread.run(task)
end

# Private timing probe. This unpublished input shares the live buffer and
# frame clock, but ends in a dummy output. Never add it to music or radio.
# Report edge ages so neither server nor browser needs a synced wall clock.
probe_connected = ref(false)
probe_generation = ref(0)
probe_high = ref(false)
probe_count = ref(0)
probe_edge = ref(0.)
def probe_connect(_) =
  probe_generation := probe_generation() + 1
  probe_high := false
  probe_count := 0
  probe_connected := true
end
probe = input.harbor(
  id="timing_input", port=18006, user=live_harbor_user,
  password=live_harbor_password, timeout=live_harbor_timeout,
  buffer=live_harbor_buffer, on_connect=probe_connect,
  on_disconnect=fun() -> probe_connected := false, "timing")
probe = rms(duration=0.02, probe)
def detect_probe() =
  high = probe.rms() > 0.06
  if high and not probe_high() and time() - probe_edge() > 0.35 then
    probe_edge := time()
    probe_count := probe_count() + 1
  end
  probe_high := high
end
output.dummy(id="timing_sink", fallible=true, source.on_frame(probe, detect_probe))
def probe_status(_) =
  json.stringify({
    busy = probe_connected() or probe.is_ready(),
    generation = probe_generation(),
    count = probe_count(),
    ageMs = int_of_float((time() - probe_edge()) * 1000.)
  })
end
server.register(namespace="studio", "timing", probe_status)

# The DJ mic, received as an Icecast SOURCE on the harbor mount "/live".
live =
  input.harbor(
    id="live",
    port=live_harbor_port,
    user=live_harbor_user,
    password=live_harbor_password,
    timeout=live_harbor_timeout,
    buffer=live_harbor_buffer,
    on_connect=
      fun(_) ->
        begin
          log(level=3, "live harbor: source connected")
          mic_connected := true
          notify_harbor("connect")
        end,
    on_disconnect=
      fun() ->
        begin
          # Restore music instantly so a dropped studio never leaves dead air,
          # even mid full-takeover (music_gain was 0).
          music_gain.set(1.)
          mic_connected := false
          result = resume_music()
          log(level=3, "live harbor: source disconnected, music #{result}")
          notify_harbor("disconnect")
        end,
    "live"
  )

# Per-DJ input gain on the mic (override=null() so it is never clobbered by
# track metadata — the harbor stream carries none anyway).
live = amplify(id="mic_gain", override=null(), {mic_gain()}, live)

# Expose the live mic RMS (0..1) over telnet for studio:state level metering.
live = rms(id="live_rms", live)
def live_level(_) =
  lvl = live.rms()
  "#{lvl}"
end
server.register(
  namespace="studio",
  description="Current live mic RMS level (0..1).",
  usage="level",
  "level",
  live_level
)

# Master music gain (full-takeover cut). override=null so per-track liq_amplify
# normalization (already applied upstream) does NOT clobber this master gain.
music = amplify(id="music_gain", override=null(), {music_gain()}, music)

# Soundboard clips run on their own source after the music pause gate. They
# never consume a song request or replace the deck or listener metadata.
pads = request.queue(id="jingles", interactive=false, timeout=3.)
pad_key = ref(0)
pad_id = ref("")
pad_level = ref(0.)
pad_requested = ref(0.)
pad_started = ref(false)
pads.on_track(fun(_) -> pad_started := true)

def pad_busy() =
  pads.is_ready() or (not pad_started() and time() - pad_requested() < 3.)
end

def pad_status(_) =
  busy = pad_busy() and pad_level() > 0.
  json.stringify({
    active = busy, key = pad_key(), trackId = pad_id(),
    playing = busy and pad_started(),
    remaining = if busy and pad_started() then max(0., pads.remaining()) else 0. end
  })
end

def pad_play(args) =
  parts = string.split(separator=" ", args)
  id = list.nth(default="", parts, 0)
  level = float_of_string(default=0., list.nth(default="", parts, 1))
  filename = list.nth(default="", parts, 2)
  if pad_busy() then
    "busy"
  elsif id == "" or level <= 0. or not file.exists(filename) then
    "unavailable"
  else
    pad_id := id
    pad_key := int_of_float(time() * 1000.)
    pad_started := false
    pad_requested := time()
    pad_level := level
    pads.push.uri(filename)
    pad_status("")
  end
end

def pad_stop(arg) =
  if int_of_string(default=0, arg) != pad_key() then
    "stale"
  else
    pad_level := 0.
    pads.set_queue([])
    if pads.is_ready() then pads.skip() end
    pad_status("")
  end
end

server.register(namespace="soundboard", "play", pad_play)
server.register(namespace="soundboard", "stop", pad_stop)
server.register(namespace="soundboard", "status", pad_status)
pad_audio = amplify(override=null(), {pad_level()}, pads)
pad_audio = metadata.map(update=false, strip=true, fun(_) -> [], pad_audio)

# Live mix (voice-over ducking). While the mic SOURCE is connected the music bed
# ramps down to `live_duck` (portion of music amplitude kept) over `live_fade`
# seconds, and ramps back to full when it drops. The mic is mixed at unity.
#
# This deliberately replaces stdlib smooth_add, which (a) also attenuates the
# mic to (1 - p) — so a lighter duck made the DJ's voice quieter — and (b) only
# samples p at connect, so moving the duck slider mid-show did nothing. Here the
# duck target is re-read every frame, so slider changes apply immediately.
duck_current = ref(1.)
def duck_gain() =
  target = if live.is_ready() then live_duck() else 1. end
  step = settings.frame.duration() / live_fade
  cur = duck_current()
  next =
    if cur < target then
      min(target, cur + step)
    elsif cur > target then
      max(target, cur - step)
    else
      cur
    end
  duck_current := next
  next
end
music = amplify(id="duck", override=null(), duck_gain, music)

# Duck only the bed while a clip plays. Leave the voice audible even during
# full takeover, and ramp smoothly back to the existing mic duck level.
pad_duck = ref(1.)
def pad_music_gain() =
  cur = pad_duck()
  frame = settings.frame.duration()
  next = if pads.is_ready() and pad_level() > 0. then max(0.3, cur - frame / 0.12)
         else min(1., cur + frame / 0.35) end
  pad_duck := next
  next
end
music = amplify(override=null(), pad_music_gain, music)
radio = add(id="live_mix", normalize=false, [music, live, pad_audio])
radio = mksafe(radio)

# --- Outputs (Phase 9: multi-bitrate + HLS) -------------------------------
# Every output encodes the same `radio` mix:
#   /stream      MP3 128k        primary, maximum compatibility (web, mobile)
#   /stream-hd   AAC-LC 192k     high quality for classical (fdk-aac)
#   /stream-low  HE-AAC v1 64k   low bandwidth / mobile data
#   HLS          AAC 128k + 64k  adaptive playlist written to HLS_DIR and served
#                                as static files by Caddy (/hls/live.m3u8), so
#                                it can sit behind any CDN.
# Every output follows the shared music deck and live mic.
def icecast_out(~id, ~mount, ~name, enc) =
  output.icecast(
    id=id,
    enc,
    host=icecast_host,
    port=icecast_port,
    password=source_password,
    mount=mount,
    name=name,
    description="Radyo Klasik — self-hosted AutoDJ + Live",
    genre="Classical",
    radio
  )
end

icecast_out(id="radio_out", mount="/stream", name="Radyo Klasik", %mp3(bitrate=128))

icecast_out(
  id="radio_hd",
  mount="/stream-hd",
  name="Radyo Klasik HD",
  %fdkaac(channels=2, samplerate=44100, bitrate=192, aot="mpeg4_aac_lc")
)

icecast_out(
  id="radio_low",
  mount="/stream-low",
  name="Radyo Klasik (low bandwidth)",
  %fdkaac(channels=2, samplerate=44100, bitrate=64, aot="mpeg4_he_aac")
)

hls_dir = env_or("HLS_DIR", "/var/hls")
if env_or("HLS_ENABLED", "true") == "true" then
  output.file.hls(
    id="radio_hls",
    playlist="live.m3u8",
    segment_duration=4.,
    segments=6,
    segments_overhead=4,
    persist_at="#{hls_dir}/.state",
    # Same filesystem as the output so segment/playlist renames are atomic.
    temp_dir="#{hls_dir}/.tmp",
    hls_dir,
    [
      ("aac_128", %ffmpeg(format="mpegts", %audio(codec="aac", b="128k", ar=44100, ac=2))),
      ("aac_64", %ffmpeg(format="mpegts", %audio(codec="aac", b="64k", ar=44100, ac=2)))
    ],
    radio
  )
end
