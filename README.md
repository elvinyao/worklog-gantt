# Worklog Gantt

Self-hosted WBS Gantt board built with Python 3.13, FastAPI, SQLite, and vanilla ES modules (Japanese / Chinese / English UI, Light / Dark themes).

## Features

- **WBS Gantt & Multi-Scale Timeline**: Parent tasks (`親タスク` / `父任务`) with child lanes (`子タスク` / `子任务`) and top-level temporary tasks, `日/週/月/四半期` (`日/周/月/季度`) timeline scales with sticky month/year headers, weekend/holiday hide toggles with gap dividers, overdue outline highlight, and live floating drag date pill.
- **Scheduling & Keyboard UX**: Working-day scheduling with overlap & parent-containment validation, boundary flush-stop drag with silent amber container flash, edge auto-scrolling during drags, arrow-key scheduling (`←/→` move, `Shift+←/→` resize, `↑/↓` row/lane move or reorder), collapsible parent summary bars with DB-persisted auto-averaged completion progress (`0–100%`), per-task-type solid colors with a 50% white translucent overlay over the completed left portion (`0% → progress%`) while remaining work stays vivid (preserving the left owner stripe and solid type legend swatches), release/event **Milestone** (`🚩 マイルストーン` / `🚩 里程碑`) toggle with crimson diamond/flag markers, overflowing right-side title pills, vertical dashed reference lines, and non-shrinking far-left row flags in the left table (always visible even when the task column is narrow, without duplicating inline flags), default read-only Edit Mode toggle after login for admins (with full audit logging of actor, IP, and timestamp across board and admin operations), Today positioned toward the left (~2 weeks prior visible in day scale, left 1/3 in week/month/quarter scales), read-only status indicators on bars/left table (editable inside Task Detail Modal), UUID task IDs with shareable `?task=<id>` URLs and 1-click copy-link button, top default placement (Row 0 / Lane 0) for newly created top-level tasks, child tasks, and applied templates with start dates anchored to today (clamped inside parent bounds for children, while recurring cron occurrences pack cleanly in series), true vertical reordering & insert-anywhere placement (drag any task bar directly to top/between/bottom boundaries or drag any left-table row/6-dot `⋮⋮` grip to promote temp tasks, parent groups, or child lanes to #1, reorder across overlapping dates, or split merged rows), independently resizable left-table columns with double-click auto-fit, smart selection → quick-add target linkage, combinable Member × Type × Status legend filters with shareable URL query params (`?owner=...&status=...&type=...`), language & password settings in a left-sidebar **設定 / 管理設定** modal (normal users see Display + Password; admins see grouped Board / System / Personal sections), comfortable default typography & control sizing with a 3-tier **Display Size** switcher (`コンパクト` / `標準` / `大きめ` · `紧凑` / `标准` / `大号`, persisted per browser via `wbs_ui_scale`), `Cache-Control: no-cache` on `/` and `/static/*` for instant frontend updates after deploy, a version pill (`v0.3.0 (YYYY-MM-DD HH:MM)`: release version plus build time, via `/api/version`) on both the login card and top header so you can confirm the running build at a glance, `Ctrl/Cmd + wheel` zoom / `Shift + wheel` pan, and a **show all tasks** button (`⤢`) that picks the scale and column width fitting the whole plan.
- **Multiple Boards**: One instance can hold up to 50 independent boards (for example one per project). Each board has its own tasks, archive, snapshots, recurring rules and revision counter; users, task types, holidays, templates and notification channels are shared. Administrators create, rename and archive boards from the board selector in the header (members see the selector once there is more than one board). The address carries the board as `?board=<id>`; an address without it opens the default board, so links from before keep working. An archived board stays readable but cannot be edited and no longer gets daily snapshots, recurring tasks or reminders; the default board cannot be archived, and boards are never deleted. A notification channel reports on all boards unless specific ones are ticked in its settings, and a digest covering several boards has one section per board.
- **Undo / Redo**: In edit mode administrators get `↶` / `↷` buttons next to the edit switch (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z` or `Ctrl+Y`) covering up to 30 of their own steps in the current page session: creating, editing, moving, reordering and deleting tasks, changing a task's level, and applying a template. Undo only works while your edits are the latest ones — if anyone else changed the board in between, the step is refused and the history is emptied, so undo never overwrites other people's work. Archiving, snapshot restores and settings changes are not undoable (they empty the history too); reloading the page starts a new history.
- **Tablet & Phone Layouts**: Below 1056px the toolbar keeps scale, ±1M and Today and opens the rest with `⋯`, and quick add becomes a `＋ Add` popover. The legend is one row at every width and scrolls sideways when the chips do not fit. Below 672px the board is read-only (no dragging or quick add; the task dialog still follows the edit switch) with the header actions in a `☰` menu and the filters behind a `Filter` button. Touch screens get 44px-high controls.
- **Search & Saved Views**: A search box at the right end of the legend bar (press `/` to focus) highlights tasks whose name contains every typed word, ignoring case and full-width / half-width differences; it combines with the type / status / owner chips and is kept in the URL (`?q=`). The `Views` menu next to it saves the current filter combination under a name and re-applies it with one click. Saved views are stored in the browser (per person, per device), not on the server.
- **Archive, Concurrency & Snapshots**: Optimistic concurrency (`board_rev`), n8n-style archive filter (`アーカイブ済み` / `已归档`, synced to `?archived=1`) showing archived tasks read-only in a dedicated bottom section with row-level Restore / Permanent Delete and a 2-action post-archive toast (`元に戻す` / `完全削除`), automatic daily snapshots alongside manual Push snapshots, and atomic whole-board or single-task snapshot restore (automatically saving a `pre_restore` safety snapshot).
- **Custom Fields & Confluence Reports**: Focalboard-style custom properties shared by the board (`text`, `url`, `date`, `datetime`, and colored `select` dropdowns with inline option search/creation, color picker, rename, and delete). A property added on one task belongs to the board: `+ プロパティを追加` / `+ 添加属性` on any other task lists it, and renaming it or editing its options changes it on every task. The property-name popover offers **Remove from this task** and, after a confirmation, **Delete from board**, which also deletes its value on every task. Each board has its own properties; they are preserved in templates, snapshots, and the JSON backup, plus a clean plain-background progress report exporter (`レポート` / `报告`) with `――概況――` / `――詳細――` sections, `◇` / `◆` / `■` status icons, `┗` child prefixes, `[MM/DD - MM/DD]` dates, `🚩` milestone markers, Plain/Markdown & Confluence Wiki formats, 1-click copy, and `.txt` download. The same dialog exports the task list as CSV (`kind, parent, name, type, owner, status, progress, start_date, end_date, duration_days, milestone, note`) and has a `Print / PDF` button that prints the chart in landscape without toolbars.
- **CSV Task Import**: Administrators can add tasks to the open board from a CSV file (empty-board prompt, or Settings → Backup → Import CSV). Columns are the ones the CSV export writes; only `name` and `start_date` are required (`kind` is `task` or `group`, `parent` names a group in the file or on the board, `type` / `owner` are matched by name, the length comes from `duration_days` or `end_date`). The file is checked first and row problems are listed; nothing is written unless every row is valid. Up to 1000 rows, UTF-8 or Shift_JIS.
- **Dependencies**: In edit mode, drag from the dot at the right end of a task bar to the task that has to wait for it (Finish-to-Start, with an optional gap in working days set in the task dialog). Tasks are never moved for you: a task that starts too early gets a red line and a notice above the board, and **Shift them** pushes the waiting tasks back in one step.
- **Kanban of a Parent Task**: The column icon after a parent task's name in the task list (`カンバン` / `状态看板`, also in the parent task's dialog) opens its subtasks as cards in three columns: to do, in progress, done. With the edit switch on (it is repeated in the kanban's header) a card moves by dragging it to another column or with the `‹` `›` buttons on it; that changes the task's status exactly as the task dialog does, so members move their own cards and administrators any card, and an administrator can undo it. A card moved to done becomes 100%; taken back out it returns to the progress it had before, 90% at most. A click on a card's name opens the task. Phone widths show one column at a time. The address carries `?kanban=<parent task id>`, so a copied link opens the same kanban. Share links do not offer it.
- **Changing a Task's Level**: In edit mode an administrator opens a task and picks its new place in the **Level** field (`階層` / `层级`) at the top of the dialog: ad hoc task, parent task, or subtask of any parent task — so an ad hoc task can become a parent task or join one, and a subtask can move to another parent task or out again. Pick the place and press **Change** (`変更` / `变更`); it is saved right away, apart from the rest of the dialog, and can be undone. The task keeps its dates; a parent task that does not cover them is stretched (and takes a row of its own if it would now overlap a neighbour), and a task taken out lands on the row right below the parent task it left. A parent task that still has subtasks (archived ones included) or recurring rules stays a parent task: move its subtasks out first. A task that becomes a parent task starts its progress over (it follows its subtasks from then on), and a parent task turned back into a task gets the first task type. A move is refused while a dependency links the task and the parent task it would join.
- **Bulk Actions**: In edit mode, hold `Ctrl` / `Cmd` / `Shift` and click task bars (or task names in the left table) to pick several, then use the strip at the bottom of the chart to set owner or status, move them by working days (negative moves earlier) or archive them in one step. A move that would land on an unselected task in the same row or lane is refused rather than pushing that task elsewhere; `Esc` clears the selection and `Delete` archives it. On a touch screen, press and hold a task to start the selection, then tap others to add them.
- **Baseline & Workload**: Open a snapshot and choose **Use as baseline** to compare the live board with it: moved tasks get a grey line at their planned dates and a `+3d` / `-1d` badge for the change of their end date (per browser and board). The **Workload** chip in the legend shows, per owner and day, how many tasks run at once.
- **Sharing without accounts (opt-in)**: With `SHARE_LINKS_ENABLED=true`, Settings → Share links creates a read-only **view link** (`/share/<token>`: the board without notes, custom fields or account names) or a **calendar feed** (`/api/ical/<token>.ics`, tasks as all-day events, for the whole board or one owner) to subscribe to from Google Calendar, Outlook or Apple Calendar. Links expire after 7 / 30 / 90 days or never, can be revoked at any time, and their address is shown only once. A link stops answering while its board is archived, and every link ends when a backup is restored.
- **Pluggable Reminder Notifications**: Extensible notifier plugin registry (`backend/services/notifiers/`, built-in Mattermost Incoming Webhook using stdlib `urllib`, zero extra dependencies) delivering **one compact daily digest per channel** organized as **per-owner 3-column Markdown tables** (`区分 | 親タスク | タスク`, `@mention` once per owner heading, grouped first by parent task with fullwidth `－` for standalone items and then ordered by urgency `🚨 超過` → `📌 当日` → `⏳ 間近` → `🚀 開始`), `🚩` milestone prefixes, user `chat_handle` (`@mention`), per-task reminder toggle (default ON) & optional note, once-per-day scheduled suppression (preventing fragmented follow-ups), manual check, test send, and delivery logs. Message wording is available in Japanese (default), Chinese and English, chosen per channel (`メッセージ言語` / `消息语言`). Besides Mattermost, channels can post to **Slack**, **Microsoft Teams** (Workflows or connector webhook) or **any JSON webhook** (`{source, text, plain_text}`), or send **e-mail over SMTP**: each owner gets one message with only their own tasks at the address set under Settings → Users (owners without an address are skipped; STARTTLS / SSL; the SMTP password is stored server-side and never shown again). Add or delete channels (up to 10) in Settings → Notifications.
- **Structured Holidays, Special Workdays & Conflict Repair**: 2-mode statutory holiday sync (an **online iCal feed** — a country preset for Japan (default), US, UK, China, South Korea, Singapore, India, Germany, France, Australia or Canada backed by Google's public holiday calendars, or any custom iCal address — importing nationwide public holidays only by default, with a configurable list of event categories that count as holidays and extra observances like `銀行休業日` / `大晦日`, all stored in `holidays.json` via Admin Settings, OR **full-replace CSV** UTF-8/Shift_JIS import; read-only statutory list), **Company Holidays & Special Workdays** (`会社休日` vs `特別出勤` overriding weekends or statutory holidays as working days that stay visible even when Hide Weekends / Hide Holidays are enabled), a **configurable working week** (Admin Settings → Holidays → Working days; Monday to Friday by default, and "Hide Weekends" hides whichever weekdays are not worked), and 1-click conflict repair if holiday changes cause drift.
- **Recurring Cron Tasks & Templates**: Standard 5-field cron rules with live preview, automatic non-working-day snapping, and horizon materialization (`↻` badge), plus reusable `親タスク` + `子タスク` (`父任务` + `子任务`) templates (create/edit, save from existing `親タスク`, apply with a chosen start date).
- **RBAC, Security & Backups**: Admin full editing vs. member access that is read-only except for the status, progress, note and custom-field values of tasks assigned to them, where they can also add custom properties the board already has (members also get the edit-mode toggle, a one-click `自分のタスク` / `我的任务` filter synced to `?owner=<me>&open=1`, their own color and password, and report export), sliding-window login rate limiting (`429 RATE_LIMITED`), automatic sibling/target session revocation on password or role changes, HTTP security headers with strict `Content-Security-Policy`, opt-in reverse-proxy header trust (`TRUST_PROXY_HEADERS`) and SSRF/redirect-guarded webhook delivery, SQLite (WAL + `busy_timeout`), live-reloaded `holidays.json`, session-scrubbed daily rolling backups (with automatic retention pruning including old pre-restore pairs), bounded upload limits (`413 PAYLOAD_TOO_LARGE`), and UI `.db` / portable JSON v2 backup & restore (backward-compatible with v1 backups).
- **Jira / Confluence Preview Extension**: Optional zero-build, zero-PAT MV3 Chromium extension (`extension/`, see [`extension/README.md`](extension/README.md)) that renders inline closed-Shadow-DOM previews inside the Task Detail Modal using existing browser sessions (Jira 9.4.14 latest 2 comments, Confluence 7.19.17 page title & space) and automatically revokes obsolete host permissions on config change.

## Quick Start (Docker Compose)

```bash
cp .env.example .env   # optional: customize port, timezone, admin password
make run               # or: docker compose up -d
```

Open <http://localhost:8000> in your browser.

To stop or remove:

```bash
make stop              # stop container (keeps container & ./data)
make remove            # stop and remove container & network (preserves ./data)
```

## First Run & Accounts

There is **no built-in default password**. On a fresh `./data` directory:

- **Setup wizard (default)**: open the app and create the administrator (username, display name, password of 8+ characters). Optionally tick `サンプルデータを入れる` / `载入示例数据` to load a sample board; its demo members get random passwords until the admin sets one. The wizard works once — after the first account exists, `POST /api/setup` answers `409 SETUP_ALREADY_DONE`.
- **Unattended install**: set `ADMIN_PASSWORD` (and optionally `ADMIN_USERNAME`) before first launch; the admin is created at startup and the wizard is skipped. Adding `SEED_DEMO_DATA=true` also creates `member_a` / `member_b` / `member_c` with password `user123` plus a sample board — use this for local development and demos only.

Until setup is done, anyone who can reach the port can claim the instance, so keep the default `127.0.0.1` bind (or set `ADMIN_PASSWORD`) when starting on a shared network.

Passwords chosen in the app must be at least 8 characters and differ from the username. An account whose password was set by an administrator (new member, or a reset) must choose a new password at its next sign-in before it can do anything else.

An empty board shows three starting points for administrators: add the first task, create from a template, or restore a backup.

## Versions, Upgrade & Rollback

Releases use semantic versions; the page header and `GET /api/version` show `v<version> (<build time>)`, and changes per release are in [CHANGELOG.md](CHANGELOG.md). Upgrading is "replace the image, restart": the server copies the database to `./data/backups/pre-upgrade-*.db` before any schema change and refuses to start on a failed migration or on a database written by a newer release. `GET /api/health` reports database and background-loop state (`503` when unusable). Step-by-step upgrade, rollback and release instructions: [docs/UPGRADE.md](docs/UPGRADE.md).

## Data Persistence

All runtime state is stored under `./data` (mounted at `/data` in the container):

- `./data/wbs.db` — SQLite database (WAL mode) storing users (including `chat_handle`), sessions, task types, tasks (including `progress`, `is_milestone`, archived, recurring, reminder, and custom field metadata), snapshots, recurring cron rules, parent-child templates, notification channels/logs, and audit logs (`user`, `action`, `target`, `ip_address`, `created_at`) — auto-migrated non-destructively on startup.
- `./data/holidays.json` — Structured `{sync_config, statutory, company, work_week}` calendar store (`work_week` lists the worked weekdays, `0` = Monday … `6` = Sunday, and is omitted while it is Monday to Friday) (statutory sync source + configurable Google extra observances, read-only statutory list, and company `holiday` / `workday` overrides; backward-compatible with legacy flat `["YYYY-MM-DD"]` arrays). Editable in Admin Settings (UI, CSV, Google sync, or raw JSON) or directly on the host; external edits take effect immediately.

## Backups & Restore

- **Automatic daily rolling backups**: Saved in `./data/backups/` as `wbs-YYYY-MM-DD.db` (with active `sessions` scrubbed so backup files never leak live tokens) and `holidays-YYYY-MM-DD.json`. Old rolling backups and aged `pre-restore-*` backups (keeping the 5 newest pairs) are pruned automatically after `BACKUP_RETENTION_DAYS` (default `30`).
- **UI Backup & Restore**: Admins can open **Admin Settings → Backup & Restore** to run an on-demand rolling backup, download a consistent, session-scrubbed SQLite `.db` or portable JSON export (`format_version: 3`, covering all boards, users/handles, tasks, custom fields, reminders, archived items, snapshots, recurring rules, templates, notification channels, and named holidays), download rolling backup files, or upload `.db` (max 50 MB) / `.json` (max 20 MB; v1 and v2 JSON files from older releases restore into the default board) to restore with an automatic pre-restore safety backup.

## Environment Variables

See [`.env.example`](.env.example) for a ready-to-copy template:

| Variable | Default | Description |
| --- | --- | --- |
| `BIND_HOST` | `127.0.0.1` | Host interface bound by `docker-compose.yml` (set `0.0.0.0` only on a trusted LAN / behind a proxy) |
| `PORT` | `8000` | Host port mapped to container port `8000` (used by `docker-compose.yml`) |
| `TZ` | `Asia/Tokyo` | Timezone for working-day calculations, snapshot dates, and backups |
| `DATA_DIR` | `/data` | Directory storing `wbs.db`, `holidays.json`, and `backups/` |
| `BACKUP_RETENTION_DAYS` | `30` | Days to retain automatic daily rolling backups (and aged pre-restore backups) |
| `SESSION_TTL_DAYS` | `30` | Login session cookie lifetime in days |
| `ADMIN_USERNAME` | `admin` | Initial admin username seeded on fresh DB |
| `ADMIN_PASSWORD` | _(empty)_ | Initial admin password for unattended installs; empty means the first-run setup wizard creates the admin |
| `SEED_DEMO_DATA` | `false` | With `ADMIN_PASSWORD` set: also seed demo members (`user123`), sample tasks, and an initial snapshot on a fresh DB |
| `COOKIE_SECURE` | `auto` | Session cookie `Secure` flag mode (`auto`, `true`, or `false`) |
| `TRUST_PROXY_HEADERS` | `false` | Trust `X-Forwarded-For` / `X-Forwarded-Proto` headers when deployed behind a reverse proxy |
| `ALLOW_PRIVATE_WEBHOOKS` | `false` | Allow Mattermost webhooks targeting loopback/link-local hosts (blocked by default for SSRF protection) |
| `SHARE_LINKS_ENABLED` | `false` | Allow administrators to create read-only share links and iCal calendar feeds that work without signing in (see Sharing) |
| `GOOGLE_HOLIDAYS_ICS_URL` | Google JP Holidays iCal URL | Optional override of the feed used by the default **Japan** preset. Other countries and custom feeds are chosen in Settings → Holidays and ignore this variable |

## Project Layout

```text
backend/
├── main.py                  # FastAPI app entrypoint (uvicorn backend.main:app)
├── core/                    # config, SQLite db/migrations, errors, auth
├── domain/                  # schemas, scheduler, holidays, jp_holidays, recurring, reminders
├── services/                # backup, notifiers/{base,mattermost,webhooks,email,markup}
└── api/                     # auth, board, task_import, admin, backup, recurring, templates, notifications, share
frontend/
├── index.html
├── styles/main.css
└── js/
    ├── app.js
    ├── core/                # api.js, calendar.js, csv.js, focus_trap.js, i18n.js, report.js, gantt_helpers.js, template_helpers.js
    └── ui/                  # gantt.js, modals.js (barrel) + modals/{shared,task,templates,recurring,report,csv_import,admin}_modal.js
extension/                   # Optional zero-build MV3 Chromium extension (Jira/Confluence preview)
tests/                       # pytest suite
```

## Makefile Commands

Run `make help` to list all targets (variables `PORT`, `IMAGE_NAME`, `IMAGE_TAG`, `GIT_REMOTE`, `GIT_BRANCH` can be overridden):

| Target | Action |
| --- | --- |
| `make sync` | Install/sync Python 3.13 dependencies via `uv` |
| `make lint` / `make fmt` / `make fmt-check` | Run Ruff lint, auto-format+fix, or format check |
| `make ty` | Run `ty` static type checker on `backend` and `tests` |
| `make test` | Run `pytest -v` test suite |
| `make test-js` | Run frontend pure-logic Node unit tests (`tests/*.mjs`) |
| `make test-ext` | Run browser extension Node unit tests (`extension/tests/*.test.mjs`) |
| `make check` | Full quality gate (`lint`, `fmt-check`, `ty`, `test`, `test-js`, `test-ext`) |
| `make dev` | Start local `uvicorn` dev server with `--reload` on `PORT` |
| `make pull` | Fast-forward `git pull` on current branch |
| `make build` / `make build-nocache` | Build Docker image from local source (cached / no-cache) |
| `make run` (`up`) / `make stop` / `make restart` | Start, stop, or restart service container |
| `make logs` / `make ps` (`status`) | Follow container logs or check status |
| `make deploy` | `git pull` → rebuild image → start/recreate container |
| `make redeploy` | Rebuild image from local source and force-recreate container |
| `make pull-redeploy` | `git pull` → no-cache rebuild → force-recreate container |
| `make remove` (`down`) / `make purge` | Remove container & network (`purge` also removes local image; `./data` preserved) |
| `make cleanup` | Clean ephemeral agent/test containers, verify images, and `.cache/e2e*` |

## Development & Testing (`uv` + Python 3.13)

Requires Python 3.13 and [`uv`](https://docs.astral.sh/uv/):

```bash
make sync      # or: uv sync
make dev       # or: uv run uvicorn backend.main:app --reload
make check     # or: uv run ruff check / format --check / ty check / pytest -v
```
