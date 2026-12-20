# AGENTS.md

Repository guide and mandatory quality gate for coding agents working in `worklog-gantt`.

## Project Structure

```text
worklog-gantt/
├── backend/
│   ├── main.py              # FastAPI app entrypoint (uvicorn backend.main:app), lifespan, exception handlers, static mount
│   ├── core/                # Shared infrastructure: config, SQLite db/migrations, AppError, session auth & RBAC
│   ├── domain/              # Pure business logic & schemas: scheduler, holidays, jp_holidays, recurring cron, reminders, schemas
│   ├── services/            # Operational services & pluggable adapters: backup, notifiers/{base,mattermost}
│   └── api/                 # Thin FastAPI routers: auth, board, admin, backup, recurring, templates, notifications
├── frontend/
│   ├── index.html           # App shell (zero build step; served at /)
│   ├── styles/main.css      # Light/Dark stylesheet (served at /static/styles/main.css)
│   └── js/
│       ├── app.js           # State orchestration, toolbar, URL filter sync, snapshots
│       ├── core/            # api.js, calendar.js, i18n.js (100% JA/ZH parity)
│       └── ui/              # gantt.js, modals.js
├── tests/                   # Pytest suite (isolated temp DATA_DIR per test)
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
- `frontend/`: vanilla ES modules with no build step; keep UI minimal (avoid unnecessary secondary prose labels) and preserve 100% JA/ZH i18n key parity.

## Mandatory Quality Gate (After Every Code Change)

Execute all project commands through Docker via `bash .agent/run.sh` (never run Python/uv/pytest directly on the host; `make check` and `make cleanup` automatically route through `.agent/run.sh` when present):

```bash
bash .agent/run.sh uv run ruff check backend tests
bash .agent/run.sh uv run ruff format --check backend tests
bash .agent/run.sh uv run ty check backend tests
bash .agent/run.sh uv run pytest -v
bash .agent/run.sh cleanup
```

Shortcut equivalents: `make check` (runs `lint`, `fmt-check`, `ty`, `test`) and `make cleanup`.

Every check must pass with **0 errors / 0 warnings**, and `bash .agent/run.sh cleanup` must confirm zero leftover ephemeral containers, verify images, or `.cache/e2e*` data before reporting done. Sync `README.md` whenever user-facing behavior, layout, configuration, or commands change.
