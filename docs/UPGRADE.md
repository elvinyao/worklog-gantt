# Upgrade & Rollback

All state lives in `./data` (`wbs.db`, `holidays.json`, `backups/`). The container is disposable; upgrading means replacing the image and restarting.

## Before you upgrade

1. Read the entries in [CHANGELOG.md](../CHANGELOG.md) between your version and the target, especially lines marked **Upgrade note**. Your current version is shown in the page header and at `GET /api/version`. Coming from a build without a version number (before 0.2.0)? [RELEASE_NOTES.md](RELEASE_NOTES.md) summarises that upgrade.
2. Nothing else is required: when the new release changes the database layout, it copies the database to `./data/backups/pre-upgrade-s<old>-to-s<new>-<timestamp>.db` before touching it. The five newest such copies are kept.

## Upgrade

Prebuilt image (published to GHCR when a `vX.Y.Z` tag is pushed):

```bash
IMAGE_NAME=ghcr.io/elvinyao/worklog-gantt IMAGE_TAG=0.3.0 docker compose pull
```

```bash
IMAGE_NAME=ghcr.io/elvinyao/worklog-gantt IMAGE_TAG=0.3.0 docker compose up -d
```

Put `IMAGE_NAME` / `IMAGE_TAG` in `.env` to avoid repeating them. Pin a version tag rather than `latest` so a restart never upgrades by surprise.

From source:

```bash
make deploy
```

Then check the result:

```bash
curl -s http://127.0.0.1:8000/api/health
```

`"status": "ok"` with the expected `version` means the upgrade is complete.

## What the server checks at startup

| Situation | Behaviour |
| --- | --- |
| Database layout older than the release | `pre-upgrade-*` copy is written, then the migration runs |
| Database layout matches | Starts normally, no copy |
| Migration fails | Server refuses to start; the log names the `pre-upgrade-*` copy to roll back to. Restarts retry the migration but keep that first copy (it is the only one taken before anything changed) |
| Pre-upgrade copy cannot be written (disk full, permissions) | Server refuses to start; the database is not changed |
| Database was written by a **newer** release, or its `schema_version` is unreadable | Server refuses to start; nothing in `./data` is created or changed |

With `restart: unless-stopped` a refused start repeats until you intervene; run `docker compose stop` before rolling back.

A refused start shows in `docker compose logs` as `Startup aborted: …`. The container exits instead of serving a half-migrated database.

## Rollback

Use this when a new release misbehaves or a migration failed.

1. Stop the container: `docker compose stop`.
2. Keep the current database for later inspection, then put the pre-upgrade copy in its place. Remove the `-wal` / `-shm` side files so the old journal is not replayed onto the restored file:

   ```bash
   mv data/wbs.db data/wbs.db.failed
   ```

   ```bash
   rm -f data/wbs.db-wal data/wbs.db-shm
   ```

   ```bash
   cp data/backups/pre-upgrade-s0-to-s1-20261226-101500.db data/wbs.db
   ```

3. Start the **previous** release (`IMAGE_TAG=<previous version>`, or check out the previous tag and `make redeploy`).

Changes made after the upgrade are not in the pre-upgrade copy. Session tokens are stripped from every backup, so everyone signs in again after a rollback.

Restoring a `.db` through **Admin Settings → Backup & Restore** also works for backups from the same or an older release; a backup taken by a newer release is rejected with `INVALID_BACKUP`.

## Health endpoint

`GET /api/health` needs no sign-in and is what the container `HEALTHCHECK` calls.

```json
{
  "status": "ok",
  "version": "0.3.0",
  "database": "ok",
  "schema_version": 6,
  "loops": { "maintenance": "running", "reminders": "running" }
}
```

| Field | Values |
| --- | --- |
| `status` | `ok`; `degraded` (HTTP 200: a background loop's latest pass raised, it will retry); `error` (HTTP 503: database unusable or a loop has stopped) |
| `database` | `ok` / `error` |
| `loops.maintenance` | Daily backup, recurring-task generation and daily snapshot (hourly check) |
| `loops.reminders` | Reminder dispatch (every minute) |

Loop values are `running`, `failing`, `stopped`, or `not_started`.

## Cutting a release (maintainers)

1. Set the version in `backend/__init__.py` and `pyproject.toml`, and add the matching `## [X.Y.Z] - date` section at the top of `CHANGELOG.md` (`tests/test_release.py` fails when the three disagree).
2. If `run_migrations()` changed the stored layout, bump `SCHEMA_VERSION` in `backend/core/db.py`.
3. Run `make check`, commit, then tag `vX.Y.Z` and push the tag. `.github/workflows/release.yml` re-runs the gate and publishes `ghcr.io/<owner>/worklog-gantt:X.Y.Z`, `:X.Y` and `:latest` for `linux/amd64` and `linux/arm64`.
