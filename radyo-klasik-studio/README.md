# Radyo Klasik Studio

The Next.js station panel lives at `/panel`. It is separate from the public listener website. Caddy serves the panel and API on one host. Staff sign in at `/panel/login` with a username and password. The API issues a staff token through `POST /auth/studio_login` and checks roles on operator requests. Admins can create DJ accounts and time-limited guest links in DJ Management.

## Running locally

With `../infra/.env` configured, start the local stack and add the panel service. The commands below leave the local API and Icecast ports available for development.

```sh
cd ../infra
docker compose up -d postgres icecast liquidsoap api
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build --no-deps studio
docker compose up -d caddy
```

Open [the panel](http://api.localhost/panel). The bootstrap admin uses `ADMIN_USERNAME` and `ADMIN_PASSWORD` from the API environment. See [operations](../infra/OPERATIONS.md) for server deployment.

For a local Next.js development server, copy `.env.example` to `.env.local` if the file does not already exist. In this directory run `npm ci` and `npm run dev`, then open [the development panel](http://localhost:3001/panel). REST and media requests use `STUDIO_API_URL`. The browser connects to `/ws/studio`, `/ws/ingest` and `/ws/calibrate` through `NEXT_PUBLIC_WS_URL` or the page host.

Calibration needs the matching API, studio and Liquidsoap script. The API sends generated audio through the live encoder settings to a separate internal input on port 18006 at `/timing`. Keep that port private. Liquidsoap measures the pulses and discards the audio. Only the live input connects to the station mix. If upgrading a running station, reload Liquidsoap between shows.

## Broadcasting

See the [Virtual Studio DJ guide](./VIRTUAL_STUDIO.md) for timing a voice-over, cueing a song and recording a live programme.

- **Private mic check** lets you check input level, listen to a local sample and select the microphone for your next live session.
- **Calibrate lead** measures the browser-to-mixer path and suggests a Deck Out setting. Applying it is optional.
- **Preview** in Station library plays a track locally with its own seek and volume controls.

- **Autoplay** controls the station's automated rotation. **Autofeed** selects how the microphone mixes with music. On gives voice-over with ducking. Off gives a full takeover when the mic connects.
- **Deck Out** plays the current library file 1.65 seconds ahead by default. The amber cue follows that lead. Each DJ can adjust the timing in this browser from 0 to 4 seconds in 50 ms steps. **Listen** plays the buffered public broadcast including the microphone. Use headphones.
- **Pause music**, **Resume music** and the waveform control the song on air. The microphone and stream stay up during a pause.
- **Next** estimates track start and end times from the mixer position and crossfade. **Queued** adds manual track durations. **Requests finish** warns when they overrun the next slot. Drag a request or use its up and down buttons.
- **Jingle soundboard** plays one library jingle on air over the current mix. Use the headphones in Station library for private previews.
- **Scheduling** lets an admin enable automatic recording per slot and add up to 30 minutes on either side. **AUTO REC** shows the active recording in Virtual Studio.
- **Recorder** opens the shared recording controls inside Virtual Studio. Closing the dialog keeps the recorder running and the timer visible. Use **Stop & save** to finish. The saved show appears in Recordings.
- Leaving Virtual Studio releases that tab's microphone. The panel asks before navigating away from an open mic using the section menu or Sign out. Another DJ can observe the live state. An admin can end a remote session.

## Verification checklist

Run `npm test`, `npm run lint` and `npm run build`. For the following checks, use an isolated stack with disposable media, an empty push-token database and no public stream routing.

| Section | Check |
| --- | --- |
| Dashboard | Compare now-playing, recent tracks and stream address with the API and Icecast. |
| Scheduled recording | Save a padded slot, check the REC badge after reload, close the panel and verify the saved MP3. Check early stop, edited end time and an existing manual capture. |
| Queue timing | Compare two request start times with the mixer. Add a nearby show and enough requests to overrun it. Pause, seek, resume and shorten the queue to clear the warning. |
| Soundboard | Trigger a jingle while the mic is live and again with music paused. Check the saved mix, queue, title, remaining time, volume, stop and replay. A second trigger should be blocked. |
| Private studio audio | Check mic permission denial, device selection, sample playback and release. Calibrate, cancel, retry, apply and reload. Seek and switch previews, then confirm the monitor comes back. Check that these actions leave the queue and live session alone and that private test tones are absent from the listener feed. |
| Virtual Studio | Queue, play next, reorder, remove, skip, toggle AutoDJ and listen on all three qualities. Check Deck Out and the recorded mix while pausing, seeking in both directions, and resuming with a live mic. Check playback after silence, stale track changes, both mic modes, navigation and disconnect recovery. |
| Media Library | Upload and preview a test file. Change its tags and cover, search and filter, then bulk-edit and delete test tracks. |
| Playlists | Create, rename, add tracks, reorder, remove and delete. |
| Recordings | Record a known signal. Check the start and end in the saved audio, preview, edit, replace the file, search and delete. Check paging with more than 25 items. |
| Listener chat | Send a reply, confirm it appears in the studio, moderate a message and clear the test chat. |
| Announcements | Publish and remove the test banner. Verify the push form and delivery history with zero devices. |
| Analytics | Switch periods, inspect the hourly table and open listener, track and monthly CSV exports. |
| Scheduling | Create a show slot, move it, change its duration, remove it and save automation settings. Check read-only DJ access. |
| DJ Management | Create, edit, disable and delete a test account. Assign a host to a show. Open and revoke a guest invite in a separate browser profile. |

For release testing, repeat microphone checks on actual DJ hardware and Safari, use a dedicated test device for push delivery and verify playback and seeking on a staging R2 bucket. The CI storage tests use MinIO. See the [rollout plan](../infra/DEPLOY_PLAN.md) for staging and rollback drills.
