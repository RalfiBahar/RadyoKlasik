#!/bin/sh
# Local rehearsal only. Never inherit station database URLs, profiles or keys.
set -eu
cd "$(dirname "$0")/.."
umask 077
file=rehearsal/.env
secret() { openssl rand -hex 24; }
if [ ! -f "$file" ]; then
  case "${1:-start}" in
    start|check) ;;
    *) echo "No rehearsal yet. Start it with scripts/rehearsal.sh start." >&2; exit 1 ;;
  esac
  db=$(secret)
  temp=$(mktemp rehearsal/.env.XXXXXX)
  trap 'rm -f "$temp"' EXIT
  cat > "$temp" <<ENV
ADMIN_USERNAME=rehearsal
ADMIN_PASSWORD=$(secret)
SECRET_KEY=$(secret)
SHARED_SECRET_KEY=$(secret)
INTERNAL_API_SECRET=$(secret)
POSTGRES_DB=rehearsal
POSTGRES_USER=rehearsal
POSTGRES_PASSWORD=$db
DATABASE_URL=postgres://rehearsal:$db@postgres:5432/rehearsal
ICECAST_HOSTNAME=localhost
ICECAST_ADMIN_PASSWORD=$(secret)
ICECAST_SOURCE_PASSWORD=$(secret)
LIVE_HARBOR_PASSWORD=$(secret)
MINIO_ROOT_PASSWORD=$(secret)
AUTOPILOT_DEFAULT=true
STATION_NAME=Private rehearsal
STREAM_DOMAIN=localhost
API_DOMAIN=localhost
CADDY_EMAIL=rehearsal@localhost.invalid
ENV
  mv "$temp" "$file"
fi
compose() {
  env -i HOME="$HOME" PATH="$PATH" DOCKER_CONFIG="${DOCKER_CONFIG:-$HOME/.docker}" \
    docker compose -p rk-rehearsal --env-file "$file" -f docker-compose.yml \
    -f docker-compose.prod.yml -f docker-compose.rehearsal.yml "$@"
}
check() {
  compose config --format json | python3 rehearsal/check.py
}
case "${1:-start}" in
  check) check ;;
  start)
    check
    compose up -d --build --wait --wait-timeout 180
    echo 'Listener http://localhost:8787/    Studio http://localhost:8787/panel/studio'
    echo 'Local login in infra/rehearsal/.env (ADMIN_USERNAME and ADMIN_PASSWORD).'
    ;;
  status) compose ps ;;
  stop) compose stop ;;
  *) echo 'Usage: scripts/rehearsal.sh [start|stop|status|check]' >&2; exit 2 ;;
esac
