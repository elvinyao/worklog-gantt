"""Boards: several independent Gantt boards in one instance.

A board owns its tasks, snapshots, recurring rules and revision counter. Users, task types,
holidays, templates and notification channels are shared by the whole instance. Boards are
archived, never deleted: an archived board stays readable and is skipped by background jobs.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request

from backend.core.auth import get_current_user, require_admin
from backend.core.config import now_iso_in_tz
from backend.core.db import (
    DB_LOCK,
    DEFAULT_BOARD_ID,
    MAX_BOARD_NAME_LEN,
    MAX_BOARDS,
    fetch_boards,
    get_connection,
    record_audit_log,
    require_board,
)
from backend.core.errors import AppError
from backend.domain.schemas import BoardCreateRequest, BoardPatchRequest

router = APIRouter(prefix="/api/boards", tags=["boards"])


def _clean_board_name(conn: sqlite3.Connection, raw: Any, *, exclude_id: int | None = None) -> str:
    name = " ".join(str(raw or "").split())
    if not name:
        raise AppError(400, "INVALID_INPUT", "Board name cannot be empty")
    if len(name) > MAX_BOARD_NAME_LEN:
        raise AppError(400, "INVALID_INPUT", f"Board name must be at most {MAX_BOARD_NAME_LEN} characters")
    # Names are what people pick a board by, so two boards never share one (archived included).
    for row in conn.execute("SELECT id, name FROM boards").fetchall():
        if int(row["id"]) != exclude_id and str(row["name"]).casefold() == name.casefold():
            raise AppError(409, "BOARD_NAME_TAKEN", f"A board named {name!r} already exists")
    return name


@router.get("")
def list_boards(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    with DB_LOCK, get_connection() as conn:
        boards = fetch_boards(conn, include_archived=user.get("role") == "admin")
    return {"boards": boards}


@router.post("", status_code=201)
def create_board(
    request: Request,
    body: BoardCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        name = _clean_board_name(conn, body.name)
        total = int(conn.execute("SELECT COUNT(*) FROM boards").fetchone()[0])
        if total >= MAX_BOARDS:
            raise AppError(409, "BOARD_LIMIT_REACHED", f"At most {MAX_BOARDS} boards are supported")
        next_order = int(conn.execute("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM boards").fetchone()[0])
        stamp = now_iso_in_tz()
        cur = conn.execute(
            "INSERT INTO boards (name, rev, sort_order, created_at, updated_at) VALUES (?, 1, ?, ?, ?)",
            (name, next_order, stamp, stamp),
        )
        board_id = int(cur.lastrowid or 0)
        record_audit_log(conn, admin, request, "create_board", target_id=str(board_id), target_name=name)
        conn.commit()
        board = require_board(conn, board_id)
        boards = fetch_boards(conn)
    return {"board": board, "boards": boards}


@router.patch("/{board_id}")
def rename_board(
    board_id: int,
    request: Request,
    body: BoardPatchRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        current = require_board(conn, board_id)
        name = _clean_board_name(conn, body.name, exclude_id=board_id)
        conn.execute(
            "UPDATE boards SET name = ?, updated_at = ? WHERE id = ?",
            (name, now_iso_in_tz(), board_id),
        )
        record_audit_log(
            conn,
            admin,
            request,
            "rename_board",
            target_id=str(board_id),
            target_name=name,
            detail={"from": current["name"]},
        )
        conn.commit()
        board = require_board(conn, board_id)
        boards = fetch_boards(conn)
    return {"board": board, "boards": boards}


def _set_archived(board_id: int, archived: bool, request: Request, admin: dict[str, Any]) -> dict[str, Any]:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        current = require_board(conn, board_id)
        if archived and board_id == DEFAULT_BOARD_ID:
            # Links without `?board=` open the default board, so it always stays usable.
            raise AppError(409, "BOARD_DEFAULT_REQUIRED", "The default board cannot be archived")
        if current["archived"] != archived:
            stamp = now_iso_in_tz()
            conn.execute(
                "UPDATE boards SET archived_at = ?, updated_at = ? WHERE id = ?",
                (stamp if archived else None, stamp, board_id),
            )
            record_audit_log(
                conn,
                admin,
                request,
                "archive_board" if archived else "unarchive_board",
                target_id=str(board_id),
                target_name=current["name"],
            )
        conn.commit()
        board = require_board(conn, board_id)
        boards = fetch_boards(conn)
    return {"board": board, "boards": boards}


@router.post("/{board_id}/archive")
def archive_board(
    board_id: int, request: Request, admin: dict[str, Any] = Depends(require_admin)
) -> dict[str, Any]:
    return _set_archived(board_id, True, request, admin)


@router.post("/{board_id}/unarchive")
def unarchive_board(
    board_id: int, request: Request, admin: dict[str, Any] = Depends(require_admin)
) -> dict[str, Any]:
    return _set_archived(board_id, False, request, admin)
