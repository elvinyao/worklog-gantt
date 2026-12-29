# AGENTS.md

Repository guide, architectural invariants, and mandatory quality gate for coding agents working in `worklog-gantt`.

## Guiding Docs & Verification

Read these short repo docs before making product, UI, or security decisions:
- [docs/PRODUCT.md](docs/PRODUCT.md) — Target users, core product principles, and explicit anti-goals.
- [docs/DESIGN.md](docs/DESIGN.md) — Minimalist UI rules, design-system basis, design tokens (live vs proposed), breakpoints, reference UX patterns, and report/notification formatting.
- [docs/SPEC.md](docs/SPEC.md) — System spec: as-is architecture, data model, scheduling rules, RBAC/API, plus the approved to-be productization targets.
- [docs/BACKLOG.md](docs/BACKLOG.md) — Approved change list with IDs, decisions (D-1 ~ D-6), and phase order; implement only items marked `OK`, in phase order, and mark them done with the commit.
- [docs/SECURITY.md](docs/SECURITY.md) — Deployment trust boundary, zero-PAT rule, mandatory defenses, and out-of-scope boundaries.
- [.agents/skills/design/SKILL.md](.agents/skills/design/SKILL.md) — Mandatory for any visual change: read tokens → build → render at desktop/tablet/mobile → screenshot + `audit.js` → review → fix → re-verify.
- [.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md) — Mandatory end-to-end verification runbook (Docker quality gate + 3-scale live browser E2E + cleanup).

## Project Structure

```text
worklog-gantt/
├── backend/
│   ├── main.py              # FastAPI app entrypoint (uvicorn backend.main:app), lifespan, exception handlers, no-cache static mount
│   ├── core/                # Shared infrastructure: config, SQLite db/migrations, AppError, session auth & RBAC
│   ├── domain/              # Pure business logic & schemas: scheduler, holidays, jp_holidays, recurring cron, reminders, schemas
│   ├── services/            # Operational services & pluggable adapters: backup, notifiers/{base,mattermost,webhooks,email,markup}
│   └── api/                 # Thin FastAPI routers: setup, auth, board, task_import, boards, undo, admin, backup, recurring, templates, notifications, share, dependencies
├── frontend/
│   ├── index.html           # App shell (zero build step; served at /)
│   ├── styles/main.css      # Light/Dark + 3-tier UI scale stylesheet (served at /static/styles/main.css)
│   └── js/
│       ├── app.js           # State orchestration, toolbar, URL filter/task sync, snapshots
│       ├── core/            # Zero-DOM testable modules: api.js, calendar.js, focus_trap.js, gantt_helpers.js, i18n.js + i18n_en.js (100% JA/ZH/EN), report.js, template_helpers.js
│       └── ui/              # gantt.js, modals.js (barrel) + modals/{shared,task_modal,templates_modal,recurring_modal,report_modal,admin_modal}.js
├── extension/               # Chromium extension for live Jira/Confluence browser-session preview (+ extension/tests/)
├── tests/                   # Pytest suite (isolated temp DATA_DIR per test) + Node frontend logic tests (*.mjs)
├── pyproject.toml           # Python 3.13, uv deps, pytest, ruff, and ty configuration
├── Makefile                 # Quality gate, dev server, git pull & Docker lifecycle automation
├── Dockerfile               # python:3.13-slim-bookworm + pinned uv:0.14.0 + non-root appuser
└── docker-compose.yml       # Single-container deployment (127.0.0.1 bind by default, no-new-privileges, ./data:/data)
```

## Layering Boundaries

