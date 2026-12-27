"""Finish-to-Start dependencies of a board: create, change the lag, delete, and shift late successors."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Depends, Request

from backend.core.auth import require_admin
from backend.core.boards import resolve_board_id
from backend.core.config import now_iso_in_tz
from backend.core.db import (
    DB_LOCK,
    bump_board_rev,
    check_expected_rev,
    count_archived_tasks,
    ensure_daily_snapshot,
    fetch_all_tasks,
    fetch_archived_tasks,
    fetch_dependencies,
    get_board_rev,
    get_connection,
    persist_task_layout,
    prune_orphan_dependencies,
    record_audit_log,
)
from backend.core.errors import AppError
from backend.domain.dependencies import (
    detect_dependency_conflicts,
    shift_successors,
    validate_lag_days,
    validate_new_dependency,
)
from backend.domain.holidays import load_working_calendar
from backend.domain.scheduler import detect_board_conflicts
from backend.domain.schemas import DependencyCreateRequest, DependencyPatchRequest, ExpectedRevRequest

router = APIRouter(prefix="/api", tags=["dependencies"])


def _rev_from(request: Request, body_rev: int | None) -> int | None:
    if body_rev is not None:
        return body_rev
    header = request.headers.get("X-Board-Rev")
    if header is None:
        return None
    try:
        return int(header)
    except ValueError as exc:
        raise AppError(400, "INVALID_INPUT", "X-Board-Rev must be an integer") from exc


def _answer(conn: Any, board_id: int, board_rev: int) -> dict[str, Any]:
    """Tasks travel with every answer so the client's undo history can follow the revision."""
    return {
        "dependencies": fetch_dependencies(conn, board_id),
        "tasks": fetch_all_tasks(conn, board_id),
        "board_rev": board_rev,
        "archived_count": count_archived_tasks(conn, board_id),
    }


@router.post("/dependencies", status_code=201)
def create_dependency(
    request: Request,
    body: DependencyCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    lag_days = validate_lag_days(body.lag_days)
    predecessor_id, successor_id = str(body.predecessor_id), str(body.successor_id)
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, _rev_from(request, body.expected_rev))
        prune_orphan_dependencies(conn, board_id)
        tasks = fetch_all_tasks(conn, board_id)
        validate_new_dependency(
            tasks,
            fetch_dependencies(conn, board_id),
            predecessor_id,
            successor_id,
            all_tasks=[*tasks, *fetch_archived_tasks(conn, board_id)],
            all_deps=fetch_dependencies(conn, board_id, include_archived=True),
        )
        # A link to an archived task is hidden, not gone: the same pair must not be stored twice.
        conn.execute(
            "DELETE FROM task_dependencies WHERE board_id = ? AND predecessor_id = ? AND successor_id = ?",
            (board_id, predecessor_id, successor_id),
        )
        cur = conn.execute(
            """
            INSERT INTO task_dependencies (board_id, predecessor_id, successor_id, lag_days, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (board_id, predecessor_id, successor_id, lag_days, now_iso_in_tz()),
        )
        dep_id = int(cur.lastrowid or 0)
        board_rev = bump_board_rev(conn, board_id)
        names = {t["id"]: t["name"] for t in tasks}
        record_audit_log(
            conn,
            admin,
            request,
            "create_dependency",
            target_id=str(dep_id),
            target_name=f"{names[predecessor_id]} → {names[successor_id]}",
            detail={"predecessor_id": predecessor_id, "successor_id": successor_id, "lag_days": lag_days},
        )
        conn.commit()
        return {"dependency_id": dep_id, **_answer(conn, board_id, board_rev)}


@router.patch("/dependencies/{dependency_id}")
def patch_dependency(
    dependency_id: int,
    request: Request,
    body: DependencyPatchRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    lag_days = validate_lag_days(body.lag_days)
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, _rev_from(request, body.expected_rev))
        row = conn.execute(
            "SELECT id FROM task_dependencies WHERE id = ? AND board_id = ?", (dependency_id, board_id)
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Dependency {dependency_id} not found")
        conn.execute("UPDATE task_dependencies SET lag_days = ? WHERE id = ?", (lag_days, dependency_id))
        board_rev = bump_board_rev(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "update_dependency",
            target_id=str(dependency_id),
            detail={"lag_days": lag_days},
        )
        conn.commit()
        return _answer(conn, board_id, board_rev)


@router.delete("/dependencies/{dependency_id}")
def delete_dependency(
    dependency_id: int,
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, _rev_from(request, body.expected_rev if body else None))
        row = conn.execute(
            "SELECT id FROM task_dependencies WHERE id = ? AND board_id = ?", (dependency_id, board_id)
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Dependency {dependency_id} not found")
        conn.execute("DELETE FROM task_dependencies WHERE id = ?", (dependency_id,))
        prune_orphan_dependencies(conn, board_id)
        board_rev = bump_board_rev(conn, board_id)
        record_audit_log(conn, admin, request, "delete_dependency", target_id=str(dependency_id))
        conn.commit()
        return _answer(conn, board_id, board_rev)


@router.post("/dependencies/shift")
def shift_late_successors(
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """One click: every task that starts before its predecessors allow moves to the first day it may."""
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, _rev_from(request, body.expected_rev if body else None))
        tasks = fetch_all_tasks(conn, board_id)
        deps = fetch_dependencies(conn, board_id)
        late_before = len(detect_dependency_conflicts(tasks, deps, holidays))
        # Shifting ends with the same clean-up as board repair. On a board that already has
        # out-of-range or overlapping tasks that would quietly change unrelated ones.
        found = detect_board_conflicts(tasks, holidays)
        if late_before and (found.get("out_of_bounds") or found.get("overlaps")):
            raise AppError(409, "DEPENDENCY_UNRESOLVED", "Repair the board conflicts first, then shift again")
        updated, moved = shift_successors(tasks, deps, holidays)
        if not moved:
            board_rev = get_board_rev(conn, board_id)
            conn.rollback()
            return {"moved_count": 0, **_answer(conn, board_id, board_rev)}
        persist_task_layout(conn, updated, now_iso)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "shift_dependents",
            detail={"moved_count": len(moved), "conflicts": late_before},
        )
        conn.commit()
        return {"moved_count": len(moved), **_answer(conn, board_id, board_rev)}
