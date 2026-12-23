from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import APIRouter, Depends, File, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
from starlette.datastructures import UploadFile as StarletteUploadFile

from backend.core.auth import SESSION_COOKIE_NAME, require_admin
from backend.core.config import MAX_DB_UPLOAD_BYTES, MAX_JSON_UPLOAD_BYTES, today_in_tz
from backend.core.db import DB_LOCK, get_connection, record_audit_log
from backend.core.errors import AppError
from backend.services.backup import (
    create_temp_db_snapshot,
    export_full_json,
    list_backups,
    resolve_backup_file,
    restore_db_bytes,
    restore_json_payload,
    run_rolling_backup,
)

router = APIRouter(prefix="/api/backup", tags=["backup"])


async def _read_upload_limited(upload: UploadFile | StarletteUploadFile, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await upload.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            limit_label = (
                f"{max_bytes // (1024 * 1024)} MB" if max_bytes >= 1024 * 1024 else f"{max_bytes} bytes"
            )
            raise AppError(
                413,
                "PAYLOAD_TOO_LARGE",
                f"Backup file exceeds maximum size ({limit_label})",
            )
        chunks.append(chunk)
    return b"".join(chunks)


async def _read_body_limited(request: Request, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            limit_label = (
                f"{max_bytes // (1024 * 1024)} MB" if max_bytes >= 1024 * 1024 else f"{max_bytes} bytes"
            )
            raise AppError(
                413,
                "PAYLOAD_TOO_LARGE",
                f"Backup payload exceeds maximum size ({limit_label})",
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.get("/list")
def get_backup_list(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    return {"backups": list_backups()}


@router.post("/run")
def trigger_rolling_backup(
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    res = run_rolling_backup()
    with DB_LOCK, get_connection() as conn:
        record_audit_log(conn, admin, request, "run_backup")
        conn.commit()
    return {"backup": res}


@router.get("/db")
def download_db_backup(_admin: dict[str, Any] = Depends(require_admin)) -> FileResponse:
    tmp_path = create_temp_db_snapshot()
    filename = f"wbs-{today_in_tz().isoformat()}.db"
    return FileResponse(
        path=tmp_path,
        media_type="application/octet-stream",
        filename=filename,
        background=BackgroundTask(tmp_path.unlink, missing_ok=True),
    )


@router.get("/json")
def download_json_backup(_admin: dict[str, Any] = Depends(require_admin)) -> JSONResponse:
    payload = export_full_json()
    filename = f"wbs-backup-{today_in_tz().isoformat()}.json"
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/files/{filename}")
def download_backup_file(
    filename: str,
    _admin: dict[str, Any] = Depends(require_admin),
) -> FileResponse:
    target = resolve_backup_file(filename)
    media = "application/json" if target.suffix == ".json" else "application/octet-stream"
    return FileResponse(path=target, media_type=media, filename=target.name)


@router.post("/restore/db")
async def restore_db(
    request: Request,
    file: UploadFile = File(...),
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    data = await _read_upload_limited(file, MAX_DB_UPLOAD_BYTES)
    token = request.cookies.get(SESSION_COOKIE_NAME)

    def _do_restore() -> None:
        restore_db_bytes(data, session_token=token, current_user=admin)
        with DB_LOCK, get_connection() as conn:
            record_audit_log(conn, admin, request, "restore_db_backup", target_name=file.filename or "")
            conn.commit()

    await asyncio.to_thread(_do_restore)
    return {"ok": True}


@router.post("/restore/json")
async def restore_json(
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    content_type = (request.headers.get("content-type") or "").lower()
    if content_type.startswith("multipart/form-data"):
        form = await request.form()
        upload = form.get("file")
        if not isinstance(upload, StarletteUploadFile):
            raise AppError(400, "INVALID_BACKUP", "Missing backup file in multipart form")
        raw_bytes = await _read_upload_limited(upload, MAX_JSON_UPLOAD_BYTES)
    else:
        raw_bytes = await _read_body_limited(request, MAX_JSON_UPLOAD_BYTES)

    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AppError(400, "INVALID_BACKUP", f"Invalid JSON backup: {exc}") from exc

    token = request.cookies.get(SESSION_COOKIE_NAME)

    def _do_restore() -> None:
        restore_json_payload(parsed, session_token=token, current_user=admin)
        with DB_LOCK, get_connection() as conn:
            record_audit_log(conn, admin, request, "restore_json_backup")
            conn.commit()

    await asyncio.to_thread(_do_restore)
    return {"ok": True}
