# Virtual Studio DJ guide

Open **Virtual Studio** and put on headphones. On the local stack, use the [studio](http://api.localhost/panel/studio) and [MP3 stream](http://stream.localhost/stream). These addresses control and play the local station. Check which station you are connected to before a show.

## Before going live

1. In **Microphone**, open **Private mic check** and allow browser access. Choose your input, speak at show volume and watch the peak meter. Lower the input if it turns red. This meter reads the microphone before the station applies **Mic gain**.
2. Choose **Record a 5 s sample**. Play it back and check for noise or distortion. You can stop early or record again. The sample stays in this tab. Closing the check releases the microphone and discards the sample.
3. Choose **Use this input** to remember the device for your next live session in this browser. **Close** keeps the previous choice. Neither button goes live. If you unplug the saved mic, open the check and select another one.
4. Under **Monitor**, choose **Calibrate lead**. Keep the tab open for about eight seconds. The browser sends four generated pulses through a private mixer input. Calibration uses no microphone audio and the tones never enter the broadcast. Only one DJ can measure at a time.
5. Review **Suggested lead**. The spread shows how far apart the four delay readings were. Choose **Use** to apply the median rounded to 0.05 seconds, or **Dismiss** to keep your setting. If the readings vary by more than 0.15 seconds, retry on a stable connection. The test estimates the audio path to the mixer. It cannot measure your physical headphones, mic or reaction time. Check the result in a rehearsal recording.

### Preview a song privately

In **Station library**, click the headphones beside a track. Use the preview’s own play, pause, position and volume controls. Selecting another track replaces the preview. **Stop preview** or reaching the end restores the monitor. Starting a mic check closes the preview and mutes the monitor until the check is closed.

Previewing, seeking in the preview and calibrating leave the on-air song and queue untouched. Use **+ Add** or **Play next** when you want the song to air. Wear headphones so an open live mic cannot pick up sound from your speakers.

## What you hear

| Control | What reaches your headphones | When to use it |
| --- | --- | --- |
| **Deck Out** | The current music file, 1.65 seconds ahead of the mixer by default. It leaves out your voice, the music reduction under speech and the outgoing half of a crossfade. | Speak on the beat you hear in your headphones. |
| **Listen** | The finished broadcast, including your voice, after buffering. | Check the station before and after speaking. Hearing your own delayed voice can throw off your timing. |
| **Vol** | Adjusts the headphone monitor only. | Set a comfortable listening level. Use **Mic gain** and **Duck level** to adjust the broadcast. |

Music plays on the station server. The browser sends mic audio in short packets to the server, where FFmpeg converts it and Liquidsoap mixes it with the music. Icecast delivers the mix as MP3 (128 kbps), HD AAC (192 kbps) or low-bandwidth AAC (64 kbps). HLS delivers the same mix in four-second segments. Each listener's device buffers audio independently.

### Speak on the beat

In a local Chrome test, a synthetic mic signal reached the mix about **1.5 seconds** after it was sent. The MP3 player ran about **8.4 seconds** behind the mix. That made it about **10 seconds** from speaking to hearing the result in that player. Network conditions, hardware, browser and stream format can change both delays.

Turn on **Monitor → Deck Out**. The black line shows the station position. The amber line shows the headphone cue. With the default lead of 1.65 seconds, you hear **0:30** while the station plays **0:28.35**. Speak when you hear the beat. Deck Out already gives you the head start. The listener's buffer delays the finished mix together.

Allow a couple of seconds after turning the mic on before your first words. Leave the mic open for another two seconds after your last words.

### Adjust for your headphones and connection

1. On a rehearsal station, start the recorder, use **Autofeed** and turn on the mic. Say a short word in time with a clear beat several times. Check the saved recording.
2. Under **Deck Out lead**, use the slider or the **−** and **+** buttons. Each step is 0.05 seconds. If your voice lands **late**, increase the lead. If it lands **early**, decrease it. For example, if your voice is 0.10 seconds late at 1.65 seconds, try 1.75 seconds.
3. Repeat the check after switching headphones or networks. The setting is saved for your account in this browser. **Reset** restores the station default. Zero follows the mixer, with no advance.

Adjusting the lead moves only the headphones and amber cue. Pausing holds the exact station cue. The lead applies again on resume. At a song change, the monitor starts partway into the incoming file to stay ahead. If the lead exceeds the remaining music, the monitor waits for the next song.

## Run a show

1. In the library, choose **+ Add** to queue songs. **Play next** puts a song first in line. **Skip** advances immediately. Keep **Autoplay** on for automatic music when your queue runs out. Turning it off allows the current and queued music to finish and can leave silence.
2. Turn on **Deck Out**. Set **Autofeed** on to speak over music. The music stays lower while the mic is connected, including between sentences. **Duck level** sets how much music remains. With **Autofeed** off, only the mic goes out and the song keeps advancing behind it.
3. To save the programme, check for **AUTO REC** or start the recorder before your introduction. Click the microphone, grant browser access and check **LIVE** and the mic meter. Keep the studio open while speaking. Navigating away releases the microphone.
4. For a speech break without music, open the mic first and choose **Pause music**. To bring music back underneath your voice, use **Autofeed** on and **Resume music**. Closing the mic also releases a paused song.
5. Finish your sign-off, leave a short tail, turn the mic off and check that the music is back. Stop a manual recording or let **AUTO REC** finish. Switch to **Listen** to check the broadcast after its buffer catches up.

## Time the next break

Open **Next**. Each row estimates when a track starts and finishes in station time. Crossfades overlap the end of one track with the start of the next. **Queued** adds the full lengths of requested tracks. **Requests finish** accounts for the current playhead and those overlaps. The AutoDJ rows show what could follow the requests.

If the requests run into the next slot, **Over by** tells you how much to trim. Remove a request or choose a shorter track. The warning leaves playback alone. The clock updates after a seek or queue change. Estimates disappear while music is paused and stop at the first unknown duration. Leave a little room for transitions and your sign-off.

## Play a jingle over a song

1. Upload a short clip in **Media Library** and set its type to **Jingle**. The same clips are available to AutoDJ when automatic jingles are enabled under **Scheduling**.
2. To audition it privately, use the headphones in **Station library**. In **Virtual Studio**, open **Jingle soundboard** and set the volume before playing. The default is 80%.
3. **Tapping a pad broadcasts the clip immediately.** The music dips while the jingle plays. The song keeps its place in the queue and continues playing, or stays paused if you paused it. You can talk over the jingle.
4. Watch the countdown or press **Stop jingle** to cut only the clip. One pad can play at a time. **Listen** and the saved programme include the jingle. **Deck Out** plays only the song.

## Pause and move within a song

**These controls change the music for everyone listening and for the recording.** Admins and DJs can use them on library songs from the queue or AutoDJ. A pause holds the song while the live mic and stream keep running. With no mic, listeners hear silence.

- Hover over the waveform to preview a time. Click to jump or drag and release to commit one jump. Press **Escape** before release to cancel. On touchscreens, drag horizontally. With the waveform focused, left and right arrows move five seconds at a time.
- For a precise start, pause, move the playhead and choose **Resume music** when ready. **Skip** releases the pause and advances to the next track. A jump on playing audio is audible.
- Pause and seek briefly lock during a crossfade. If a song changes during a drag, choose the time again on the new song.
- If the mic disconnects, the music resumes. With no mic, the station also resumes after a minute without an admin or DJ studio checking in. Resume deliberately before leaving the studio.

## Record the broadcast

### Schedule a recording

1. As an admin, open **Scheduling**. Create or edit a show or playlist block. Choose the station date and time and select **Every week** or **One time**.
2. Enable **Record automatically**. **Start early** and **End late** each accept 0–30 whole minutes. Check the full recording window, including padding, against the station limit of six hours by default. Save and look for **REC** on the calendar.
3. The server records the station mix with the panel closed. Go live separately if you want to speak. During capture, open **AUTO REC** to see the planned stop time. **Stop & save** ends this occurrence early. A weekly slot is still armed for next week.
4. Find the file under **Recordings** by the slot, show or playlist title. Verify the start and end before sharing it.

There is one recorder. A manual recording already in progress takes priority. If it ends during the show, the scheduler can capture the remaining portion. Avoid overlapping shows. For back-to-back recordings the show boundary takes priority over overlapping padding. Disabling automatic recording or deleting the slot stops its active capture.

### Record manually

1. As an admin or DJ, open **Recorder** at the top of Virtual Studio. Set the title, subtitle and artwork. Choose **Start recording** and check that the red **REC** timer is moving.
2. Close the dialog. The shared station recorder keeps capturing the mixed MP3 feed, including music, voice, jumps and any silence. Your headphone volume and monitor selection have no effect on the file.
3. After the sign-off, open the red timer and choose **Stop & save**. Wait for the saved confirmation. Open **Recordings** and play the beginning and end to check the file. The default recording limit is six hours.

Only one station recording can run at a time. Check the existing title and timer before stopping it. For rehearsal, use the local station, since saved programmes can appear in the station archive.
