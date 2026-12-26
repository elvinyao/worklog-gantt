"""Read-only sharing without an account (S-01 ~ S-03): share links and iCal subscriptions.

This is the only part of the API that answers without a session. It is off unless
`SHARE_LINKS_ENABLED=true`, and even then nothing is reachable until an administrator creates a
link. A link is a random token; the database keeps only its SHA-256, so a stolen database or
backup does not reveal working links. Public answers are trimmed (no notes, custom fields,
reminder notes, user names or handles), rate limited per client address and counted per link.
"""

from __future__ import annotations

import hashlib
import secrets
import threading
import time
from collections import deque
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import Response

from backend.core.auth import require_admin
from backend.core.boards import resolve_board_id
from backend.core.config import get_share_links_enabled, get_tz_name, now_iso_in_tz, today_in_tz
from backend.core.db import (
    DB_LOCK,
    extract_client_ip,
    fetch_all_task_types,
    fetch_all_tasks,
    fetch_all_users,
    fetch_board,
    get_board_rev,
    get_connection,
    record_audit_log,
    require_board,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_holidays_data
from backend.domain.ical_export import build_tasks_ics
from backend.domain.scheduler import WorkingCalendar
from backend.domain.schemas import ShareLinkCreateRequest

router = APIRouter(prefix="/api", tags=["share"])

SHARE_KINDS = ("view", "ical")
MAX_SHARE_LINKS_PER_BOARD = 50
MAX_SHARE_LABEL_LEN = 60
MAX_EXPIRY_DAYS = 3650
# Task fields a share view gets. Everything else (note, custom fields, reminder settings) stays.
SHARED_TASK_FIELDS = (
    "id",
    "kind",
    "parent_id",
    "name",
    "type_id",
    "owner_id",
    "status",
    "progress",
    "is_milestone",
    "start_date",
    "duration_days",
    "row_index",
    "lane_index",
    "lanes",
)

# Per client address: how many public requests, and how many with a wrong token, per window.
_WINDOW_SECONDS = 60.0
_MAX_REQUESTS_PER_WINDOW = 120
_MAX_MISSES_PER_WINDOW = 20
_RATE_LOCK = threading.Lock()
_HITS: dict[str, deque[float]] = {}
_MISSES: dict[str, deque[float]] = {}


def reset_share_rate_limiter() -> None:
    with _RATE_LOCK:
        _HITS.clear()
        _MISSES.clear()


def _prune(bucket: deque[float], now: float) -> None:
    while bucket and bucket[0] < now - _WINDOW_SECONDS:
        bucket.popleft()


def _check_rate(client_ip: str) -> None:
    now = time.monotonic()
    with _RATE_LOCK:
        hits = _HITS.setdefault(client_ip, deque())
        misses = _MISSES.setdefault(client_ip, deque())
        _prune(hits, now)
        _prune(misses, now)
        if len(hits) >= _MAX_REQUESTS_PER_WINDOW or len(misses) >= _MAX_MISSES_PER_WINDOW:
            raise AppError(429, "RATE_LIMITED", "Too many requests; please try again later")
        hits.append(now)
        # Keep the tables from growing without bound when many addresses each ask once.
        if len(_HITS) > 10_000:
            for key in [k for k, v in _HITS.items() if not v]:
                _HITS.pop(key, None)
                _MISSES.pop(key, None)


def _record_miss(client_ip: str) -> None:
    with _RATE_LOCK:
        _MISSES.setdefault(client_ip, deque()).append(time.monotonic())


def hash_share_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _require_enabled() -> None:
    if not get_share_links_enabled():
        raise AppError(403, "SHARING_DISABLED", "Share links are turned off on this server")


def _row_to_link(row: Any) -> dict[str, Any]:
    now_iso = datetime.now(UTC).isoformat(timespec="seconds")
    expired = bool(row["expires_at"]) and row["expires_at"] <= now_iso
    return {
        "id": int(row["id"]),
        "kind": row["kind"],
        "board_id": int(row["board_id"]),
        "owner_id": int(row["owner_id"]) if row["owner_id"] is not None else None,
        "label": row["label"],
        "token_hint": row["token_hint"],
        "created_at": row["created_at"],
        "expires_at": row["expires_at"],
        "revoked_at": row["revoked_at"],
        "last_used_at": row["last_used_at"],
        "use_count": int(row["use_count"]),
        "active": row["revoked_at"] is None and not expired,
    }


# --------------------------------------------------------------------------- administrators


@router.get("/share-links")
def list_share_links(
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    with get_connection() as conn:
        require_board(conn, board_id)
        rows = conn.execute(
            "SELECT * FROM share_links WHERE board_id = ? ORDER BY id DESC", (board_id,)
        ).fetchall()
        return {"enabled": get_share_links_enabled(), "links": [_row_to_link(r) for r in rows]}


@router.post("/share-links", status_code=201)
def create_share_link(
    request: Request,
    body: ShareLinkCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    _require_enabled()
    kind = str(body.kind or "").strip()
    if kind not in SHARE_KINDS:
        raise AppError(400, "INVALID_INPUT", "kind must be 'view' or 'ical'")
    label = str(body.label or "").strip()
    if len(label) > MAX_SHARE_LABEL_LEN:
        raise AppError(400, "INVALID_INPUT", f"label is limited to {MAX_SHARE_LABEL_LEN} characters")
    expires_at: str | None = None
    days = body.expires_in_days
    if days is not None:
        if isinstance(days, bool) or not isinstance(days, int) or not 1 <= days <= MAX_EXPIRY_DAYS:
            raise AppError(400, "INVALID_INPUT", f"expires_in_days must be from 1 to {MAX_EXPIRY_DAYS}")
        expires_at = (datetime.now(UTC) + timedelta(days=days)).isoformat(timespec="seconds")
    owner_id = body.owner_id
    if owner_id is not None and (
        kind != "ical" or isinstance(owner_id, bool) or not isinstance(owner_id, int)
    ):
        raise AppError(400, "INVALID_INPUT", "owner_id is only for iCal links and must be a user id")

    token = secrets.token_urlsafe(32)
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        require_board(conn, board_id)
        if (
            owner_id is not None
            and conn.execute("SELECT 1 FROM users WHERE id = ?", (owner_id,)).fetchone() is None
        ):
            raise AppError(400, "INVALID_INPUT", "owner_id names a user that does not exist")
        live = conn.execute(
            "SELECT COUNT(*) FROM share_links WHERE board_id = ? AND revoked_at IS NULL", (board_id,)
        ).fetchone()[0]
        if live >= MAX_SHARE_LINKS_PER_BOARD:
            raise AppError(400, "SHARE_LINK_LIMIT", f"At most {MAX_SHARE_LINKS_PER_BOARD} links per board")
        cur = conn.execute(
            """
            INSERT INTO share_links (
                kind, board_id, owner_id, label, token_hash, token_hint, created_by, created_at, expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                kind,
                board_id,
                owner_id,
                label,
                hash_share_token(token),
                token[:4],
                int(admin["id"]),
                now_iso_in_tz(),
                expires_at,
            ),
        )
        link_id = int(cur.lastrowid or 0)
        record_audit_log(
            conn,
            admin,
            request,
            "create_share_link",
            target_id=str(link_id),
            target_name=label or kind,
            detail={"kind": kind, "board_id": board_id, "owner_id": owner_id, "expires_at": expires_at},
        )
        conn.commit()
        row = conn.execute("SELECT * FROM share_links WHERE id = ?", (link_id,)).fetchone()
    path = f"/share/{token}" if kind == "view" else f"/api/ical/{token}.ics"
    # The token is shown this once; afterwards only its first characters identify the link.
    return {"link": _row_to_link(row), "token": token, "path": path}


@router.delete("/share-links/{link_id}")
def revoke_share_link(
    link_id: int,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """Revoking works even while sharing is switched off: closing access must always be possible."""
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT * FROM share_links WHERE id = ? AND board_id = ?", (link_id, board_id)
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Share link {link_id} not found")
        if row["revoked_at"] is None:
            conn.execute("UPDATE share_links SET revoked_at = ? WHERE id = ?", (now_iso_in_tz(), link_id))
            record_audit_log(
                conn,
                admin,
                request,
                "revoke_share_link",
                target_id=str(link_id),
                target_name=row["label"] or row["kind"],
                detail={"kind": row["kind"], "board_id": board_id},
            )
            conn.commit()
        row = conn.execute("SELECT * FROM share_links WHERE id = ?", (link_id,)).fetchone()
        return {"link": _row_to_link(row)}


# ------------------------------------------------------------------------------- public


def _open_link(request: Request, token: str, kind: str) -> dict[str, Any]:
    """Resolve a token to its link, or answer 404 exactly as for a token that never existed."""
    client_ip = extract_client_ip(request) or "unknown"
    _check_rate(client_ip)
    not_found = AppError(404, "SHARE_NOT_FOUND", "This link is not valid or no longer available")
    if not get_share_links_enabled() or not 20 <= len(token) <= 128:
        _record_miss(client_ip)
        raise not_found
    now_iso = datetime.now(UTC).isoformat(timespec="seconds")
    today_iso = today_in_tz().isoformat()
    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM share_links WHERE token_hash = ? AND kind = ?", (hash_share_token(token), kind)
        ).fetchone()
        if (
            row is None
            or row["revoked_at"] is not None
            or (row["expires_at"] and row["expires_at"] <= now_iso)
            or fetch_board(conn, int(row["board_id"])) is None
        ):
            _record_miss(client_ip)
            raise not_found
        # Access audit: a counter and last-use time on every request, and one audit-log line per
        # link, client address and day (a calendar app polls many times a day).
        seen_today = (row["last_used_at"] or "")[:10] == today_iso and row["last_used_ip"] == client_ip
        conn.execute(
            "UPDATE share_links SET use_count = use_count + 1, last_used_at = ?, last_used_ip = ?"
            " WHERE id = ?",
            (now_iso_in_tz(), client_ip, int(row["id"])),
        )
        if not seen_today:
            record_audit_log(
                conn,
                {"id": None, "username": f"share-link #{row['id']}"},
                request,
                "share_link_access",
                target_id=str(row["id"]),
                target_name=row["label"] or row["kind"],
                detail={"kind": row["kind"], "board_id": int(row["board_id"])},
            )
        conn.commit()
        return _row_to_link(row)


def _calendar(hol_data: dict[str, Any]) -> WorkingCalendar:
    return WorkingCalendar(
        holidays=frozenset(hol_data["holidays"]),
        workdays=frozenset(hol_data["special_workdays"]),
        work_week=frozenset(hol_data["work_week"]),
    )


@router.get("/share/{token}/board")
def get_shared_board(token: str, request: Request) -> dict[str, Any]:
    link = _open_link(request, token, "view")
    hol_data = load_holidays_data()
    with get_connection() as conn:
        board = require_board(conn, link["board_id"])
        tasks = fetch_all_tasks(conn, link["board_id"])
        users = fetch_all_users(conn)
        task_types = fetch_all_task_types(conn)
        board_rev = get_board_rev(conn, link["board_id"])
    return {
        "shared": True,
        "tasks": [
            {**{k: t.get(k) for k in SHARED_TASK_FIELDS}, "note": "", "custom_fields": []} for t in tasks
        ],
        # People appear by display name and colour only.
        "users": [
            {
                "id": u["id"],
                "username": "",
                "display_name": u["display_name"],
                "role": "user",
                "color": u["color"],
            }
            for u in users
        ],
        "task_types": task_types,
        "holidays": hol_data["holidays"],
        "holiday_names": hol_data["holiday_names"],
        "special_workdays": hol_data["special_workdays"],
        "special_workday_names": hol_data["special_workday_names"],
        "work_week": hol_data["work_week"],
        "timezone": get_tz_name(),
        "board_rev": board_rev,
        "board": {"id": board["id"], "name": board["name"], "archived": board["archived"]},
        "boards": [],
        "conflicts": {"out_of_bounds": [], "overflowing_groups": [], "overlaps": []},
        "archived_count": 0,
        "expires_at": link["expires_at"],
    }


@router.get("/ical/{token}.ics")
def get_ical_feed(token: str, request: Request) -> Response:
    link = _open_link(request, token, "ical")
    hol_data = load_holidays_data()
    with get_connection() as conn:
        board = require_board(conn, link["board_id"])
        tasks = fetch_all_tasks(conn, link["board_id"])
        users_by_id = {u["id"]: u for u in fetch_all_users(conn)}
    owner = users_by_id.get(link["owner_id"]) if link["owner_id"] is not None else None
    name = board["name"] if owner is None else f"{board['name']} – {owner['display_name']}"
    body = build_tasks_ics(
        tasks,
        _calendar(hol_data),
        calendar_name=name,
        users_by_id=users_by_id,
        owner_id=link["owner_id"],
    )
    return Response(
        content=body,
        media_type="text/calendar; charset=utf-8",
        headers={"Cache-Control": "private, max-age=300", "X-Robots-Tag": "noindex"},
    )
