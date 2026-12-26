"""First-run setup: create the first administrator when the database has no accounts."""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, Request, Response

from backend.core.auth import create_session, set_session_cookie, validate_new_password
from backend.core.config import get_tz_name
from backend.core.db import (
    DB_LOCK,
    create_initial_admin,
    get_connection,
    is_setup_required,
    record_audit_log,
    row_to_user,
)
from backend.core.errors import AppError
from backend.domain.schemas import SetupRequest

router = APIRouter(prefix="/api", tags=["setup"])

_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$")


@router.get("/setup/status")
def setup_status() -> dict[str, Any]:
    with get_connection() as conn:
        return {"setup_required": is_setup_required(conn), "timezone": get_tz_name()}


@router.post("/setup")
def run_setup(request: Request, body: SetupRequest, response: Response) -> dict[str, Any]:
    username = body.username.strip()
    display_name = body.display_name.strip() or username
    if not _USERNAME_RE.match(username):
        raise AppError(
            400,
            "INVALID_INPUT",
            "Username must be 1-32 characters: letters, digits, '.', '_' or '-'",
        )
    if len(display_name) > 64:
        raise AppError(400, "INVALID_INPUT", "Display name must be at most 64 characters")
    validate_new_password(body.password, username)

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        # Checked inside the write transaction so two concurrent requests cannot both create an admin.
        if not is_setup_required(conn):
            raise AppError(409, "SETUP_ALREADY_DONE", "This instance is already set up")
        admin_id = create_initial_admin(
            conn,
            username=username,
            display_name=display_name,
            password=body.password,
            seed_demo=bool(body.seed_demo),
            demo_member_password=None,
        )
        row = conn.execute(
            """
            SELECT id, username, display_name, role, color, chat_handle, must_change_password
            FROM users WHERE id = ?
            """,
            (admin_id,),
        ).fetchone()
        user = row_to_user(row)
        record_audit_log(
            conn,
            user,
            request,
            "initial_setup",
            target_id=str(admin_id),
            target_name=f"{display_name} ({username})",
            detail={"seed_demo": bool(body.seed_demo)},
        )
        token, _ = create_session(conn, admin_id)
        conn.commit()

    set_session_cookie(response, token, request)
    return {"user": user}
