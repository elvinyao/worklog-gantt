from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time
from collections import deque
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import Depends, Request, Response

from backend.core.config import (
    get_cookie_secure_mode,
    get_session_ttl_days,
    get_trust_proxy_headers,
)
from backend.core.errors import AppError

SESSION_COOKIE_NAME = "wbs_session"
_SCRYPT_N = 16384
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32

_LOGIN_WINDOW_SECONDS = 300.0
_LOGIN_MAX_FAILS_PER_ACCOUNT = 10
_LOGIN_MAX_FAILS_PER_IP = 30
_LOGIN_RATE_LOCK = threading.Lock()
_LOGIN_FAILS_BY_KEY: dict[str, deque[float]] = {}


def _prune_attempts(bucket: deque[float], now: float) -> None:
    cutoff = now - _LOGIN_WINDOW_SECONDS
    while bucket and bucket[0] < cutoff:
        bucket.popleft()


def check_login_rate_limit(client_ip: str, username: str) -> None:
    now = time.monotonic()
    acct_key = f"acct:{client_ip}:{username.lower()}"
    ip_key = f"ip:{client_ip}"
    with _LOGIN_RATE_LOCK:
        for key, limit in (
            (acct_key, _LOGIN_MAX_FAILS_PER_ACCOUNT),
            (ip_key, _LOGIN_MAX_FAILS_PER_IP),
        ):
            bucket = _LOGIN_FAILS_BY_KEY.get(key)
            if bucket is None:
                continue
            _prune_attempts(bucket, now)
            if not bucket:
                _LOGIN_FAILS_BY_KEY.pop(key, None)
                continue
            if len(bucket) >= limit:
                raise AppError(
                    429,
                    "RATE_LIMITED",
                    "Too many failed login attempts; please try again later",
                )


def record_login_failure(client_ip: str, username: str) -> None:
    now = time.monotonic()
    with _LOGIN_RATE_LOCK:
        for key in (f"acct:{client_ip}:{username.lower()}", f"ip:{client_ip}"):
            bucket = _LOGIN_FAILS_BY_KEY.setdefault(key, deque())
            _prune_attempts(bucket, now)
            bucket.append(now)


def clear_login_failures(client_ip: str, username: str) -> None:
    with _LOGIN_RATE_LOCK:
        _LOGIN_FAILS_BY_KEY.pop(f"acct:{client_ip}:{username.lower()}", None)


def reset_login_rate_limiter() -> None:
    with _LOGIN_RATE_LOCK:
        _LOGIN_FAILS_BY_KEY.clear()


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_SCRYPT_DKLEN,
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        scheme, n_s, r_s, p_s, salt_hex, dk_hex = stored_hash.split("$")
        if scheme != "scrypt":
            return False
        n, r, p = int(n_s), int(r_s), int(p_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(dk_hex)
    except (ValueError, AttributeError):
        return False

    actual = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        dklen=len(expected),
    )
    return hmac.compare_digest(actual, expected)


def create_session(conn: Any, user_id: int) -> tuple[str, str]:
    token = secrets.token_urlsafe(32)
    now = datetime.now(UTC)
    expires = now + timedelta(days=get_session_ttl_days())
    now_iso = now.isoformat(timespec="seconds")
    expires_iso = expires.isoformat(timespec="seconds")
    conn.execute(
        "INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (token, user_id, expires_iso, now_iso),
    )
    return token, expires_iso


def _is_secure_request(request: Request | None) -> bool:
    mode = get_cookie_secure_mode()
    if mode == "true":
        return True
    if mode == "false" or request is None:
        return False
    if request.url.scheme == "https":
        return True
    if get_trust_proxy_headers():
        proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
        return proto == "https"
    return False


def set_session_cookie(response: Response, token: str, request: Request | None = None) -> None:
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        secure=_is_secure_request(request),
        samesite="lax",
        path="/",
        max_age=get_session_ttl_days() * 86400,
    )


def clear_session_cookie(response: Response, request: Request | None = None) -> None:
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        samesite="lax",
        httponly=True,
        secure=_is_secure_request(request),
    )


PASSWORD_CHANGE_ALLOWED_PATHS = frozenset({"/api/auth/me", "/api/users/me/password"})
MIN_PASSWORD_LENGTH = 8


def validate_new_password(password: str, username: str = "") -> str:
    """Minimum strength for passwords chosen through the app (not for ADMIN_PASSWORD from the environment)."""
    if not isinstance(password, str) or len(password) < MIN_PASSWORD_LENGTH:
        raise AppError(400, "WEAK_PASSWORD", f"Password must be at least {MIN_PASSWORD_LENGTH} characters")
    if len(password) > 256:
        raise AppError(400, "WEAK_PASSWORD", "Password must be at most 256 characters")
    if len(set(password)) < 3:
        raise AppError(400, "WEAK_PASSWORD", "Password must not repeat one or two characters")
    if username and password.lower() == username.strip().lower():
        raise AppError(400, "WEAK_PASSWORD", "Password must differ from the username")
    return password


def get_current_user(request: Request) -> dict[str, Any]:
    from backend.core.db import DB_LOCK, get_connection, row_to_user

    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        raise AppError(401, "AUTH_REQUIRED", "Authentication required")

    now_iso = datetime.now(UTC).isoformat(timespec="seconds")
    with get_connection() as conn:
        row = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.role, u.color, u.chat_handle,
                   u.must_change_password, s.expires_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
        if row is None:
            raise AppError(401, "AUTH_REQUIRED", "Invalid or expired session")
        if row["expires_at"] <= now_iso:
            with DB_LOCK:
                conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                conn.commit()
            raise AppError(401, "AUTH_REQUIRED", "Session expired")
        user = row_to_user(row)
    # An account whose password was set by an administrator can do nothing but
    # read its own profile and choose a new password.
    if user["must_change_password"] and request.url.path not in PASSWORD_CHANGE_ALLOWED_PATHS:
        raise AppError(403, "PASSWORD_CHANGE_REQUIRED", "Choose a new password before continuing")
    return user


def require_admin(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    if user["role"] != "admin":
        raise AppError(403, "FORBIDDEN", "Administrator access required")
    return user