- `backend/api/*`: thin HTTP routers only; depend on `backend.core`, `backend.domain`, and `backend.services` (never import from `backend.main` or other routers).
- `backend/domain/*`: scheduling, validation, holiday, cron, and reminder logic; depends only on stdlib, Pydantic, `backend.core`, and sibling `backend.domain` modules (never imports `backend.api`).
- `backend/services/*`: backup/restore and external notifier adapters; may depend on `backend.core` and `backend.domain` (never imports `backend.api`).
- `backend/core/*`: foundational config, SQLite DB helpers/migrations, error types, and auth; avoid importing from `backend.api`.
- `frontend/`: vanilla ES modules with no build step; keep UI minimal (avoid unnecessary secondary prose labels), put pure logic in `frontend/js/core/*.js` for direct Node unit testing, and preserve 100% JA/ZH/EN i18n key parity (`tests/test_frontend_logic.mjs` enforces keys and placeholders; re-check the 1280×800 single-row toolbars in English, whose labels run longest).

## Repo-Specific Invariants & Lessons Learned

### Backend, Scheduling & Data Integrity
- **Atomic top-placement for new items**: Manual task creation (`POST /api/tasks`) and template application (`POST /api/templates/{id}/apply`) must use `allocate_top_slot(..., placement="top")` / `allocate_child_slot(..., placement="top")` so new top-level tasks/templates land at Row 0 and new child tasks land at Lane 0 while atomically shifting existing peers down. Do not call `place_top`/`place_child` with `prefer_top=True` and rely on callers to shift manually. Recurring cron materialization (`backend/domain/recurring.py`) intentionally uses `placement="pack"` so series pack horizontally.
- **Strict non-negative index validation**: Validate all `row_index`, `lane_index`, and `target_index` values through `_validate_non_negative_index()` (reject negative integers and booleans with `400 INVALID_INPUT`); never silently clamp negative values or let negative row indices bypass overlap checks.
- **Hierarchy changes go through one endpoint**: `kind` / `parent_id` change only via `PUT /api/tasks/{id}/hierarchy` (`apply_hierarchy_change` in `backend/domain/hierarchy.py`); `PATCH` keeps answering `PARENT_IMMUTABLE`. `tasks.parent_id` and `recurring_rules.parent_id` cascade on delete, so a group may stop being a group only when `group_has_dependents()` is false (archived children and recurring rules count), and any path that replaces a task row (single-task snapshot restore, undo) must keep that guard. A restore that deletes and re-inserts group rows wraps the replacement in `detach_group_dependents()` / `reattach_group_dependents()` so archived children and recurring rules survive.
- **Custom fields are the board's; tasks store values only**: Definitions live in `board_fields`; `tasks.custom_fields_json` holds `[{field_id, value}]` (a select stores the option id). Only `backend/core/board_fields.py` knows that shape: tasks leave the database through `fetch_all_tasks` / `fetch_archived_tasks` (`hydrate_tasks`) as self-contained `{id, label, type, value, options?}` entries, and every write of `custom_fields_json` goes through `BoardFields.store()` — `edit=True` only for an administrator's task edit (renames the field for the whole board), the default for anything coming back (snapshot restore, undo, template, backup, upgrade), which never renames a field or shrinks its options. Never `json.dumps` a hydrated task's `custom_fields` into a row. Snapshots, templates and JSON backups keep the self-contained entries so they stay readable without the table.
- **Everything board-owned is board-scoped**: Tasks, snapshots and recurring rules carry `board_id`; the revision lives in `boards.rev`. A router that reads or writes them takes `board_id: int = Depends(resolve_board_id)` (`backend/core/boards.py`; no `?board=` means `DEFAULT_BOARD_ID`), passes it to every `fetch_all_tasks` / `get_board_rev` / `bump_board_rev` / `check_expected_rev` / `ensure_daily_snapshot` call, and looks rows up by id **with** `AND board_id = ?` so an id from another board is a 404. Writes go through `check_expected_rev()` or `require_board(..., writable=True)` (archived board → `409 BOARD_ARCHIVED`). Background jobs iterate `fetch_active_board_ids()`. Boards are archived, never deleted, and the default board cannot be archived. On the client, a new board-scoped endpoint must be added to `BOARD_SCOPED_PATHS` in `api.js`. Users, task types, holidays, templates and notification channels stay instance-wide.
- **Undo / redo stays revision-guarded**: `PUT /api/board/state` (`backend/api/undo.py`) must require `expected_rev`, validate the whole requested state (`validate_board`) before writing, and never create, delete or revive archived rows. The client history (`frontend/js/core/undo_history.js`) is fed by the single board observer in `api.js`; a new board write that undo cannot reverse must not be added to `UNDOABLE_REQUESTS`, and a write that changes tasks must return `tasks` + `board_rev` so the history can follow it.
- **Transactional board mutations & SQLite locking**: Wrap all SQLite write paths (board mutations, `api/auth.py` session/password writes, expired-session cleanup in `core/auth.py`) and consistent multi-table exports (`export_full_json`) in `with DB_LOCK, get_connection() as conn:` (`PRAGMA busy_timeout = 30000`). On board writes, run `BEGIN IMMEDIATE`, `check_expected_rev()`, `validate_tasks_scoped()`, `compact_board()`, `persist_task_layout()` (only touching `updated_at` when layout columns actually changed), `sync_parent_progress(..., reset_empty=True)` when archiving/deleting a child, `bump_board_rev()`, `ensure_daily_snapshot()`, and `record_audit_log()`. When deleting a parent group, also delete its child `recurring_rules`; when restoring a snapshot, validate all snapshot tasks before deleting active tasks.
- **Security, backup hygiene & upload bounds**: Always scrub `sessions` in `backup_sqlite_to_path(..., scrub_sessions=True)` and prune aged `pre-restore-*` pairs in `prune_rolling_backups()`. Enforce bounded chunked reads (`MAX_DB_UPLOAD_BYTES`, `MAX_JSON_UPLOAD_BYTES`, `MAX_CSV_UPLOAD_BYTES`, `MAX_ICAL_BYTES` -> `413 PAYLOAD_TOO_LARGE` / `502`) and offload blocking restore/CSV imports to `asyncio.to_thread()`. Any new server-side fetch of an administrator-supplied URL must go through `backend/core/netguard.py` (`check_outbound_url` + `NO_REDIRECT_OPENER`), as webhooks and the custom holiday feed do, and `sync_config.ical_url` must stay hidden from non-admins. Keep `TRUST_PROXY_HEADERS=false`, `COOKIE_SECURE=auto`, `ALLOW_PRIVATE_WEBHOOKS=false` (SSRF + no-redirect opener), sliding-window login rate limiting (`429 RATE_LIMITED`), session revocation on password/role changes, and strict CSP (`script-src 'self'`) in `backend/main.py`.
- **Dependencies never move tasks by themselves**: `task_dependencies` holds Finish-to-Start links (`backend/domain/dependencies.py`; a group and its children count as linked when checking for loops). A late link is reported (`detect_dependency_conflicts`, mirrored by `findLateDependencies` in `frontend/js/core/dependencies.js`) and only `POST /api/dependencies/shift` moves anything. Snapshots, the JSON backup and snapshot restore carry the links; `fetch_dependencies` hides links of archived tasks without deleting them.
- **Share links are the only unauthenticated data path**: `backend/api/share.py` answers without a session only when `SHARE_LINKS_ENABLED=true`. Keep the token hashed (`hash_share_token`), every failure the same `404 SHARE_NOT_FOUND`, the per-address rate limit, and the access audit. What a link shows is the allow-list `SHARED_TASK_FIELDS` — a new task field must not appear there by default — and the share view (`state.shareToken` in `app.js`, `body.is-shared`) must never call a session endpoint or show an editing control.
- **No default credentials, member write scope & forced password change**: Never reintroduce a fallback admin password — a DB with zero users stays empty until `POST /api/setup` (re-check `is_setup_required()` inside `BEGIN IMMEDIATE`) or `ADMIN_PASSWORD`. `PATCH /api/tasks/{id}` is the only board write open to members: owner-only, fields limited to `MEMBER_EDITABLE_TASK_FIELDS`, custom-field definitions unchanged (`same_custom_field_definitions`). Enforce `must_change_password` in `get_current_user` (`PASSWORD_CHANGE_ALLOWED_PATHS`), and route every app-chosen password through `validate_new_password()`. Pytest fixtures set `ADMIN_PASSWORD=admin123` + `SEED_DEMO_DATA=true` explicitly.
- **Versioning & upgrade safety**: The release version lives in `backend/__init__.py`, `pyproject.toml`, and the top `CHANGELOG.md` entry (`tests/test_release.py` keeps them equal). Bump `SCHEMA_VERSION` (`backend/core/db.py`) with every `run_migrations()` change to the stored layout; `init_db()` must write the `pre-upgrade-*` copy before migrating, and `assert_schema_not_newer()` must run before anything writes to a database (startup and `.db` restore). Background-loop tasks stay local to their `lifespan` — tests overlap several lifespans in one process.
- **Non-destructive migrations & legacy backup compat**: Keep `run_migrations()` data-preserving (a column is dropped only after its content was copied to its replacement, as with `task_types.name_ja` / `name_zh` → `name` + `names_json`; each step must be re-runnable on its own) and backward-compatible with pre-v2/v3 SQLite DBs and legacy JSON exports (missing `progress`, `is_milestone`, `audit_logs`, etc.).
- **Notifier plugins & secrets**: A plugin is one class in `backend/services/notifiers/` registered in `__init__.py`. The digest stays Mattermost Markdown; other targets convert it through `markup.py` (never re-render per plugin). A config key that is a secret goes in the plugin's `secret_fields` so the API returns `<key>_set` instead of the value and an empty value on update keeps the stored one. `per_owner` plugins get `send_to()` with one message per owner; a recipient without an address is skipped, not failed. User e-mail addresses are selected only for administrators (`fetch_all_users(include_email=True)`).
- **Daily digest sealing & Markdown escaping**: In `backend/domain/reminders.py`, scheduled ticks (`force=False`) past `schedule_time` must seal the channel (`__daily_digest__`) even when `due_items` or `pending_items` is empty so tasks created later in the day never trigger mid-afternoon alerts; manual `force=True` runs must never seal the scheduled window. Always escape Markdown link labels (`_escape_md_link_text`) and percent-encode link destinations (`_encode_md_link_url` for `(`, `)`, spaces, `<`, `>`).

