# Private recordings and encrypted recovery

Run commands from `infra/` with Docker Compose v2.24 or newer. The existing public stream and music playout continue to use the station server. The API writes recordings locally, then uploads and verifies the tagged file. Listener requests keep the existing playback URL and play counts. The API redirects to a time-limited signed URL for verified R2 shows. A pending upload plays from disk and retries later.

Use two private R2 Standard buckets. Keep the playback bucket's development URL disabled. A 30-day expiry on `trash/` gives deleted media a short recovery window. The backup bucket must have **no automatic object expiry** on the repository prefix. Removing an old Restic pack can break new snapshots.

## Secrets and one-time setup

Use one S3-compatible Object Read & Write key per bucket. Limit each key to its own bucket. Do not use a global API key. The API can read only the media credentials. The backup job needs the repository credentials, password and access to read media that has already left local disk. The recovery project uses only repository credentials and the password.

Keep the three files below outside Git. The API also loads `.env`, so keep backup keys and the repository password out of it. Avoid printing expanded Compose configuration or container environment variables. Use `docker compose config -q` for validation.

| Local path | Contents |
| --- | --- |
| `backup-secrets/media.env` | Media bucket configuration |
| `backup-secrets/backup.env` | Private backup repository and matching S3 key |
| `backup-secrets/vault/password` | Random Restic passphrase on one line |

**Save the password separately in a password manager or secure offline location.** Reissuing an R2 key cannot recover a lost Restic password. Keep the production environment, infrastructure configuration and Git revision available for rebuilding the server. They are intentionally excluded from station snapshots.

On a new installation only, make the directories with `umask 077 && mkdir -p backup-secrets/vault`. Generate the password once with the following command. It refuses to replace an existing password.

```sh
(umask 077; set -C; openssl rand -hex 48 > backup-secrets/vault/password)
```

Use these names in `backup-secrets/media.env`. A private bucket needs no public domain. Leave `R2_PUBLIC_BASE` unset.

```dotenv
R2_ACCOUNT_ID=<cloudflare-account-id>
R2_BUCKET=radyoklasik-media
R2_REGION=auto
R2_ACCESS_KEY_ID=<media-access-key-id>
R2_SECRET_ACCESS_KEY=<media-secret>
```

Use these names in `backup-secrets/backup.env`. Give each server or environment a different prefix to keep retention and restore operations independent.

```dotenv
RESTIC_REPOSITORY=s3:https://<cloudflare-account-id>.r2.cloudflarestorage.com/radyoklasik-backups/station
AWS_DEFAULT_REGION=auto
AWS_ACCESS_KEY_ID=<backup-access-key-id>
AWS_SECRET_ACCESS_KEY=<backup-secret>
```

```sh
chmod 700 backup-secrets backup-secrets/vault
chmod 600 backup-secrets/*.env backup-secrets/vault/password
docker compose build backup
# Only when provisioning a NEW repository. Skip init on a recovery machine.
docker compose run --rm --no-deps backup /backup/backup.sh init
docker compose run --rm --no-deps backup /backup/backup.sh check
```

## Activate on the intended machine

Use these settings in `.env` after the repository is ready. Keep local pruning off through the first successful restore drill. The scheduler runs at the indicated UTC hour, catches up on startup and retries failures every five minutes. A manual backup also satisfies the current interval. Docker marks the service unhealthy if no snapshot has succeeded in 26 hours.

```dotenv
BACKUP_MODE=restic
BACKUP_HOUR=3
RECORDINGS_STORAGE=r2
RECORDINGS_PRUNE_LOCAL=false
```

```sh
docker compose config -q
docker compose run --rm backup /backup/backup.sh once
docker compose run --rm --no-deps backup /backup/backup.sh snapshots
docker compose run --rm --no-deps backup /backup/backup.sh check-full
# Recreating the API interrupts active DJ sessions. Use a maintenance window.
docker compose up -d --build --no-deps api backup
```

