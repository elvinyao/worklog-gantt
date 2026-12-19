# Worklog Gantt

Self-hosted WBS Gantt & Kanban board built with Python 3.13, FastAPI, SQLite, and vanilla ES modules (Japanese / Chinese bilingual UI, Light / Dark themes).

## Features

- **WBS Gantt & Constraints**: Big task groups with child lanes and temporary top-level tasks, working-day scheduling skipping weekends and configurable holidays, strict overlap & parent-containment validation, drag/resize with live date pill, and weekend/holiday hide toggles with gap dividers.
- **Interactive UX**: Collapsible group summary bars with completion progress, smart selection → quick-add linkage, independently resizable left-table columns with double-click auto-fit, 1-click status cycling (`todo` → `in_progress` → `done`), legend click-to-highlight filtering, keyboard shortcuts (`Enter`, `Delete`/`Backspace`, `Esc`), and `Ctrl/Cmd + wheel` zoom / `Shift + wheel` pan.
- **Snapshots & RBAC**: Immutable Push snapshots viewable by version list or date picker, admin full editing vs. read-only member access (members can customize their own color and password).
- **Persistence & Backups**: SQLite (WAL), live-reloaded `holidays.json`, automatic daily rolling backups, and UI `.db` / `.json` backup & restore.

## Quick Start (Docker Compose)

```bash
cp .env.example .env   # optional: customize port, timezone, admin password
docker compose up -d
```

Open <http://localhost:8000> in your browser.

To stop:

```bash
docker compose down
```

## Default Login Credentials

Seeded on first startup when `./data/wbs.db` does not exist (`SEED_DEMO_DATA=true`):

| Role | Username | Password |
| --- | --- | --- |
| Admin | `admin` | `admin123` (or `ADMIN_PASSWORD`) |
| Member | `member_a` | `user123` |
| Member | `member_b` | `user123` |
| Member | `member_c` | `user123` |

Change the default passwords (or set `ADMIN_PASSWORD` in `.env` before first launch) in production.

## Data Persistence

All runtime state is stored under `./data` (mounted at `/data` in the container):

- `./data/wbs.db` — SQLite database (WAL mode) storing users, sessions, task types, tasks, and immutable Push snapshots.
- `./data/holidays.json` — JSON array of `YYYY-MM-DD` holiday dates. Can be edited in Admin Settings or modified directly on the host; external edits take effect immediately.

## Backups & Restore

- **Automatic daily rolling backups**: Saved in `./data/backups/` as `wbs-YYYY-MM-DD.db` and `holidays-YYYY-MM-DD.json`. Old backups are pruned automatically after `BACKUP_RETENTION_DAYS` (default `30`).
- **UI Backup & Restore**: Admins can open **Admin Settings → Backup & Restore** to trigger an on-demand rolling backup, download a consistent SQLite `.db` or full portable `.json` export, download individual rolling backup files, or upload a `.db` / `.json` file to restore (a pre-restore safety backup is automatically saved in `./data/backups/`).

## Environment Variables

See [`.env.example`](.env.example) for a ready-to-copy template:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8000` | Host port mapped to container port `8000` (used by `docker-compose.yml`) |
| `TZ` | `Asia/Tokyo` | Timezone for working-day calculations, snapshot dates, and backups |
| `DATA_DIR` | `/data` | Directory storing `wbs.db`, `holidays.json`, and `backups/` |
| `BACKUP_RETENTION_DAYS` | `30` | Days to retain automatic daily rolling backups |
| `SESSION_TTL_DAYS` | `30` | Login session cookie lifetime in days |
| `ADMIN_USERNAME` | `admin` | Initial admin username seeded on fresh DB |
| `ADMIN_PASSWORD` | `admin123` | Initial admin password seeded on fresh DB |
| `SEED_DEMO_DATA` | `true` | Seed demo members, task types, sample tasks, and initial snapshot on fresh DB |

## Development & Testing (`uv` + Python 3.13)

Requires Python 3.13 and [`uv`](https://docs.astral.sh/uv/):

```bash
uv sync
uv run uvicorn backend.main:app --reload
uv run pytest
```
