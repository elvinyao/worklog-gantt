"""Session undo / redo: put the active tasks back to a state the client saw earlier.

The browser keeps the task list it had before and after each of its own edits. Undo sends the
earlier list back here together with the board revision its last edit produced. If anyone else
changed the board in between, the revision check answers 409 and nothing is applied, so undo can
never overwrite somebody else's work. Archived tasks are never touched.
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from fastapi import APIRouter, Depends, Request

from backend.core.auth import require_admin
from backend.core.board_fields import BoardFields, fetch_board_fields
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
    get_connection,
    group_has_dependents,
    persist_task_layout,
    record_audit_log,
    sync_parent_progress,
)
from backend.core.errors import AppError
from backend.domain.dependencies import _has_cycle, _implied_edges
from backend.domain.holidays import load_working_calendar
from backend.domain.scheduler import (
    _validate_non_negative_index,
    compact_board,
    parse_date,
    validate_board,
    validate_duration,
)
from backend.domain.schemas import (
    VALID_KINDS,
    BoardStateRequest,
    validate_custom_fields,
    validate_progress,
    validate_status,
)

router = APIRouter(prefix="/api", tags=["undo"])

MAX_STATE_TASKS = 5000
MAX_TASK_ID_LENGTH = 64
MAX_TASK_TEXT_LENGTH = 20000

# Columns an undo may write back on a task that still exists.
_RESTORED_COLUMNS = (
    "kind",
    "parent_id",
    "name",
    "type_id",
    "owner_id",
    "status",
    "progress",
    "is_milestone",
    "note",
    "start_date",
    "duration_days",
    "row_index",
    "lane_index",
    "lanes",
    "reminder_enabled",
    "reminder_note",
    "custom_fields",
)


def _text(value: Any, field: str, *, required: bool = False) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or len(value) > MAX_TASK_TEXT_LENGTH:
        raise AppError(400, "INVALID_INPUT", f"Invalid {field}")
    if required and not value.strip():
        raise AppError(400, "INVALID_INPUT", f"{field} is required")
    return value


def _int_id(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise AppError(400, "INVALID_INPUT", f"Invalid {field}")
    return value


def _clean_task(raw: Any) -> dict[str, Any]:
    """Validate one task of the requested state and reduce it to the fields undo may write."""
    if not isinstance(raw, dict):
        raise AppError(400, "INVALID_INPUT", "Each task must be an object")
    task_id = raw.get("id")
    if not isinstance(task_id, str) or not task_id or len(task_id) > MAX_TASK_ID_LENGTH:
        raise AppError(400, "INVALID_INPUT", "Invalid task id")
    kind = raw.get("kind")
    if kind not in VALID_KINDS:
        raise AppError(400, "INVALID_INPUT", f"Invalid task kind: {kind!r}")
    parent_id = raw.get("parent_id")
    if parent_id is not None and (not isinstance(parent_id, str) or len(parent_id) > MAX_TASK_ID_LENGTH):
        raise AppError(400, "INVALID_INPUT", "Invalid parent_id")
    status = validate_status(_text(raw.get("status"), "status", required=True))
    start_date = _text(raw.get("start_date"), "start_date", required=True)
    parse_date(start_date)
    lanes = _validate_non_negative_index(raw.get("lanes", 1), "lanes")
    type_id = None if kind == "group" or raw.get("type_id") is None else _int_id(raw["type_id"], "type_id")
    return {
        "id": task_id,
        "kind": kind,
        "parent_id": parent_id,
        "name": _text(raw.get("name"), "name", required=True).strip(),
        "type_id": type_id,
        "owner_id": _int_id(raw.get("owner_id"), "owner_id"),
        "status": status,
        "progress": validate_progress(raw.get("progress", 0)),
        "is_milestone": bool(raw.get("is_milestone", False)) and kind != "group",
        "note": _text(raw.get("note"), "note"),
        "start_date": start_date,
        "duration_days": validate_duration(raw.get("duration_days")),
        "row_index": _validate_non_negative_index(raw.get("row_index", 0), "row_index"),
        "lane_index": _validate_non_negative_index(raw.get("lane_index", 0), "lane_index"),
        "lanes": max(1, lanes),
        "reminder_enabled": bool(raw.get("reminder_enabled", True)),
        "reminder_note": _text(raw.get("reminder_note"), "reminder_note"),
        "custom_fields": validate_custom_fields(raw.get("custom_fields")),
        # Only used when a deleted task is put back
        "recurring_rule_id": raw.get("recurring_rule_id"),
        "occurrence_date": raw.get("occurrence_date"),
    }


def _recurring_link(conn: sqlite3.Connection, board_id: int, task: dict[str, Any]) -> tuple[Any, Any]:
    """A re-created task keeps its recurring-series link only if that link is still valid and free."""
    rule_id, occurrence = task.get("recurring_rule_id"), task.get("occurrence_date")
    if not isinstance(rule_id, str) or not rule_id or len(rule_id) > 64 or not isinstance(occurrence, str):
        return None, None
    try:
        parse_date(occurrence)
    except AppError:
        return None, None
    known = conn.execute(
        "SELECT 1 FROM recurring_rules WHERE id = ? AND board_id = ?", (rule_id, board_id)
    ).fetchone()
    if known is None:
        return None, None
    taken = conn.execute(
        "SELECT 1 FROM tasks WHERE recurring_rule_id = ? AND occurrence_date = ?",
        (rule_id, occurrence),
    ).fetchone()
    return (None, None) if taken is not None else (rule_id, occurrence)


def _columns(task: dict[str, Any], fields: BoardFields) -> tuple[Any, ...]:
    return (
        task["kind"],
        task["parent_id"],
        task["name"],
        task["type_id"],
        task["owner_id"],
        task["status"],
        task["progress"],
        1 if task["is_milestone"] else 0,
        task["note"],
        task["start_date"],
        task["duration_days"],
        task["row_index"],
        task["lane_index"],
        task["lanes"],
        1 if task["reminder_enabled"] else 0,
        task["reminder_note"],
        # Values come back; the names and options of the board's fields stay as they are now.
        json.dumps(fields.store(task["custom_fields"]), ensure_ascii=False),
    )


@router.put("/board/state")
def restore_board_state(
    request: Request,
    body: BoardStateRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    if body.expected_rev is None:
        raise AppError(400, "INVALID_INPUT", "expected_rev is required")
    if len(body.tasks) > MAX_STATE_TASKS:
        raise AppError(400, "INVALID_INPUT", "Too many tasks")
    action = "redo" if body.direction == "redo" else "undo"

    wanted = [_clean_task(raw) for raw in body.tasks]
    wanted_by_id = {t["id"]: t for t in wanted}
    if len(wanted_by_id) != len(wanted):
        raise AppError(400, "INVALID_INPUT", "Duplicate task id")

    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, body.expected_rev)

        current = {t["id"]: t for t in fetch_all_tasks(conn, board_id)}
        user_ids = {int(r["id"]) for r in conn.execute("SELECT id FROM users")}
        type_ids = {int(r["id"]) for r in conn.execute("SELECT id FROM task_types")}

        to_insert = [t for t in wanted if t["id"] not in current]
        for task in wanted:
            if task["owner_id"] not in user_ids:
                raise AppError(409, "UNDO_UNAVAILABLE", "A task owner no longer exists")
            if task["type_id"] is not None and task["type_id"] not in type_ids:
                raise AppError(409, "UNDO_UNAVAILABLE", "A task type no longer exists")
        for task in to_insert:
            # An id that still exists here is an archived task: archiving is outside undo.
            if conn.execute("SELECT 1 FROM tasks WHERE id = ?", (task["id"],)).fetchone() is not None:
                raise AppError(409, "UNDO_UNAVAILABLE", "A task was archived in the meantime")

        # The state as a whole has to be a legal board before anything is written.
        validate_board(wanted, holidays)
        # Putting a task back into a group must not close a loop with a link added since.
        if _has_cycle(
            _implied_edges(
                [*wanted, *fetch_archived_tasks(conn, board_id)],
                fetch_dependencies(conn, board_id, include_archived=True),
            )
        ):
            raise AppError(409, "UNDO_UNAVAILABLE", "A dependency added since links a task and its group")

        removed = [t for tid, t in current.items() if tid not in wanted_by_id]
        # Deleting a group cascades to its children, archived ones included, and a group that
        # stops being a group would orphan them: archived rows are outside undo.
        for task in current.values():
            if task["kind"] != "group":
                continue
            after = wanted_by_id.get(task["id"])
            if after is not None and after["kind"] == "group":
                continue
            # A group that only stops being a group keeps its row, so its recurring rules would
            # stay behind pointing at a plain task; a removed group takes them along (below).
            if after is None:
                blocked = conn.execute(
                    "SELECT 1 FROM tasks WHERE parent_id = ? AND archived_at IS NOT NULL LIMIT 1",
                    (task["id"],),
                ).fetchone()
            else:
                blocked = group_has_dependents(conn, task["id"], archived_only=True)
            if blocked:
                raise AppError(
                    409, "UNDO_UNAVAILABLE", "A parent task still has archived child tasks or recurring rules"
                )
        changed = 0
        board_fields = BoardFields(conn, board_id)
        for task in removed:
            if task["kind"] == "group":
                conn.execute("DELETE FROM recurring_rules WHERE parent_id = ?", (task["id"],))
        for task in sorted(removed, key=lambda t: t["parent_id"] is None):  # children first
            conn.execute(
                "DELETE FROM tasks WHERE id = ? AND board_id = ? AND archived_at IS NULL",
                (task["id"], board_id),
            )
            changed += 1

        for task in wanted:
            before = current.get(task["id"])
            if before is None or all(before.get(col) == task[col] for col in _RESTORED_COLUMNS):
                continue
            conn.execute(
                """
                UPDATE tasks
                SET kind = ?, parent_id = ?, name = ?, type_id = ?, owner_id = ?, status = ?, progress = ?,
                    is_milestone = ?, note = ?, start_date = ?, duration_days = ?, row_index = ?,
                    lane_index = ?, lanes = ?, reminder_enabled = ?, reminder_note = ?,
                    custom_fields_json = ?, updated_at = ?
                WHERE id = ? AND board_id = ? AND archived_at IS NULL
                """,
                (*_columns(task, board_fields), now_iso, task["id"], board_id),
            )
            changed += 1

        for task in sorted(to_insert, key=lambda t: t["parent_id"] is not None):  # parents first
            rule_id, occurrence = _recurring_link(conn, board_id, task)
            conn.execute(
                """
                INSERT INTO tasks (
                    kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
                    start_date, duration_days, row_index, lane_index, lanes, reminder_enabled,
                    reminder_note, custom_fields_json,
                    id, archived_at, archive_batch_id, recurring_rule_id, occurrence_date,
                    created_at, updated_at, board_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
                """,
                (*_columns(task, board_fields), task["id"], rule_id, occurrence, now_iso, now_iso, board_id),
            )
            changed += 1

        compacted = compact_board(fetch_all_tasks(conn, board_id))
        persist_task_layout(conn, compacted, now_iso)
        sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(conn, admin, request, action, detail={"changed_count": changed})
        conn.commit()
        return {
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_fields": fetch_board_fields(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
            "changed_count": changed,
        }
