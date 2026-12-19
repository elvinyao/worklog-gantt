from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from backend.backup import run_rolling_backup
from backend.config import get_backups_dir, today_in_tz
from backend.db import init_db
from backend.errors import AppError
from backend.routes_admin import router as admin_router
from backend.routes_auth import router as auth_router
from backend.routes_backup import router as backup_router
from backend.routes_board import router as board_router

logger = logging.getLogger(__name__)
FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"


async def _daily_backup_loop() -> None:
    # Delay first check so fast test runs don't race with background backups, while
    # long-running deployments reliably produce daily rolling backups.
    await asyncio.sleep(300)
    while True:
        try:
            today_file = get_backups_dir() / f"wbs-{today_in_tz().isoformat()}.db"
            if not today_file.exists():
                await asyncio.to_thread(run_rolling_backup)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Daily rolling backup check failed")
        await asyncio.sleep(3600)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    init_db()
    task = asyncio.create_task(_daily_backup_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="WBS Gantt Kanban", lifespan=lifespan)


@app.exception_handler(AppError)
async def app_error_handler(_request: Request, exc: AppError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "error_code": exc.error_code},
    )


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(auth_router)
app.include_router(board_router)
app.include_router(admin_router)
app.include_router(backup_router)


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html")


app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR), check_dir=False), name="static")