For a VPS use the production override from [OPERATIONS.md](OPERATIONS.md) when starting or updating services. Keep `BACKUP_MODE=legacy` for existing dump and tar installations until the encrypted repository is ready. The legacy job excludes verified R2 files. Existing dumps and archives remain readable by `backup/restore.sh`. Enabling R2 applies to future recordings. The [migration plan](R2_RECORDINGS_PLAN.md) covers existing shows, explicit verification, disk pruning and rollback.

## What a snapshot protects

- PostgreSQL holds track and recording metadata, playlists, DJ accounts, schedules, queue, history, settings and listener data. A custom-format dump and the file inventory share one PostgreSQL transaction snapshot.
- Restic encrypts and deduplicates the dump, `/var/media` and `/var/radyo-data`. These include the music library, artwork, local and pending MP3s, thumbnails, chat and announcements. The job needs scratch space for one dump and the largest offloaded recording, plus Restic's cache. There is no weekly full tar in this mode.
- An R2-only recording is fetched once per new SHA-256, checked against its size and checksum metadata and stored as an encrypted `show` snapshot. Each station snapshot includes the filename-to-digest mapping. Keep these show snapshots even after the original recording is deleted. Recovery never fetches from the playback bucket.
- Restic publishes `station` only after the backup process and referenced-file checks succeed. A missing local song, a missing required show, or a failed dump aborts the run. An incomplete `staging` snapshot is excluded from restore choices. File checks detect changes during a run but do not freeze the filesystem. Schedule during quiet periods and repeat after any active recording finishes.
- Monitor the timestamp of the newest completed snapshot and alert if it is more than 26 hours old. Check `docker compose logs --tail 100 backup`. Run `check` weekly and `check-full` periodically to read every stored pack. Run a restore drill after upgrades. A daily schedule can lose up to a day of changes, more if a run is missed.
- Retention is manual. Preview with `docker compose run --rm --no-deps backup /backup/backup.sh retention`. After reviewing a verified recovery, the `prune` command applies the policy of 14 daily, 8 weekly and 12 monthly station snapshots. It never expires `show` snapshots. Review those separately for storage and deletion obligations. Never apply a bucket-wide time limit or manually remove data packs.
- A separate private bucket protects against loss of the playback copy. Both buckets remain in one provider account. A periodic offline or independent-provider copy protects against account loss or a compromised backup writer.

## Recover to a clean environment

Start on a clean machine or use a **new** Compose project name distinct from the station. Supply `.env` with the database login variables, `backup-secrets/backup.env` and the original password. The media credentials are unnecessary. Provide room for the full music and recording collection, database, dump, cache and free space. The recovery project publishes no host ports.

```sh
docker compose run --rm --no-deps backup /backup/backup.sh snapshots
project="rk-recovery-$(date +%Y%m%d%H%M%S)"
recover() { docker compose -p "$project" -f docker-compose.recovery.yml "$@"; }
recover build restore
recover run --rm restore latest
# Or use a selected station ID instead of latest on a fresh project.
recover exec -T recovery-db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "\dt"'
recover ps
```

The restore refuses a populated destination. It verifies the file contents, rehydrates missing shows, restores the database transactionally and checks the referenced media. Recovered recording rows use local playback so they work without R2. Restoring to another project leaves the live services untouched. If verification fails, keep that project for diagnosis and retry in a new project.

Before any cutover, check row counts, representative MP3 hashes, seeking, schedules and the emergency playlist. The recovered volumes are named `${project}_pgdata`, `${project}_media` and `${project}_appdata`. To bring them online on a replacement host, stop the recovery database first. Use the same project name with the normal stack, the same database login and `RECORDINGS_STORAGE=local` initially. Never attach the PostgreSQL volume to two running database containers. Keep the old environment for rollback and plan the DNS/stream switch separately.

For a disposable local simulation, run `./backup/test/drill.sh`. It creates isolated PostgreSQL databases, a private MinIO service and synthetic fixtures, exercises incremental snapshots and restores, and removes only the temporary project. CI uses this path without any Cloudflare credentials. For the [R2 price schedule](https://developers.cloudflare.com/r2/pricing/), count both buckets, history, trash and any other usage in the same account.
