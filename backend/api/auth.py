from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request, Response

from backend.core.auth import (
    SESSION_COOKIE_NAME,
    check_login_rate_limit,
    clear_login_failures,
    clear_session_cookie,
    create_session,
    get_current_user,
    hash_password,
    record_login_failure,
    set_session_cookie,
    validate_new_password,
    verify_password,
)
from backend.core.db import DB_LOCK, extract_client_ip, get_connection, record_audit_log, row_to_user
from backend.core.errors import AppError
from backend.domain.schemas import (
    LoginRequest,
    UpdateMyColorRequest,
    UpdateMyPasswordRequest,
    validate_hex_color,
)

router = APIRouter(prefix="/api", tags=["auth"])


@router.post("/auth/login")
def login(request: Request, body: LoginRequest, response: Response) -> dict[str, Any]:
    username = body.username.strip()
    client_ip = extract_client_ip(request) or "unknown"
    check_login_rate_limit(client_ip, username)
    if not username or not body.password:
        record_login_failure(client_ip, username)
        raise AppError(401, "INVALID_CREDENTIALS", "Invalid username or password")

    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            """
            SELECT id, username, display_name, password_hash, role, color, chat_handle,
                   must_change_password
            FROM users
            WHERE username = ?
            """,
            (username,),
        ).fetchone()
        if row is None or not verify_password(body.password, row["password_hash"]):
            record_login_failure(client_ip, username)
            raise AppError(401, "INVALID_CREDENTIALS", "Invalid username or password")

        token, _ = create_session(conn, int(row["id"]))
        conn.commit()
        user = row_to_user(row)

    clear_login_failures(client_ip, username)
    set_session_cookie(response, token, request)
    return {"user": user}


@router.post("/auth/logout")
def logout(request: Request, response: Response) -> dict[str, bool]:
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if token:
        with DB_LOCK, get_connection() as conn:
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
            conn.commit()
    clear_session_cookie(response, request)
    return {"ok": True}


@router.get("/auth/me")
def me(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    return {"user": user}


@router.patch("/users/me/color")
def update_my_color(
    request: Request,
    body: UpdateMyColorRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    color = validate_hex_color(body.color)
    with DB_LOCK, get_connection() as conn:
        conn.execute("UPDATE users SET color = ? WHERE id = ?", (color, user["id"]))
        record_audit_log(
            conn,
            user,
            request,
            "update_my_color",
            target_id=str(user["id"]),
            target_name=user["username"],
            detail={"color": color},
        )
        conn.commit()
        row = conn.execute(
            "SELECT id, username, display_name, role, color, chat_handle FROM users WHERE id = ?",
            (user["id"],),
        ).fetchone()
        return {"user": row_to_user(row)}


@router.patch("/users/me/password")
def update_my_password(
    request: Request,
    body: UpdateMyPasswordRequest,
    user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, bool]:
    if not body.new_password:
        raise AppError(400, "INVALID_INPUT", "New password cannot be empty")
    validate_new_password(body.new_password, user["username"])
    if body.new_password == body.current_password:
        raise AppError(400, "WEAK_PASSWORD", "New password must differ from the current one")
    current_token = request.cookies.get(SESSION_COOKIE_NAME) or ""
    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT password_hash FROM users WHERE id = ?",
            (user["id"],),
        ).fetchone()
        if row is None or not verify_password(body.current_password, row["password_hash"]):
            raise AppError(400, "INVALID_CREDENTIALS", "Current password is incorrect")
        conn.execute(
            "UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?",
            (hash_password(body.new_password), user["id"]),
        )
        # Invalidate all other sessions for this user immediately
        conn.execute(
            "DELETE FROM sessions WHERE user_id = ? AND token != ?",
            (user["id"], current_token),
        )
        record_audit_log(
            conn,
            user,
            request,
            "update_my_password",
            target_id=str(user["id"]),
            target_name=user["username"],
        )
        conn.commit()
    return {"ok": True}