### Frontend Dragging, UI Scales & Browser Gotchas
- **Client/server drag parity, optimistic concurrency & zoom**: Keep `applyDragPreview()` (`frontend/js/core/calendar.js`) mirrored with `apply_move(..., insert=...)` (`backend/domain/scheduler.py`). Never advance `currentBoardRev` inside `api.js` on `409 BOARD_CONFLICT` — callers must close/refresh stale UI state before syncing `board_rev`. Route `gantt.js` zoom button steps through `computeNextZoomWidth()` (`frontend/js/core/gantt_helpers.js`) so zooming out below `ZOOM_STEPS[0]` clamps at `MIN_DAY_WIDTH` instead of jumping up. During `insert: true` vertical drags, render horizontal movement via `buildInsertDragPreviewTasks()` rather than `applyDragPreview(..., insert: false)`—checking overlap on the old row freezes the bar when splitting a merged task across its row-mate's dates.
- **Prevent accidental row splits & post-drag clicks**: Preserve vertical-intent thresholds (`shouldActivateLeftReorderDrag()` for `#LT`, `resolveVerticalMoveIntent()` for `#G`) so 5–6px horizontal click jitter or horizontal date drags on merged rows/expanded group headers do not split rows or send spurious `insert: true` payloads. Suppress synthetic post-drag `click` events with a timestamp (`_lastDragEndAt`), never `queueMicrotask()` (microtasks flush between `pointerup` and `click`).
- **3-tier UI scale (`compact` / `standard` / `large`)**: Size controls strictly with CSS custom properties (`--fs-*`, `--ctrl-h-xxs/xs/sm/md`, `--tb-date-w`, `--qa-target-w`, `--milestone-flag-fs`). Never hardcode pixel heights (e.g. `28px`) on modal inputs/buttons/color pickers or put fixed-width inputs (like `.input-num-xs` `68px`) inside narrower CSS Grid tracks (`.tpl-child-row` must enforce `width: 100%; min-width: 0;`). Verify `1280×800` across all 3 scales so both `.toolbar-main` and `.toolbar-quick-add` stay on a single row with zero overlap.
- **Responsive shell (`lg` / `md` / `sm`)**: Only `671.98px` and `1055.98px` media queries; `resolveLayoutClass()` must use the same numbers. A new toolbar control that is not needed at a glance gets `tb-secondary` (behind `⋯` below 1056px). `canEditBoard()` is false at `sm`, so board-editing UI must keep going through it. Verify `768×1024` and `375×812` too: each chrome row one line high, no horizontal page scroll.
- **Native `<select>` alignment & specificity**: Do not pair `appearance: none` with a custom SVG chevron on `select.form-select` (embedded Chromium webviews still paint the native arrow, causing double chevrons). Instead, set matching `height` and `line-height: calc(var(--ctrl-h-*) - 2px)` directly on `select.form-select`, `select.form-select-sm`, and `select.form-select-xs` (matching selector specificity!) so text and the single arrow stay vertically centered and equal height to sibling inputs/buttons across all 3 scales.
- **Leftmost milestone flag & 2-week Today scroll**: Render `.lt-row-ms-flag` outside `.lt-cell-inner` with `flex-shrink: 0` (with `.lt-cell-inner { flex: 1 1 0; }`) and omit duplicate inline `.ms-badge` inside `.lt-item` so flags remain visible even at minimum column widths. Route day-scale Today scrolling through `computeDayOffsetScrollLeft()` (`DEFAULT_PAST_DAYS = 14`) so zooming in or showing weekends never pushes Today off-screen.
- **Confluence Wiki & contrast helpers**: In `frontend/js/core/report.js`, escape Wiki markup (`!`, `--`, `-strike-`, brackets/braces) without mangling Jira keys (`AUTH-102`) and sanitize Wiki link URLs (`sanitizeWikiUrl`). Keep `getTaskBarTextStyle()` handling 3-digit hex and switching dark bars to dark text + `.is-split-light` halo once `progress >= 50%` so text over the 50% white completed mask remains legible.
- **Behavioral tests over regex checks**: Write Node unit tests in `tests/test_frontend_logic.mjs` against exported pure helpers in `frontend/js/core/*.js` rather than asserting regexes against raw JS/CSS source text.

