from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, suppress
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import Response as StarletteResponse
from starlette.types import Scope

from backend.api.admin import router as admin_router
from backend.api.auth import router as auth_router
from backend.api.backup import router as backup_router
from backend.api.board import router as board_router
from backend.api.notifications import router as notifications_router
from backend.api.recurring import router as recurring_router
from backend.api.setup import router as setup_router
from backend.api.templates import router as templates_router
from backend.core.config import get_app_version, get_backups_dir, today_in_tz
from backend.core.db import DB_LOCK, ensure_daily_snapshot, get_connection, init_db
from backend.core.errors import AppError
from backend.domain.recurring import materialize_recurring_rules
from backend.domain.reminders import run_reminder_check
from backend.services.backup import run_rolling_backup

logger = logging.getLogger(__name__)
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"


def _run_daily_maintenance() -> None:
    today_file = get_backups_dir() / f"wbs-{today_in_tz().isoformat()}.db"
    if not today_file.exists():
        run_rolling_backup()
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        materialize_recurring_rules(conn)
        ensure_daily_snapshot(conn)
        conn.commit()


def _materialize_on_startup() -> None:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        materialize_recurring_rules(conn)
        conn.commit()


async def _daily_backup_loop() -> None:
    # Delay first check so fast test runs don't race with background backups, while
    # long-running deployments reliably produce daily rolling backups & recurring tasks.
    await asyncio.sleep(300)
    while True:
        try:
            await asyncio.to_thread(_run_daily_maintenance)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Daily maintenance loop failed")
        await asyncio.sleep(3600)


async def _reminder_loop() -> None:
    # Wait 60s before first tick so short-lived test clients never race with background sends.
    await asyncio.sleep(60)
    while True:
        try:
            await asyncio.to_thread(run_reminder_check, force=False)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Reminder check loop failed")
        await asyncio.sleep(60)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncGenerator[None]:
    init_db()
    _materialize_on_startup()
    backup_task = asyncio.create_task(_daily_backup_loop())
    reminder_task = asyncio.create_task(_reminder_loop())
    try:
        yield
    finally:
        backup_task.cancel()
        reminder_task.cancel()
        for t in (backup_task, reminder_task):
            with suppress(asyncio.CancelledError):
                await t


app = FastAPI(title="WBS Gantt Kanban", lifespan=lifespan)

_CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "frame-ancestors 'none'; "
    "base-uri 'self'; "
    "form-action 'self'"
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next) -> StarletteResponse:
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    response.headers.setdefault("Content-Security-Policy", _CSP_HEADER)
    return response


@app.exception_handler(AppError)
async def app_error_handler(_request: Request, exc: AppError) -> JSONResponse:
    content = {"detail": exc.detail, "error_code": exc.error_code}
    if exc.extra:
        content.update(exc.extra)
    return JSONResponse(status_code=exc.status_code, content=content)


_HTTP_STATUS_TO_ERROR_CODE = {
    400: "INVALID_INPUT",
    401: "AUTH_REQUIRED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    413: "PAYLOAD_TOO_LARGE",
    422: "INVALID_INPUT",
    429: "RATE_LIMITED",
}


@app.exception_handler(RequestValidationError)
async def request_validation_error_handler(_request: Request, exc: RequestValidationError) -> JSONResponse:
    errors = jsonable_encoder(exc.errors())
    parts: list[str] = []
    for err in errors:
        loc = ".".join(str(x) for x in err.get("loc", ()) if x != "body")
        msg = str(err.get("msg") or "Invalid input")
        parts.append(f"{loc}: {msg}" if loc else msg)
    detail = "; ".join(parts) or "Invalid request payload"
    return JSONResponse(
        status_code=422,
        content={"detail": detail, "error_code": "INVALID_INPUT", "errors": errors},
    )


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(_request: Request, exc: StarletteHTTPException) -> JSONResponse:
    error_code = _HTTP_STATUS_TO_ERROR_CODE.get(
        exc.status_code,
        "INTERNAL_ERROR" if exc.status_code >= 500 else "INVALID_INPUT",
    )
    detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": detail, "error_code": error_code},
        headers=exc.headers,
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    logger.exception("Unhandled exception on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error", "error_code": "INTERNAL_ERROR"},
    )


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/version")
def app_version() -> JSONResponse:
    return JSONResponse(
        content={"version": get_app_version()},
        headers={"Cache-Control": "no-cache"},
    )


app.include_router(setup_router)
app.include_router(auth_router)
app.include_router(board_router)
app.include_router(admin_router)
app.include_router(backup_router)
app.include_router(recurring_router)
app.include_router(templates_router)
app.include_router(notifications_router)


class NoCacheStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> StarletteResponse:
        resp = await super().get_response(path, scope)
        resp.headers["Cache-Control"] = "no-cache"
        return resp


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "index.html",
        headers={"Cache-Control": "no-cache"},
    )


app.mount("/static", NoCacheStaticFiles(directory=str(FRONTEND_DIR), check_dir=False), name="static")
