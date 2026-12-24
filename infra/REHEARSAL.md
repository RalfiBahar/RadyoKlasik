# Rehearse a show on this Mac

Open the [station panel](http://localhost:8787/panel/login) and the [listener site](http://localhost:8787/) in two browser tabs on this Mac. Look for **PRIVATE REHEARSAL** on both. The rehearsal has its own database, audio, staff login, schedule, chat and recordings. Its only published port is `127.0.0.1:8787`. Other devices, including a phone on the same Wi-Fi, cannot tune in. Anyone who can use this Mac can open the local listener page.

Start at low headphone volume. The starter library plays test tones. Leave the listener paused while speaking so you do not hear a delayed second copy of yourself.

## Sign in and operate the server

The username is **rehearsal**. The randomly generated password is the `ADMIN_PASSWORD` entry in [rehearsal/.env](rehearsal/.env). To copy just that value without printing it, run this from the joined workspace on the Mac.

```sh
cd RadyoKlasik/infra
sed -n 's/^ADMIN_PASSWORD=//p' rehearsal/.env | tr -d '\n' | pbcopy
```

Paste it into the login form, then clear the clipboard. Keep the local credentials file private. Reuse it when restarting so the database password stays the same.

Docker Desktop must be running. Keep the Mac awake during a show. Run these commands from `RadyoKlasik/infra` as needed.

| Task | Command |
| --- | --- |
| Check isolation without starting containers | `./scripts/rehearsal.sh check` |
| Start or rebuild after a code change | `./scripts/rehearsal.sh start` |
| Check what is running | `./scripts/rehearsal.sh status` |
| Stop after the show and keep all data | `./scripts/rehearsal.sh stop` |

The start script uses the `rk-rehearsal` Docker project. It expects the `RadyoKlasik` and `radyo-klasik-web` repositories side by side, plus Python 3, OpenSSL and a recent Docker Compose with `!override` support. The listener build excludes the website's existing environment file and disables analytics. Rebuilding can interrupt the studio, so finish recording first.

## Your first show

1. **Prepare the music.** In [Media Library](http://localhost:8787/panel/library), upload two songs and a short station ID marked as a jingle. Check title, artist, composer, album and cover. Supported metadata edits write through to the stored library copy. Check for file-write errors. Your original file on the Mac is separate. Uploading the same audio with new tags, a new filename or a different cover should show the existing title. A different master or lossy re-encode can count as new audio.
2. **Plan the hour.** Use [Playlists](http://localhost:8787/panel/playlists) for a reusable running order. [DJ Management](http://localhost:8787/panel/djs) creates DJ accounts and shows. In [Scheduling](http://localhost:8787/panel/scheduling), check the station timezone and choose **+ New slot**. A show gives the DJ a live window and can have an automation playlist. A playlist block plays automatically. For a trial use **One time**, pick a future time and length, enable **Record automatically**, then save. Start early and end late add minutes of padding. Check the schedule enforcement setting before testing DJ access.
3. **Build the queue.** In [Virtual Studio](http://localhost:8787/panel/studio), the left column is the library. Use the headphone button for private preview. Drag a track into **Next** on the right or use **Play next** or **+ Add**. Reorder the pending items. The estimated times include crossfades and can change after skips or mic breaks. Leave Autoplay on for an automatic fallback.
4. **Set up sound.** Use wired headphones. Choose **Private mic check**, record the five-second sample and play it back. This stays in the browser. Select **Use this input**. **Calibrate lead** sends private timing pulses to the mixer. Repeat the measurement in the foreground on the device and network you will use, then apply a consistent suggestion. The default Deck Out lead is 1.65 seconds. The setting is saved per DJ in that browser.
5. **Check the beat.** Turn on **Deck Out**. The amber cursor is your headphone cue. The music in your headphones runs ahead so speech has time to reach the server. **Listen** monitors the delayed programme mix. Speak on a distinct beat, then check the recording. If the voice is late, increase the lead by 50 ms. If early, decrease it. Repeat until it sounds right. Mic capture, headphones, network conditions and player buffering vary. The listener delay is separate from this adjustment.
6. **Record and go live.** For a manual take, open **Recorder** in the studio, set the title and presenter and choose **Start recording**. Closing that dialog leaves recording active. For a scheduled take, check for **AUTO REC** and let the scheduler work. A manual recording takes priority. Only one recorder runs at a time. Recording captures the station mix even when the microphone is off.
7. **Present the show.** With **Autofeed** on, click the mic and wait for **LIVE**. The music ducks under your voice. With Autofeed off the mic takes over and music drops out. Turning off the mic returns control to music. The main waveform seek, Pause music, Skip and jingle pads change what listeners hear. Keep the studio tab open while using the mic. Chat and announcements appear on the listener site. The announcement is read when the page loads, so refresh the listener tab after publishing.
8. **Finish and review.** Turn off the mic and confirm music returns. Select **Stop & save** for a manual take, or wait for the scheduled end including padding. Wait for the saved confirmation. Check [Recordings](http://localhost:8787/panel/recordings), then open the [listener archive](http://localhost:8787/recordings) in a fresh tab. Check the intro, the beat you spoke over, the final seconds, artwork and seeking. A saved show appears in that station's archive automatically. Use this private environment for test recordings.

## What connects the three screens

| Path | What happens |
| --- | --- |
| Panel → Node API → PostgreSQL and media files | Staff manage accounts, schedules, track tags, playlists, queue, chat and recordings. The panel and studio share a staff login. |
| Studio → WebSocket → FFmpeg → Liquidsoap | The studio sends mic audio. Liquidsoap combines it with scheduled music, queue items and jingles. Another WebSocket sends live queue and studio state to the panel. |
| Liquidsoap → Icecast → Caddy → listener | The website plays the continuous [MP3 stream](http://localhost:8787/stream). There are also [HD](http://localhost:8787/stream-hd), [low bandwidth](http://localhost:8787/stream-low) and [HLS](http://localhost:8787/hls/live.m3u8) outputs. Pausing the listener only stops that browser. Pressing Play rejoins live. |
| Node API → listener | The website polls [now playing](http://localhost:8787/playout/nowplaying) every 30 seconds. Cover art and titles may change at a different moment from the buffered sound. The server provides listener-only tokens for the rehearsal. Listeners can chat, see announcements and open saved shows without a staff account. |
| Icecast → recorder → archive | The recorder saves the programme MP3, tags it and adds its database row. The web archive supports pause and seek. On the main local station, new recordings also upload to private R2 and playback can redirect to a temporary signed link. |

The responsive phone layout is part of the website. The separate native app still has RadioJar references. Nothing in this rehearsal switches the public audience, DNS, the public website or the app.

## Storage and recovery

Rehearsal data stays in Docker volumes on this Mac. Scheduled backups and R2 access are disabled in this stack. Stopping the containers preserves the volumes. Removing volumes or resetting Docker would lose the rehearsal data.

The main local stack keeps library audio and recordings on disk, stores metadata in PostgreSQL and uploads new recordings to its private R2 media bucket. Local pruning is off. The separate backup bucket gets encrypted incremental snapshots at 03:00 UTC while Docker is running. The backup job catches up after a missed run. Existing local recordings stay local until explicitly migrated. Store the Restic password separately from the Mac. Follow [Backups and recovery](BACKUPS.md) for integrity checks, retention and a restore into fresh volumes.

## Repeat the automated sound check

With an idle rehearsal, the starter tracks, Autoplay on and the manual queue empty, run `node rehearsal/test.mjs` from `infra` using Node 24 and FFmpeg. This changes the rehearsal queue, skips a track and leaves a short recording. It verifies a generated 997 Hz mic signal in the saved MP3, listener access, seeking and the return to AutoDJ. It never opens the hardware mic. For a real show, finish with the listening test in step 5.

For an eventual remote deployment, use the [operations runbook](OPERATIONS.md). A remote rehearsal needs its own private access, HTTPS for browser mic use, and separate credentials and data. Keep the public stream unchanged until a real DJ test and a rollback rehearsal are complete.