## Docker Runner & Mandatory Quality Gate

Execute all project commands through Docker via `bash .agent/run.sh` (never run Python/uv/pytest/node directly on the host; `make check` and `make cleanup` automatically route through `.agent/run.sh` when present).

**Runner gotchas**:
- `bash .agent/run.sh node ...` dispatches to `node:24-bookworm` **only when `node` is the first argument**.
- For compound Python commands, use `sh -c` (not `sh -lc`, which resets `PATH` and hides `/workspace/.venv/bin/uv`).

```bash
bash .agent/run.sh uv run ruff check backend tests
bash .agent/run.sh uv run ruff format --check backend tests
bash .agent/run.sh uv run ty check backend tests
bash .agent/run.sh uv run pytest -v
bash .agent/run.sh node --test tests/*.mjs
bash .agent/run.sh node --test extension/tests/*.test.mjs
bash .agent/run.sh cleanup
```

Shortcut equivalents: `make check` (runs `lint`, `fmt-check`, `ty`, `test`, `test-js`, `test-ext`) and `make cleanup`.

Every check must pass with **0 errors / 0 warnings**, and `bash .agent/run.sh cleanup` must confirm zero leftover ephemeral containers, verify images, or `.cache/e2e*` data before reporting done. After frontend DOM, drag, or CSS scale changes, run live browser verification against an isolated temp server (`AGENT_PORT=<port> DATA_DIR=/workspace/.cache/e2e_<tag> ADMIN_PASSWORD=admin123 SEED_DEMO_DATA=true bash .agent/run.sh uv run uvicorn backend.main:app --host 0.0.0.0 --port <port>`) and clean up afterwards. Sync `README.md` whenever user-facing behavior, layout, configuration, or commands change.
