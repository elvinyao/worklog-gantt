from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, Query, Request

from backend.core.auth import get_current_user, require_admin
from backend.core.boards import resolve_board_id
from backend.core.config import now_iso_in_tz, today_in_tz
from backend.core.db import (
    DB_LOCK,
    bump_board_rev,
    fetch_all_tasks,
    get_board_rev,
    get_connection,
    persist_task_layout,
    record_audit_log,
    require_board,
    row_to_recurring_rule,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_working_calendar
from backend.domain.recurring import (
    materialize_recurring_rules,
    parse_cron,
    preview_occurrences,
    validate_horizon_days,
)
from backend.domain.scheduler import HolidaySpec, compact_board, validate_duration
from backend.domain.schemas import (
    RecurringCreateRequest,
    RecurringPatchRequest,
    RecurringPreviewRequest,
)

router = APIRouter(prefix="/api/recurring", tags=["recurring"])


def _rule_with_preview(rule: dict[str, Any], holidays: HolidaySpec) -> dict[str, Any]:
    item = dict(rule)
    try:
        item["next_runs"] = preview_occurrences(
            rule["cron_expr"],
            today_in_tz(),
            int(rule["horizon_days"]),
            holidays,
            duration_days=int(rule["duration_days"]),
            max_count=5,
        )
    except AppError:
        item["next_runs"] = []
    return item


@router.get("")
def list_recurring_rules(
    _user: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    holidays = load_working_calendar()
    with get_connection() as conn:
        require_board(conn, board_id)
        rows = conn.execute(
            "SELECT * FROM recurring_rules WHERE board_id = ? ORDER BY created_at DESC, id DESC", (board_id,)
        ).fetchall()
        rules = [_rule_with_preview(row_to_recurring_rule(r), holidays) for r in rows]
    return {"rules": rules}


@router.post("/preview")
def preview_recurring(
    body: RecurringPreviewRequest,
    _user: dict[str, Any] = Depends(get_current_user),
) -> dict[str, Any]:
    duration_days = validate_duration(body.duration_days)
    horizon_days = validate_horizon_days(body.horizon_days)
    holidays = load_working_calendar()
    occurrences = preview_occurrences(
        body.cron_expr,
        today_in_tz(),
        horizon_days,
        holidays,
        duration_days=duration_days,
        max_count=20,
    )
    return {"occurrences": occurrences}


@router.post("/materialize")
def trigger_materialize(
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        require_board(conn, board_id)
        # Fills every active board; the response describes the board the caller is looking at.
        created = materialize_recurring_rules(conn)
        if created:
            record_audit_log(
                conn,
                admin,
                request,
                "materialize_recurring",
                detail={"created_count": len(created)},
            )
        conn.commit()
        return {
            "created_count": len(created),
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": get_board_rev(conn, board_id),
        }


@router.post("")
def create_recurring_rule(
    request: Request,
    body: RecurringCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    name = body.name.strip()
    if not name:
        raise AppError(400, "INVALID_INPUT", "Rule name is required")
    parsed_cron = parse_cron(body.cron_expr)
    duration_days = validate_duration(body.duration_days)
    horizon_days = validate_horizon_days(body.horizon_days)
    now_iso = now_iso_in_tz()
    holidays = load_working_calendar()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        require_board(conn, board_id, writable=True)
        if conn.execute("SELECT 1 FROM users WHERE id = ?", (body.owner_id,)).fetchone() is None:
            raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")
        if (
            body.type_id is not None
            and conn.execute("SELECT 1 FROM task_types WHERE id = ?", (body.type_id,)).fetchone() is None
        ):
            raise AppError(404, "NOT_FOUND", f"Task type {body.type_id} not found")
        if body.parent_id is not None:
            prow = conn.execute(
                "SELECT kind FROM tasks WHERE id = ? AND board_id = ? AND archived_at IS NULL",
                (body.parent_id, board_id),
            ).fetchone()
            if prow is None:
                raise AppError(404, "NOT_FOUND", f"Parent group {body.parent_id} not found")
            if prow["kind"] != "group":
                raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")

        rule_id = f"rec_{uuid.uuid4().hex[:8]}"
        conn.execute(
            """
                INSERT INTO recurring_rules (
                    board_id, id, name, parent_id, type_id, owner_id, duration_days, note,
                    cron_expr, horizon_days, enabled, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
            (
                board_id,
                rule_id,
                name,
                body.parent_id,
                body.type_id,
                body.owner_id,
                duration_days,
                body.note or "",
                parsed_cron.expr,
                horizon_days,
                1 if body.enabled else 0,
                now_iso,
                now_iso,
            ),
        )
        created_tasks = materialize_recurring_rules(conn, rule_id=rule_id) if body.enabled else []
        record_audit_log(
            conn,
            admin,
            request,
            "create_recurring_rule",
            target_id=rule_id,
            target_name=name,
            detail={"cron_expr": parsed_cron.expr, "created_count": len(created_tasks)},
        )
        conn.commit()
        row = conn.execute("SELECT * FROM recurring_rules WHERE id = ?", (rule_id,)).fetchone()
        return {
            "rule": _rule_with_preview(row_to_recurring_rule(row), holidays),
            "created_tasks": created_tasks,
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": get_board_rev(conn, board_id),
        }


@router.patch("/{rule_id}")
def patch_recurring_rule(
    rule_id: str,
    request: Request,
    body: RecurringPatchRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    fields = body.model_fields_set
    now_iso = now_iso_in_tz()
    holidays = load_working_calendar()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        require_board(conn, board_id, writable=True)
        row = conn.execute(
            "SELECT * FROM recurring_rules WHERE id = ? AND board_id = ?", (rule_id, board_id)
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Recurring rule {rule_id} not found")
        current = row_to_recurring_rule(row)

        name = current["name"]
        if "name" in fields and body.name is not None:
            name = body.name.strip()
            if not name:
                raise AppError(400, "INVALID_INPUT", "Rule name cannot be empty")

        parent_id = current["parent_id"]
        if "parent_id" in fields:
            if body.parent_id is not None:
                prow = conn.execute(
                    "SELECT kind FROM tasks WHERE id = ? AND board_id = ? AND archived_at IS NULL",
                    (body.parent_id, board_id),
                ).fetchone()
                if prow is None:
                    raise AppError(404, "NOT_FOUND", f"Parent group {body.parent_id} not found")
                if prow["kind"] != "group":
                    raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")
            parent_id = body.parent_id

        type_id = current["type_id"]
        if "type_id" in fields:
            if (
                body.type_id is not None
                and conn.execute("SELECT 1 FROM task_types WHERE id = ?", (body.type_id,)).fetchone() is None
            ):
                raise AppError(404, "NOT_FOUND", f"Task type {body.type_id} not found")
            type_id = body.type_id

        owner_id = current["owner_id"]
        if "owner_id" in fields and body.owner_id is not None:
            if conn.execute("SELECT 1 FROM users WHERE id = ?", (body.owner_id,)).fetchone() is None:
                raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")
            owner_id = body.owner_id

        duration_days = current["duration_days"]
        if "duration_days" in fields and body.duration_days is not None:
            duration_days = validate_duration(body.duration_days)

        note = current["note"]
        if "note" in fields and body.note is not None:
            note = body.note

        cron_expr = current["cron_expr"]
        if "cron_expr" in fields and body.cron_expr is not None:
            cron_expr = parse_cron(body.cron_expr).expr

        horizon_days = current["horizon_days"]
        if "horizon_days" in fields and body.horizon_days is not None:
            horizon_days = validate_horizon_days(body.horizon_days)

        enabled = current["enabled"]
        if "enabled" in fields and body.enabled is not None:
            enabled = bool(body.enabled)

        conn.execute(
            """
                UPDATE recurring_rules
                SET name = ?, parent_id = ?, type_id = ?, owner_id = ?, duration_days = ?,
                    note = ?, cron_expr = ?, horizon_days = ?, enabled = ?, updated_at = ?
                WHERE id = ?
                """,
            (
                name,
                parent_id,
                type_id,
                owner_id,
                duration_days,
                note,
                cron_expr,
                horizon_days,
                1 if enabled else 0,
                now_iso,
                rule_id,
            ),
        )
        if enabled:
            materialize_recurring_rules(conn, rule_id=rule_id)
        record_audit_log(
            conn,
            admin,
            request,
            "update_recurring_rule",
            target_id=rule_id,
            target_name=name,
        )
        conn.commit()
        updated = conn.execute("SELECT * FROM recurring_rules WHERE id = ?", (rule_id,)).fetchone()
        return {
            "rule": _rule_with_preview(row_to_recurring_rule(updated), holidays),
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": get_board_rev(conn, board_id),
        }


@router.delete("/{rule_id}")
def delete_recurring_rule(
    rule_id: str,
    request: Request,
    archive_future: bool = Query(default=False),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    now_iso = now_iso_in_tz()
    today_str = today_in_tz().isoformat()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        require_board(conn, board_id, writable=True)
        row = conn.execute(
            "SELECT id, name FROM recurring_rules WHERE id = ? AND board_id = ?", (rule_id, board_id)
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Recurring rule {rule_id} not found")

        if archive_future:
            batch_id = f"arch_{uuid.uuid4().hex[:8]}"
            cur = conn.execute(
                """
                    UPDATE tasks
                    SET archived_at = ?, archive_batch_id = ?, updated_at = ?
                    WHERE recurring_rule_id = ?
                      AND kind = 'task'
                      AND archived_at IS NULL
                      AND status = 'todo'
                      AND start_date >= ?
                    """,
                (now_iso, batch_id, now_iso, rule_id, today_str),
            )
            if cur.rowcount > 0:
                remaining = compact_board(fetch_all_tasks(conn, board_id))
                persist_task_layout(conn, remaining, now_iso)
                bump_board_rev(conn, board_id)

        conn.execute("DELETE FROM recurring_rules WHERE id = ?", (rule_id,))
        record_audit_log(
            conn,
            admin,
            request,
            "delete_recurring_rule",
            target_id=rule_id,
            target_name=row["name"],
            detail={"archive_future": archive_future},
        )
        conn.commit()
        return {
            "ok": True,
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": get_board_rev(conn, board_id),
        }
