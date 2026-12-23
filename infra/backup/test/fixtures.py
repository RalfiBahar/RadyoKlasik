"""Synthetic station data for the disposable drill project only."""
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, "/backup")
import station as s

tone = Path("/tone.mp3").read_bytes()
phase = sys.argv[1]
if phase == "restored":
    assert "R2_ACCESS_KEY_ID" not in os.environ
    root = Path("/restore/var")
    assert (root / "media/tracks/song.mp3").read_bytes() == tone * 10
    assert (root / "media/artwork/cover.jpg").read_bytes() == b"cover"
    assert (root / "radyo-data/chatHistory.json").read_text() == "[]"
    assert (root / "radyo-data/announcement.txt").read_text() == "new"
    assert (root / "radyo-data/thumbnails/show.png").read_bytes() == b"art"
    with s.connect() as db, db.cursor() as cur:
        cur.execute('SELECT title FROM "Tracks"')
        assert cur.fetchall() == [("second",)]
        cur.execute('SELECT filename, storage FROM "Recordings"')
        rows = cur.fetchall()
        assert len(rows) == 3
        for name, storage in rows:
            assert storage == "local"
            assert (root / "radyo-data/recordings" / name).read_bytes() == tone
    print("All artwork, chat, metadata, audio and local playback flags match")
    sys.exit(0)

name = os.environ["DRILL_NAME"] + ".mp3"
bucket = os.environ["R2_BUCKET"]
s3 = s.media_client()
key = dict(Bucket=bucket, Key="recordings/" + name)
announcement = s.APP / "announcement.txt"
if phase == "seed":
    if bucket == "drill-media":
        s3.create_bucket(Bucket=bucket)
        s3.create_bucket(Bucket="drill-backup")
    for folder in [s.MEDIA / "tracks", s.MEDIA / "artwork", s.APP / "recordings", s.APP / "thumbnails"]:
        folder.mkdir()
    (s.MEDIA / "tracks/song.mp3").write_bytes(tone * 10)
    (s.MEDIA / "artwork/cover.jpg").write_bytes(b"cover")
    (s.APP / "thumbnails/show.png").write_bytes(b"art")
    (s.APP / "chatHistory.json").write_text("[]")
    announcement.write_text("original")
    with s.connect() as db, db.cursor() as cur:
        cur.execute('CREATE TABLE "Tracks" (title text, "filePath" text, "artworkPath" text)')
        cur.execute('INSERT INTO "Tracks" VALUES (%s,%s,%s)', ("first", "tracks/song.mp3", "artwork/cover.jpg"))
        cur.execute('CREATE TABLE "Recordings" (filename text, storage text, "storedAt" timestamp, "storageError" text)')
        for filename, mode in [("local.mp3", "local"), ("waiting.mp3", "pending"), (name, "r2")]:
            cur.execute('INSERT INTO "Recordings" VALUES (%s,%s,now(),null)', (filename, mode))
            if mode != "r2":
                (s.APP / "recordings" / filename).write_bytes(tone)
    s3.put_object(**key, Body=tone, Metadata={"sha256": s.checksum(Path("/tone.mp3"))},
                  ContentType="audio/mpeg", IfNoneMatch="*")
elif phase == "change":
    announcement.write_text("new")
    with s.connect() as db, db.cursor() as cur:
        cur.execute('UPDATE "Tracks" SET title=%s', ("second",))
elif phase == "verify":
    points = s.snapshots("station")
    assert len(points) == 2 and len(s.snapshots("show")) == 1
    assert points[1]["summary"]["data_added"] < points[0]["summary"]["data_added"]
    assert points[1]["summary"]["files_unmodified"] >= 5
    assert s.restic("dump", points[0]["id"], announcement, stdout=subprocess.PIPE).stdout == b"original"
    (s.APP / "recordings/local.mp3").unlink()
    s3.delete_object(**key)
    print("Older version intact. Source MP3s removed for disaster drill.")
else:
    raise ValueError("Unknown fixture command")
