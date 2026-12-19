# Worklog Gantt

Self-hosted WBS Gantt & Kanban board built with Python 3.13, FastAPI, SQLite, and vanilla ES modules (Japanese / Chinese bilingual UI, Light / Dark themes).

## Features

- **WBS Gantt & Multi-Scale Timeline**: Parent tasks (`親タスク` / `父任务`) with child lanes (`子タスク` / `子任务`) and top-level temporary tasks, `日/週/月/四半期` (`日/周/月/季度`) timeline scales with sticky month/year headers, weekend/holiday hide toggles with gap dividers, overdue outline highlight, and live floating drag date pill.
- **Scheduling & Keyboard UX**: Working-day scheduling with overlap & parent-containment validation, boundary flush-stop drag with silent amber container flash, arrow-key scheduling (`←/→` move, `Shift+←/→` resize, `↑/↓` row/lane), collapsible parent summary bars with completion progress, independently resizable left-table columns with double-click auto-fit, smart selection → quick-add target linkage, 1-click status cycling (`todo` → `in_progress` → `done`), legend click-to-highlight filtering, and `Ctrl/Cmd + wheel` zoom / `Shift + wheel` pan.
- **Concurrency, Archive & Snapshots**: Optimistic concurrency (`board_rev`), soft archive with 2-click confirmation and Undo (plus Archived manager), automatic daily snapshots alongside manual Push snapshots, and atomic whole-board or single-task snapshot restore (automatically saving a `pre_restore` safety snapshot).
- **Structured Holidays & Conflict Repair**: Named `statutory` and `company` holidays (built-in 2025–2028 Japanese holidays), Shift_JIS / UTF-8 CSV import, 1-click Google Calendar iCal sync, and 1-click conflict repair if holiday changes cause drift.
- **Recurring Cron Tasks**: Standard 5-field cron rules with live preview, automatic non-working-day snapping, and horizon materialization (`↻` badge).
- **Parent-Child Templates**: Create/edit reusable `親タスク` + `子タスク` (`父任务` + `子任务`) templates, save any existing `親タスク` as a template, and apply with a chosen start date.
- **RBAC & Backups**: Admin full editing vs. read-only member access (members can customize their own color and password), SQLite (WAL), live-reloaded `holidays.json`, daily rolling backups, and UI `.db` / portable JSON v2 backup & restore (backward-compatible with v1 backups).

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

- `./data/wbs.db` — SQLite database (WAL mode) storing users, sessions, task types, tasks (including archived & recurring metadata), snapshots, recurring cron rules, and parent-child templates (auto-migrated non-destructively on startup).
- `./data/holidays.json` — Named `{statutory, company}` holiday store (also backward-compatible with legacy flat `["YYYY-MM-DD"]` arrays). Editable in Admin Settings (UI, CSV, Google sync, or raw JSON) or directly on the host; external edits take effect immediately.

## Backups & Restore

- **Automatic daily rolling backups**: Saved in `./data/backups/` as `wbs-YYYY-MM-DD.db` and `holidays-YYYY-MM-DD.json`. Old backups are pruned automatically after `BACKUP_RETENTION_DAYS` (default `30`).
- **UI Backup & Restore**: Admins can open **Admin Settings → Backup & Restore** to run an on-demand rolling backup, download a consistent SQLite `.db` or portable JSON export (`format_version: 2`, covering tasks, archived items, snapshots, recurring rules, templates, and named holidays), download rolling backup files, or upload `.db` / `.json` (supports both v1 and v2 JSON formats) to restore with an automatic pre-restore safety backup.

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
| `GOOGLE_HOLIDAYS_ICS_URL` | Google JP Holidays iCal URL | Optional override iCal feed URL for 1-click Google Calendar holiday sync |

## Development & Testing (`uv` + Python 3.13)

Requires Python 3.13 and [`uv`](https://docs.astral.sh/uv/):

```bash
uv sync
uv run uvicorn backend.main:app --reload
uv run pytest
```
