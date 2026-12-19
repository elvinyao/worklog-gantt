from __future__ import annotations

import json
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Query

from backend.auth import get_current_user, require_admin
from backend.config import get_tz_name, now_iso_in_tz, today_in_tz
from backend.db import (
    DB_LOCK,
    fetch_all_task_types,
    fetch_all_tasks,
    fetch_all_users,
    get_connection,
    persist_task_layout,
    row_to_snapshot_full,
    row_to_snapshot_meta,
)
from backend.errors import AppError
from backend.holidays import load_holidays
from backend.scheduler import (
    apply_move,
    apply_patch_schedule,
    compact_board,
    parse_date,
    place_child,
    place_top,
    validate_duration,
    validate_tasks_scoped,
)
from backend.schemas import (
    VALID_KINDS,
    SnapshotCreateRequest,
    TaskCreateRequest,
    TaskMoveRequest,
    TaskPatchRequest,
    validate_status,
)

router = APIRouter(prefix="/api", tags=["board"])


@router.get("/board")
def get_board(_user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    holidays = load_holidays()
    with get_connection() as conn:
        return {
            "tasks": fetch_all_tasks(conn),
            "users": fetch_all_users(conn),
            "task_types": fetch_all_task_types(conn),
            "holidays": holidays,
            "timezone": get_tz_name(),
        }


@router.post("/tasks")
def create_task(
    body: TaskCreateRequest,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    if body.kind not in VALID_KINDS:
        raise AppError(400, "INVALID_INPUT", f"Invalid task kind: {body.kind!r}")
    name = body.name.strip()
    if not name:
        raise AppError(400, "INVALID_INPUT", "Task name is required")
    status = validate_status(body.status)
    duration_days = validate_duration(body.duration_days)

    if body.kind == "group" and body.parent_id is not None:
        raise AppError(400, "PARENT_IMMUTABLE", "Group cannot have a parent_id")

    type_id = None if body.kind == "group" else body.type_id
    now_iso = now_iso_in_tz()
    holidays = load_holidays()

    with DB_LOCK:
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM users WHERE id = ?", (body.owner_id,)).fetchone() is None:
                raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")
            if type_id is not None:
                if conn.execute("SELECT 1 FROM task_types WHERE id = ?", (type_id,)).fetchone() is None:
                    raise AppError(404, "NOT_FOUND", f"Task type {type_id} not found")

            tasks = fetch_all_tasks(conn)
            if body.parent_id is None:
                row_idx, start_d = place_top(
                    tasks,
                    duration_days,
                    holidays,
                    start_date=body.start_date,
                    row_index=body.row_index,
                    anchor_date=today_in_tz(),
                )
                lane_idx = 0
            else:
                lane_idx, start_d = place_child(
                    tasks,
                    body.parent_id,
                    duration_days,
                    holidays,
                    start_date=body.start_date,
                    lane_index=body.lane_index,
                )
                row_idx = 0

            task_id = f"{'g' if body.kind == 'group' else 't'}_{uuid.uuid4().hex[:8]}"
            new_task = {
                "id": task_id,
                "kind": body.kind,
                "parent_id": body.parent_id,
                "name": name,
                "type_id": type_id,
                "owner_id": body.owner_id,
                "status": status,
                "note": body.note or "",
                "start_date": start_d.isoformat(),
                "duration_days": duration_days,
                "row_index": row_idx,
                "lane_index": lane_idx,
                "lanes": 1,
            }
            tasks.append(new_task)
            validate_tasks_scoped(tasks, holidays, {task_id})
            compact_board(tasks)

            conn.execute(
                """
                INSERT INTO tasks (
                    id, kind, parent_id, name, type_id, owner_id, status, note,
                    start_date, duration_days, row_index, lane_index, lanes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_task["id"],
                    new_task["kind"],
                    new_task["parent_id"],
                    new_task["name"],
                    new_task["type_id"],
                    new_task["owner_id"],
                    new_task["status"],
                    new_task["note"],
                    new_task["start_date"],
                    new_task["duration_days"],
                    new_task["row_index"],
                    new_task["lane_index"],
                    new_task["lanes"],
                    now_iso,
                    now_iso,
                ),
            )
            persist_task_layout(conn, tasks, now_iso)
            conn.commit()

            all_tasks = fetch_all_tasks(conn)
            created = next(t for t in all_tasks if t["id"] == task_id)
            return {"task": created, "tasks": all_tasks}


@router.patch("/tasks/{task_id}")
def patch_task(
    task_id: str,
    body: TaskPatchRequest,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    fields = body.model_fields_set
    now_iso = now_iso_in_tz()
    holidays = load_holidays()

    with DB_LOCK:
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            tasks = fetch_all_tasks(conn)
            target = next((t for t in tasks if t["id"] == task_id), None)
            if target is None:
                raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")

            if "parent_id" in fields and body.parent_id != target["parent_id"]:
                raise AppError(400, "PARENT_IMMUTABLE", "Cannot change parent_id of an existing task")
            if "kind" in fields and body.kind != target["kind"]:
                raise AppError(400, "PARENT_IMMUTABLE", "Cannot change kind of an existing task")

            name = target["name"]
            if "name" in fields and body.name is not None:
                name = body.name.strip()
                if not name:
                    raise AppError(400, "INVALID_INPUT", "Task name cannot be empty")

            status = target["status"]
            if "status" in fields and body.status is not None:
                status = validate_status(body.status)

            owner_id = target["owner_id"]
            if "owner_id" in fields and body.owner_id is not None:
                if conn.execute("SELECT 1 FROM users WHERE id = ?", (body.owner_id,)).fetchone() is None:
                    raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")
                owner_id = body.owner_id

            type_id = target["type_id"]
            if "type_id" in fields:
                if target["kind"] == "group":
                    type_id = None
                else:
                    if body.type_id is not None:
                        if conn.execute("SELECT 1 FROM task_types WHERE id = ?", (body.type_id,)).fetchone() is None:
                            raise AppError(404, "NOT_FOUND", f"Task type {body.type_id} not found")
                    type_id = body.type_id

            note = target["note"]
            if "note" in fields and body.note is not None:
                note = body.note

            if "duration_days" in fields and body.duration_days is not None:
                dur_val = validate_duration(body.duration_days)
            else:
                dur_val = None

            if "start_date" in fields and body.start_date is not None:
                parse_date(body.start_date)

            start_changed = "start_date" in fields and body.start_date is not None and body.start_date != target["start_date"]
            dur_changed = dur_val is not None and dur_val != target["duration_days"]

            if start_changed or dur_changed:
                updated_tasks = apply_patch_schedule(
                    tasks,
                    task_id,
                    holidays,
                    start_date_str=body.start_date if start_changed else None,
                    duration_days=dur_val if dur_changed else None,
                    shift_children=body.shift_children,
                )
            else:
                updated_tasks = None

            conn.execute(
                """
                UPDATE tasks
                SET name = ?, type_id = ?, owner_id = ?, status = ?, note = ?, updated_at = ?
                WHERE id = ?
                """,
                (name, type_id, owner_id, status, note, now_iso, task_id),
            )
            if updated_tasks is not None:
                persist_task_layout(conn, updated_tasks, now_iso)
            conn.commit()

            all_tasks = fetch_all_tasks(conn)
            updated = next(t for t in all_tasks if t["id"] == task_id)
            return {"task": updated, "tasks": all_tasks}


@router.put("/board/tasks/move")
def move_task(
    body: TaskMoveRequest,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    duration_days = validate_duration(body.duration_days)
    holidays = load_holidays()
    now_iso = now_iso_in_tz()

    with DB_LOCK:
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            tasks = fetch_all_tasks(conn)
            updated_tasks = apply_move(
                tasks,
                body.task_id,
                body.mode,
                body.start_date,
                duration_days,
                holidays,
                row_index=body.row_index,
                lane_index=body.lane_index,
            )
            persist_task_layout(conn, updated_tasks, now_iso)
            conn.commit()
            return {"tasks": fetch_all_tasks(conn)}


@router.delete("/tasks/{task_id}")
def delete_task(
    task_id: str,
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    now_iso = now_iso_in_tz()
    with DB_LOCK:
        with get_connection() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT id FROM tasks WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")
            conn.execute("DELETE FROM tasks WHERE parent_id = ?", (task_id,))
            conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
            remaining = compact_board(fetch_all_tasks(conn))
            persist_task_layout(conn, remaining, now_iso)
            conn.commit()
            return {"tasks": fetch_all_tasks(conn)}


@router.get("/snapshots")
def list_snapshots(_user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo
            FROM snapshots
            ORDER BY id DESC
            """
        ).fetchall()
        return {"snapshots": [row_to_snapshot_meta(r) for r in rows]}


@router.post("/snapshots")
def create_snapshot(
    body: SnapshotCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    holidays = load_holidays()
    now_iso = now_iso_in_tz()
    snap_date = today_in_tz().isoformat()

    with DB_LOCK:
        with get_connection() as conn:
            payload = {
                "tasks": fetch_all_tasks(conn),
                "users": fetch_all_users(conn),
                "task_types": fetch_all_task_types(conn),
                "holidays": holidays,
            }
            cur = conn.execute(
                """
                INSERT INTO snapshots (created_at, snapshot_date, created_by, created_by_name, memo, payload_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    now_iso,
                    snap_date,
                    admin["id"],
                    admin["display_name"],
                    body.memo or "",
                    json.dumps(payload, ensure_ascii=False),
                ),
            )
            snap_id = int(cur.lastrowid)
            conn.commit()
            row = conn.execute(
                "SELECT id, created_at, snapshot_date, created_by_name, memo FROM snapshots WHERE id = ?",
                (snap_id,),
            ).fetchone()
            return {"snapshot": row_to_snapshot_meta(row)}


# Registered BEFORE /snapshots/{snapshot_id} so "by-date" is never parsed as an int ID
@router.get("/snapshots/by-date")
def get_snapshot_by_date(
    date: str = Query(...),
    _user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    target = parse_date(date).isoformat()
    with get_connection() as conn:
        row = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo, payload_json
            FROM snapshots
            WHERE snapshot_date <= ?
            ORDER BY snapshot_date DESC, id DESC
            LIMIT 1
            """,
            (target,),
        ).fetchone()
        if row is None:
            raise AppError(404, "SNAPSHOT_NOT_FOUND_FOR_DATE", f"No snapshot found on or before {target}")
        return {"snapshot": row_to_snapshot_full(row)}


@router.get("/snapshots/{snapshot_id}")
def get_snapshot(
    snapshot_id: int,
    _user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    with get_connection() as conn:
        row = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo, payload_json
            FROM snapshots
            WHERE id = ?
            """,
            (snapshot_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Snapshot {snapshot_id} not found")
        return {"snapshot": row_to_snapshot_full(row)}
