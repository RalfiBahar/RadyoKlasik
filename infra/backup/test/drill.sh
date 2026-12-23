#!/bin/sh
# Completely separate Compose project, local MinIO only. No station env/volume access.
set -eu
cd "$(dirname "$0")/../.."
umask 077
temp=$(mktemp -d)
DRILL_NAME="rk-drill-$(openssl rand -hex 8)"
export DRILL_NAME
mkdir -p "$temp/backup/test" "$temp/backup-secrets/vault"
cp docker-compose.recovery.yml "$temp"
cp backup/test/drill.yml "$temp"
cp backup/Dockerfile backup/backup.sh backup/station.py "$temp/backup"
cp backup/test/fixtures.py "$temp/backup/test"
cp liquidsoap/test-media/test-tone-c4.mp3 "$temp/tone.mp3"
cd "$temp"
echo POSTGRES_PASSWORD=drill-password > .env
openssl rand -hex 32 > backup-secrets/vault/password
cat > backup-secrets/backup.env <<EOF
RESTIC_REPOSITORY=s3:http://minio:9000/drill-backup/$DRILL_NAME
AWS_DEFAULT_REGION=us-east-1
AWS_ACCESS_KEY_ID=drill
AWS_SECRET_ACCESS_KEY=drill-minio-pass
EOF
cat > backup-secrets/media.env <<EOF
R2_ENDPOINT=http://minio:9000
R2_REGION=us-east-1
R2_BUCKET=drill-media
R2_ACCESS_KEY_ID=drill
R2_SECRET_ACCESS_KEY=drill-minio-pass
EOF
compose() { docker compose -p "$DRILL_NAME" -f docker-compose.recovery.yml -f drill.yml "$@"; }
cleanup() {
  compose down -v
  cd /
  rm -rf "$temp"
}
trap cleanup EXIT
job() { compose run --rm -T --no-deps job "$@"; }
fixture() { job python3 /backup/test/fixtures.py "$1"; }
backup() { job sh /backup/backup.sh "$1"; }
compose build job restore
compose up -d --wait source minio recovery-db
fixture seed
backup init
if compose run --rm -T --no-deps -e RESTIC_PASSWORD_FILE=/etc/hostname job sh /backup/backup.sh snapshots; then
  echo "Opened repository with the wrong password" >&2
  exit 1
fi
if backup health; then echo 'Reported success before the first snapshot' >&2; exit 1; fi
job python3 /backup/station.py scheduled
backup health
# A restarted scheduler should skip an already completed interval.
job python3 /backup/station.py scheduled
fixture change
backup once
fixture verify
# A missing required local source must fail without publishing a recovery point.
if backup once; then echo 'Accepted a missing source file' >&2; exit 1; fi
backup retention
backup check-full
compose run --rm -T --no-deps restore latest
compose run --rm -T --no-deps --entrypoint python3 restore /backup/test/fixtures.py restored
if compose run --rm -T --no-deps restore latest; then echo 'Overwrote a recovered volume' >&2; exit 1; fi
echo "PASS: incremental station snapshots, integrity, isolated recovery and overwrite protection"
