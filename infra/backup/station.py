"""Encrypted station snapshots. Only a completed, validated run gets the station tag."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

import boto3
import psycopg2
from botocore.config import Config

HOST = "radyoklasik"
MEDIA = Path("/var/media")
APP = Path("/var/radyo-data")
WORK = Path("/tmp/station")
CLOUD = Path("/tmp/shows")
ROOT = Path("/restore")
os.umask(0o077)


def run(*cmd, **kwargs):
    return subprocess.run(cmd, check=True, **kwargs)


def restic(*args, **kwargs):
    return run("restic", *args, **kwargs)


def snapshots(tag):
    data = restic("snapshots", "--host", HOST, "--tag", tag, "--json",
                  stdout=subprocess.PIPE).stdout
    return sorted(json.loads(data), key=lambda item: item["time"])


def publish(tag, *sources, validate=None):
    # Restic may write a partial snapshot even when backup exits with status 3.
    # A failed process or changed input must never become a recovery point.
    result = restic("backup", "--json", "--host", HOST, "--tag", "staging",
                    *sources, stdout=subprocess.PIPE)
    summary = json.loads(result.stdout.splitlines()[-1])
    if validate:
        validate()
    restic("tag", "--set", tag, summary["snapshot_id"], stdout=subprocess.DEVNULL)
    print(f'{tag} complete: {summary["total_files_processed"]} files, '
          f'{summary["data_added"]} new bytes, {summary["files_unmodified"]} unchanged', flush=True)


def connect():
    return psycopg2.connect(host=os.getenv("POSTGRES_HOST", "postgres"),
                            dbname=os.environ["POSTGRES_DB"], user=os.environ["POSTGRES_USER"],
                            password=os.environ["POSTGRES_PASSWORD"], connect_timeout=10)


def database_dump():
    # Copy the manifest and the logical dump from the same MVCC snapshot.
    with connect() as db, db.cursor() as cur:
        db.set_session(readonly=True, isolation_level="REPEATABLE READ")
        cur.execute("SELECT pg_export_snapshot(), to_regclass('public.\"Recordings\"'), "
                    "to_regclass('public.\"Tracks\"')")
        snapshot, shows, library = cur.fetchone()
        run("pg_dump", "-Fc", "--snapshot", snapshot, "-h", db.info.host, "-U", db.info.user,
            "-d", db.info.dbname, "-f", WORK / "database.dump",
            env=dict(os.environ, PGPASSWORD=os.environ["POSTGRES_PASSWORD"]))
        # First deploy can run before the API has created these tables.
        if shows:
            cur.execute('SELECT filename, storage FROM "Recordings"')
        recordings = cur.fetchall() if shows else []
        if library:
            cur.execute('SELECT "filePath", "artworkPath" FROM "Tracks"')
        tracks = cur.fetchall() if library else []
    return recordings, tracks


def local_file(directory, name):
    if not name or Path(name).name != name or name in (".", ".."):
        raise ValueError("Unsafe recording name")
    return directory / name


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def media_client():
    endpoint = os.getenv("R2_ENDPOINT") or f'https://{os.environ["R2_ACCOUNT_ID"]}.r2.cloudflarestorage.com'
    return boto3.client("s3", endpoint_url=endpoint, region_name=os.getenv("R2_REGION", "auto"),
                        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
                        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
                        config=Config(s3={"addressing_style": "path"}))


def archive_missing(names):
    """Keep vaulted shows independent of both the primary bucket and station retention."""
    if not names:
        return {}
    s3 = media_client()
    archived = {Path(item["paths"][0]).name for item in snapshots("show")}
    mapping = {}
    CLOUD.mkdir(exist_ok=True)
    for name in names:
        key = dict(Bucket=os.environ["R2_BUCKET"], Key="recordings/" + name)
        head = s3.head_object(**key)
        digest = head["Metadata"].get("sha256", "")
        if not re.fullmatch("[a-f0-9]{64}", digest) or head["ContentLength"] < 1:
            raise ValueError("Missing or invalid recording checksum")
        if digest not in archived:
            # Stage at most one MP3. A changed object fails validation before publication.
            path = CLOUD / digest
            try:
                s3.download_file(key["Bucket"], key["Key"], str(path))
                if path.stat().st_size != head["ContentLength"] or checksum(path) != digest:
                    raise ValueError("R2 recording failed verification")
                publish("show", path)
                archived.add(digest)
            finally:
                path.unlink(missing_ok=True)
        mapping[name] = digest
    return mapping


def fingerprint(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Missing or unsafe file: {path}")
    info = path.stat()
    if not info.st_size:
        raise ValueError(f"Empty file: {path}")
    return info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino


def track_files(media, tracks):
    for audio, art in tracks:
        for rel in [audio, art] if art else [audio]:
            path = MEDIA / rel
            if not path.is_relative_to(MEDIA):
                raise ValueError("Music file falls outside media volume")
            target = media / path.relative_to(MEDIA)
            if not target.resolve().is_relative_to(media):
                raise ValueError("Unsafe music path")
            yield target


def backup():
    if not MEDIA.is_dir() or not APP.is_dir():
        raise ValueError("Missing media or appdata volume")
    WORK.mkdir()
    try:
        recordings, tracks = database_dump()
        files = {}
        missing = []
        for name, storage in recordings:
            path = local_file(APP / "recordings", name)
            if storage == "r2" and not path.exists():
                missing.append(name)
            else:
                files[path] = fingerprint(path)
        for path in track_files(MEDIA, tracks):
            files[path] = fingerprint(path)
        mapping = archive_missing(missing)
        (WORK / "shows.json").write_text(json.dumps(mapping, sort_keys=True))

        def validate():
            if any(fingerprint(path) != stamp for path, stamp in files.items()):
                raise ValueError("A referenced file changed during backup. Retry.")
            if any((APP / "recordings" / name).exists() for name in missing):
                raise ValueError("A recording was rehydrated during backup. Retry.")

        publish("station", WORK, MEDIA, APP, validate=validate)
        print(f'{len(tracks)} tracks, {len(recordings)} recordings, {len(mapping)} vaulted remotely')
    finally:
        shutil.rmtree(WORK)


def restore(snapshot):
    # The separate recovery compose project has no live volumes or media keys.
    if os.getenv("POSTGRES_HOST") != "recovery-db":
        raise ValueError("Use the isolated recovery project")
    for target in (ROOT / "var/media", ROOT / "var/radyo-data"):
        if not target.is_dir() or any(target.iterdir()):
            raise ValueError("Restore requires two empty destination volumes")
    with connect() as db, db.cursor() as cur:
        cur.execute("SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace LIMIT 1")
        if cur.fetchone():
            raise ValueError("Restore requires an empty database")
        points = snapshots("station")
        matches = points[-1:] if snapshot == "latest" else [
            item for item in points if item["id"].startswith(snapshot) and len(snapshot) >= 8]
        if len(matches) != 1:
            raise ValueError("Missing or ambiguous completed station snapshot")
        sid = matches[0]["id"]
        restic("restore", sid, "--target", ROOT, "--verify")
        work = ROOT / WORK.relative_to("/")
        missing = json.loads((work / "shows.json").read_text())
        if missing:
            archived = {Path(item["paths"][0]).name: item["id"] for item in snapshots("show")}
            dest = ROOT / "var/radyo-data/recordings"
            if dest.is_symlink():
                raise ValueError("Unsafe recordings directory")
            dest.mkdir(exist_ok=True)
            for name, digest in missing.items():
                out = local_file(dest, name)
                if not re.fullmatch("[a-f0-9]{64}", digest):
                    raise ValueError("Invalid show digest")
                with out.open("xb") as stream:
                    restic("dump", archived[digest], CLOUD / digest, stdout=stream)
                if checksum(out) != digest:
                    raise ValueError("Restored recording checksum mismatch")
        run("pg_restore", "--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges",
            "-h", db.info.host, "-U", db.info.user, "-d", db.info.dbname, work / "database.dump",
            env=dict(os.environ, PGPASSWORD=os.environ["POSTGRES_PASSWORD"]))
        cur.execute("SELECT to_regclass('public.\"Tracks\"')")
        if cur.fetchone()[0]:
            cur.execute('SELECT "filePath", "artworkPath" FROM "Tracks"')
            for path in track_files(ROOT / "var/media", cur.fetchall()):
                fingerprint(path)
        cur.execute("SELECT to_regclass('public.\"Recordings\"')")
        if cur.fetchone()[0]:
            cur.execute('SELECT filename FROM "Recordings"')
            for (name,) in cur.fetchall():
                fingerprint(local_file(ROOT / "var/radyo-data/recordings", name))
            # Fail over to disk even when credentials or the whole media bucket are lost.
            cur.execute("""UPDATE "Recordings" SET storage='local', "storedAt"=NULL,
                           "storageError"=NULL WHERE storage IN ('r2','pending')""")
    print(f"Recovered {sid[:12]} to isolated volumes and database. Playback uses local recordings.")


def success_marker():
    # Switching targets must not inherit another repository's success timestamp.
    repo = hashlib.sha256(os.environ["RESTIC_REPOSITORY"].encode()).hexdigest()[:16]
    return Path("/backups") / f".last-success-{repo}"


def scheduled_time(now):
    hour = int(os.getenv("BACKUP_HOUR", "3"))
    if not 0 <= hour < 24:
        raise ValueError("BACKUP_HOUR must be a UTC hour from 0 to 23")
    offset = hour * 3600
    return ((now - offset) // 86400) * 86400 + offset


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["init", "once", "scheduled", "health", "snapshots", "restore", "check",
                                            "check-full", "retention", "prune"])
    parser.add_argument("snapshot", nargs="?", default="latest")
    args = parser.parse_args()
    if not os.getenv("RESTIC_REPOSITORY") or not Path(os.environ["RESTIC_PASSWORD_FILE"]).is_file():
        raise ValueError("Missing Restic configuration or password")
    if args.command == "restore":
        return restore(args.snapshot)
    marker = success_marker()
    if args.command == "health":
        if not marker.exists() or time.time() - marker.stat().st_mtime > 26 * 3600:
            raise ValueError("No successful station backup in the last 26 hours")
        return
    with open("/backups/station.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.command == "init":
            restic("init")
        elif args.command in ("once", "scheduled"):
            if args.command == "scheduled":
                due = scheduled_time(time.time())
                if marker.exists() and marker.stat().st_mtime >= due:
                    return
            backup()
            marker.touch()
        elif args.command == "snapshots":
            restic("snapshots", "--host", HOST, "--tag", "station")
        elif args.command in ("retention", "prune"):
            restic("forget", "--host", HOST, "--tag", "station", "--group-by", "host",
                   "--keep-daily", "14", "--keep-weekly", "8", "--keep-monthly", "12",
                   "--prune" if args.command == "prune" else "--dry-run")
        else:
            restic("check", *(["--read-data"] if args.command == "check-full" else []))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"Station recovery failed: {exc}", file=sys.stderr)
        sys.exit(1)
