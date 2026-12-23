# AGENTS.md

Repository guide, architectural invariants, and mandatory quality gate for coding agents working in `worklog-gantt`.

## Project Structure

```text
worklog-gantt/
├── backend/
│   ├── main.py              # FastAPI app entrypoint (uvicorn backend.main:app), lifespan, exception handlers, no-cache static mount
│   ├── core/                # Shared infrastructure: config, SQLite db/migrations, AppError, session auth & RBAC
│   ├── domain/              # Pure business logic & schemas: scheduler, holidays, jp_holidays, recurring cron, reminders, schemas
│   ├── services/            # Operational services & pluggable adapters: backup, notifiers/{base,mattermost}
│   └── api/                 # Thin FastAPI routers: auth, board, admin, backup, recurring, templates, notifications
├── frontend/
│   ├── index.html           # App shell (zero build step; served at /)
│   ├── styles/main.css      # Light/Dark + 3-tier UI scale stylesheet (served at /static/styles/main.css)
│   └── js/
│       ├── app.js           # State orchestration, toolbar, URL filter/task sync, snapshots
│       ├── core/            # Zero-DOM testable modules: api.js, calendar.js, gantt_helpers.js, i18n.js (100% JA/ZH), report.js, template_helpers.js
│       └── ui/              # gantt.js, modals.js
├── extension/               # Chromium extension for live Jira/Confluence browser-session preview (+ extension/tests/)
├── tests/                   # Pytest suite (isolated temp DATA_DIR per test) + Node frontend logic tests (*.mjs)
├── pyproject.toml           # Python 3.13, uv deps, pytest, ruff, and ty configuration
├── Makefile                 # Quality gate, dev server, git pull & Docker lifecycle automation
├── Dockerfile               # python:3.13-slim + uv multi-stage copy
└── docker-compose.yml       # Single-container deployment mounting ./data:/data
```

## Layering Boundaries

- `backend/api/*`: thin HTTP routers only; depend on `backend.core`, `backend.domain`, and `backend.services` (never import from `backend.main` or other routers).
- `backend/domain/*`: scheduling, validation, holiday, cron, and reminder logic; depends only on stdlib, Pydantic, `backend.core`, and sibling `backend.domain` modules (never imports `backend.api`).
- `backend/services/*`: backup/restore and external notifier adapters; may depend on `backend.core` and `backend.domain` (never imports `backend.api`).
- `backend/core/*`: foundational config, SQLite DB helpers/migrations, error types, and auth; avoid importing from `backend.api`.
- `frontend/`: vanilla ES modules with no build step; keep UI minimal (avoid unnecessary secondary prose labels), put pure logic in `frontend/js/core/*.js` for direct Node unit testing, and preserve 100% JA/ZH i18n key parity.

## Repo-Specific Invariants & Lessons Learned

### Backend, Scheduling & Data Integrity
- **Atomic top-placement for new items**: Manual task creation (`POST /api/tasks`) and template application (`POST /api/templates/{id}/apply`) must use `allocate_top_slot(..., placement="top")` / `allocate_child_slot(..., placement="top")` so new top-level tasks/templates land at Row 0 and new child tasks land at Lane 0 while atomically shifting existing peers down. Do not call `place_top`/`place_child` with `prefer_top=True` and rely on callers to shift manually. Recurring cron materialization (`backend/domain/recurring.py`) intentionally uses `placement="pack"` so series pack horizontally.
- **Strict non-negative index validation**: Validate all `row_index`, `lane_index`, and `target_index` values through `_validate_non_negative_index()` (reject negative integers and booleans with `400 INVALID_INPUT`); never silently clamp negative values or let negative row indices bypass overlap checks.
- **Transactional board mutations**: Wrap mutating board operations in `with DB_LOCK, get_connection() as conn:` with `BEGIN IMMEDIATE`, `check_expected_rev()`, `validate_tasks_scoped()`, `compact_board()`, `persist_task_layout()`, `sync_parent_progress()`, `bump_board_rev()`, `ensure_daily_snapshot()`, and `record_audit_log()`.
- **Non-destructive migrations & legacy backup compat**: Keep `run_migrations()` additive and backward-compatible with pre-v2/v3 SQLite DBs and legacy JSON exports (missing `progress`, `is_milestone`, `audit_logs`, etc.).
- **Daily digest sealing & Markdown escaping**: In `backend/domain/reminders.py`, scheduled ticks (`force=False`) past `schedule_time` must seal the channel (`__daily_digest__`) even when `due_items` or `pending_items` is empty so tasks created later in the day never trigger mid-afternoon alerts; manual `force=True` runs must never seal the scheduled window. Always escape Markdown link labels (`_escape_md_link_text`) and percent-encode link destinations (`_encode_md_link_url` for `(`, `)`, spaces, `<`, `>`).

### Frontend Dragging, UI Scales & Browser Gotchas
- **Client/server drag parity & insert preview**: Keep `applyDragPreview()` (`frontend/js/core/calendar.js`) mirrored with `apply_move(..., insert=...)` (`backend/domain/scheduler.py`). During `insert: true` vertical drags, render horizontal movement via `buildInsertDragPreviewTasks()` rather than `applyDragPreview(..., insert: false)`—checking overlap on the old row freezes the bar when splitting a merged task across its row-mate's dates.
- **Prevent accidental row splits & post-drag clicks**: Preserve vertical-intent thresholds (`shouldActivateLeftReorderDrag()` for `#LT`, `resolveVerticalMoveIntent()` for `#G`) so 5–6px horizontal click jitter or horizontal date drags on merged rows/expanded group headers do not split rows or send spurious `insert: true` payloads. Suppress synthetic post-drag `click` events with a timestamp (`_lastDragEndAt`), never `queueMicrotask()` (microtasks flush between `pointerup` and `click`).
- **3-tier UI scale (`compact` / `standard` / `large`)**: Size controls strictly with CSS custom properties (`--fs-*`, `--ctrl-h-xxs/xs/sm/md`, `--tb-date-w`, `--qa-target-w`, `--milestone-flag-fs`). Never hardcode pixel heights (e.g. `28px`) on modal inputs/buttons/color pickers or put fixed-width inputs (like `.input-num-xs` `68px`) inside narrower CSS Grid tracks (`.tpl-child-row` must enforce `width: 100%; min-width: 0;`). Verify `1280×800` across all 3 scales so both `.toolbar-main` and `.toolbar-quick-add` stay on a single row with zero overlap.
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

Every check must pass with **0 errors / 0 warnings**, and `bash .agent/run.sh cleanup` must confirm zero leftover ephemeral containers, verify images, or `.cache/e2e*` data before reporting done. After frontend DOM, drag, or CSS scale changes, run live browser verification against an isolated temp server (`AGENT_PORT=<port> DATA_DIR=/workspace/.cache/e2e_<tag> bash .agent/run.sh uv run uvicorn backend.main:app --host 0.0.0.0 --port <port>`) and clean up afterwards. Sync `README.md` whenever user-facing behavior, layout, configuration, or commands change.
