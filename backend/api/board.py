from __future__ import annotations

import json
import uuid
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request

from backend.core.auth import get_current_user, require_admin
from backend.core.board_fields import BoardFields, fetch_board_fields
from backend.core.boards import resolve_board_id
from backend.core.config import get_tz_name, now_iso_in_tz, today_in_tz
from backend.core.db import (
    DB_LOCK,
    bump_board_rev,
    check_expected_rev,
    count_archived_tasks,
    detach_group_dependents,
    ensure_daily_snapshot,
    fetch_all_task_types,
    fetch_all_tasks,
    fetch_all_users,
    fetch_archived_tasks,
    fetch_boards,
    fetch_dependencies,
    get_board_rev,
    get_connection,
    group_has_dependents,
    persist_task_layout,
    prune_orphan_dependencies,
    reattach_group_dependents,
    record_audit_log,
    replace_dependencies,
    require_board,
    row_to_snapshot_full,
    row_to_snapshot_meta,
    row_to_task,
    sync_parent_progress,
)
from backend.core.errors import AppError
from backend.domain.bulk import bulk_shift, expand_selection, validate_bulk_ids, validate_shift_days
from backend.domain.hierarchy import apply_hierarchy_change, hierarchy_role
from backend.domain.holidays import load_holidays_data, load_working_calendar, redact_sync_config_for
from backend.domain.scheduler import (
    HolidaySpec,
    WorkingCalendar,
    allocate_child_slot,
    allocate_top_slot,
    apply_move,
    apply_patch_schedule,
    apply_reorder,
    compact_board,
    detect_board_conflicts,
    is_working_day,
    next_working_day,
    parse_date,
    place_child,
    ranges_overlap,
    repair_board_conflicts,
    task_span,
    validate_board,
    validate_duration,
    validate_tasks_scoped,
)
from backend.domain.schemas import (
    MEMBER_EDITABLE_TASK_FIELDS,
    VALID_KINDS,
    ExpectedRevRequest,
    SnapshotCreateRequest,
    TaskBulkArchiveRequest,
    TaskBulkUpdateRequest,
    TaskCreateRequest,
    TaskHierarchyRequest,
    TaskMoveRequest,
    TaskPatchRequest,
    TaskReorderRequest,
    member_custom_fields_allowed,
    validate_custom_fields,
    validate_progress,
    validate_status,
)

router = APIRouter(prefix="/api", tags=["board"])


def _resolve_expected_rev(request: Request, body_expected_rev: int | None = None) -> int | None:
    if body_expected_rev is not None:
        return int(body_expected_rev)
    hdr = request.headers.get("X-Board-Rev")
    if hdr is not None and hdr.strip() != "":
        try:
            return int(hdr.strip())
        except ValueError as exc:
            raise AppError(400, "INVALID_INPUT", f"Invalid X-Board-Rev header: {hdr!r}") from exc
    return None


def _pick_non_overlapping_row(
    active_tasks: list[dict[str, Any]],
    start_date_str: str,
    duration_days: int,
    preferred_row: int,
    holidays: HolidaySpec,
) -> int:
    cand_s, cand_e = task_span({"start_date": start_date_str, "duration_days": duration_days}, holidays)
    by_row: dict[int, list[tuple[Any, Any]]] = {}
    max_row = -1
    for t in active_tasks:
        if t.get("parent_id") is None:
            r = int(t["row_index"])
            max_row = max(max_row, r)
            by_row.setdefault(r, []).append(task_span(t, holidays))

    def fits(r: int) -> bool:
        return all(not ranges_overlap(cand_s, cand_e, s, e) for s, e in by_row.get(r, []))

    if preferred_row >= 0 and fits(preferred_row):
        return preferred_row
    for r in range(0, max_row + 2):
        if fits(r):
            return r
    return max_row + 1


def _pick_non_overlapping_lane(
    active_tasks: list[dict[str, Any]],
    parent_id: str,
    start_date_str: str,
    duration_days: int,
    preferred_lane: int,
    holidays: HolidaySpec,
) -> int:
    cand_s, cand_e = task_span({"start_date": start_date_str, "duration_days": duration_days}, holidays)
    by_lane: dict[int, list[tuple[Any, Any]]] = {}
    max_lane = -1
    for t in active_tasks:
        if t.get("parent_id") == parent_id:
            ln = int(t["lane_index"])
            max_lane = max(max_lane, ln)
            by_lane.setdefault(ln, []).append(task_span(t, holidays))

    def fits(ln: int) -> bool:
        return all(not ranges_overlap(cand_s, cand_e, s, e) for s, e in by_lane.get(ln, []))

    if preferred_lane >= 0 and fits(preferred_lane):
        return preferred_lane
    for ln in range(0, max_lane + 2):
        if fits(ln):
            return ln
    return max_lane + 1


@router.get("/board")
def get_board(
    include_archived: bool = Query(default=False),
    user: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    hol_data = redact_sync_config_for(user, load_holidays_data())
    with DB_LOCK, get_connection() as conn:
        board = require_board(conn, board_id)
        # An archived board is read-only history: it gets no further daily snapshots.
        if not board["archived"] and ensure_daily_snapshot(conn, board_id) is not None:
            conn.commit()
        boards = fetch_boards(conn, include_archived=user.get("role") == "admin")
        tasks = fetch_all_tasks(conn, board_id)
        dependencies = fetch_dependencies(conn, board_id)
        users = fetch_all_users(conn)
        task_types = fetch_all_task_types(conn)
        board_fields = fetch_board_fields(conn, board_id)
        board_rev = get_board_rev(conn, board_id)
        archived_count = count_archived_tasks(conn, board_id)
        archived_tasks = fetch_archived_tasks(conn, board_id) if include_archived else None
    cal = WorkingCalendar(
        holidays=frozenset(hol_data["holidays"]),
        workdays=frozenset(hol_data["special_workdays"]),
        work_week=frozenset(hol_data["work_week"]),
    )
    conflicts = detect_board_conflicts(tasks, cal)
    resp: dict[str, Any] = {
        "tasks": tasks,
        "dependencies": dependencies,
        "users": users,
        "task_types": task_types,
        "board_fields": board_fields,
        "holidays": hol_data["holidays"],
        "holiday_names": hol_data["holiday_names"],
        "special_workdays": hol_data["special_workdays"],
        "special_workday_names": hol_data["special_workday_names"],
        "work_week": hol_data["work_week"],
        "statutory": hol_data["statutory"],
        "company": hol_data["company"],
        "sync_config": hol_data["sync_config"],
        "timezone": get_tz_name(),
        "board_rev": board_rev,
        "board": board,
        "boards": boards,
        "conflicts": conflicts,
        "archived_count": archived_count,
    }
    if include_archived:
        resp["archived_tasks"] = archived_tasks or []
    return resp


@router.post("/board/repair")
def repair_board(
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev if body else None)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)
        tasks = fetch_all_tasks(conn, board_id)
        repaired, fixed_count = repair_board_conflicts(tasks, holidays)
        if fixed_count > 0:
            persist_task_layout(conn, repaired, now_iso)
            board_rev = bump_board_rev(conn, board_id)
            ensure_daily_snapshot(conn, board_id)
            record_audit_log(
                conn,
                _admin,
                request,
                "repair_board",
                detail={"fixed_count": fixed_count},
            )
            conn.commit()
        else:
            board_rev = get_board_rev(conn, board_id)
            conn.rollback()
        active = fetch_all_tasks(conn, board_id)
        return {
            "fixed_count": fixed_count,
            "tasks": active,
            "conflicts": detect_board_conflicts(active, holidays),
            "board_rev": board_rev,
        }


@router.get("/tasks/archived")
def list_archived_tasks(
    _user: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    with get_connection() as conn:
        require_board(conn, board_id)
        return {"tasks": fetch_archived_tasks(conn, board_id)}


@router.post("/tasks")
def create_task(
    request: Request,
    body: TaskCreateRequest,
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    if body.kind not in VALID_KINDS:
        raise AppError(400, "INVALID_INPUT", f"Invalid task kind: {body.kind!r}")
    name = body.name.strip()
    if not name:
        raise AppError(400, "INVALID_INPUT", "Task name is required")
    status = validate_status(body.status)
    progress = validate_progress(body.progress)
    if status == "done" and "progress" not in body.model_fields_set:
        progress = 100
    is_milestone = bool(body.is_milestone) and body.kind != "group"
    duration_days = validate_duration(body.duration_days)
    custom_fields = validate_custom_fields(body.custom_fields)
    reminder_enabled = bool(body.reminder_enabled)
    reminder_note = body.reminder_note or ""

    if body.kind == "group" and body.parent_id is not None:
        raise AppError(400, "PARENT_IMMUTABLE", "Group cannot have a parent_id")

    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    type_id = None if body.kind == "group" else body.type_id
    now_iso = now_iso_in_tz()
    holidays = load_working_calendar()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        if conn.execute("SELECT 1 FROM users WHERE id = ?", (body.owner_id,)).fetchone() is None:
            raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")
        if (
            type_id is not None
            and conn.execute("SELECT 1 FROM task_types WHERE id = ?", (type_id,)).fetchone() is None
        ):
            raise AppError(404, "NOT_FOUND", f"Task type {type_id} not found")

        tasks = fetch_all_tasks(conn, board_id)
        if body.parent_id is None:
            row_idx, start_d = allocate_top_slot(
                tasks,
                duration_days,
                holidays,
                start_date=body.start_date,
                row_index=body.row_index,
                anchor_date=today_in_tz(),
                placement="top",
            )
            lane_idx = 0
        else:
            lane_idx, start_d = allocate_child_slot(
                tasks,
                body.parent_id,
                duration_days,
                holidays,
                start_date=body.start_date,
                lane_index=body.lane_index,
                anchor_date=today_in_tz(),
                placement="top",
            )
            row_idx = 0

        task_id = str(uuid.uuid4())
        new_task = {
            "id": task_id,
            "kind": body.kind,
            "parent_id": body.parent_id,
            "name": name,
            "type_id": type_id,
            "owner_id": body.owner_id,
            "status": status,
            "progress": progress,
            "is_milestone": is_milestone,
            "note": body.note or "",
            "start_date": start_d.isoformat(),
            "duration_days": duration_days,
            "row_index": row_idx,
            "lane_index": lane_idx,
            "lanes": 1,
            "recurring_rule_id": None,
            "occurrence_date": None,
            "reminder_enabled": reminder_enabled,
            "reminder_note": reminder_note,
            "custom_fields": custom_fields,
        }
        tasks.append(new_task)
        validate_tasks_scoped(tasks, holidays, {task_id})
        compact_board(tasks)

        conn.execute(
            """
                INSERT INTO tasks (
                    board_id,
                    id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
                    start_date, duration_days, row_index, lane_index, lanes,
                    reminder_enabled, reminder_note, custom_fields_json,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
            (
                board_id,
                new_task["id"],
                new_task["kind"],
                new_task["parent_id"],
                new_task["name"],
                new_task["type_id"],
                new_task["owner_id"],
                new_task["status"],
                new_task["progress"],
                1 if is_milestone else 0,
                new_task["note"],
                new_task["start_date"],
                new_task["duration_days"],
                new_task["row_index"],
                new_task["lane_index"],
                new_task["lanes"],
                1 if reminder_enabled else 0,
                reminder_note,
                json.dumps(BoardFields(conn, board_id).store(custom_fields, edit=True), ensure_ascii=False),
                now_iso,
                now_iso,
            ),
        )
        persist_task_layout(conn, tasks, now_iso)
        sync_parent_progress(conn, [body.parent_id] if body.parent_id else None)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "create_task",
            target_id=task_id,
            target_name=name,
            detail={"kind": body.kind, "parent_id": body.parent_id},
        )
        conn.commit()

        all_tasks = fetch_all_tasks(conn, board_id)
        created = next(t for t in all_tasks if t["id"] == task_id)
        return {
            "task": created,
            "tasks": all_tasks,
            "board_fields": fetch_board_fields(conn, board_id),
            "board_rev": board_rev,
        }


@router.patch("/tasks/{task_id}")
def patch_task(
    task_id: str,
    request: Request,
    body: TaskPatchRequest,
    _admin: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    fields = body.model_fields_set
    is_member = _admin["role"] != "admin"
    if is_member:
        # Members may only touch the value fields of tasks they own (checked below).
        forbidden = sorted(fields - MEMBER_EDITABLE_TASK_FIELDS)
        if forbidden:
            raise AppError(403, "FORBIDDEN", f"Members cannot change: {', '.join(forbidden)}")
    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    now_iso = now_iso_in_tz()
    holidays = load_working_calendar()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        tasks = fetch_all_tasks(conn, board_id)
        target = next((t for t in tasks if t["id"] == task_id), None)
        if target is None:
            raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")
        if is_member and target["owner_id"] != _admin["id"]:
            raise AppError(403, "FORBIDDEN", "Members can only update tasks assigned to them")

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

        prev_progress = int(target.get("progress", 0))
        progress = prev_progress
        if "progress" in fields and body.progress is not None:
            progress = validate_progress(body.progress)

        # Marking a task as done automatically advances progress to 100%
        if (
            "status" in fields
            and status == "done"
            and target["status"] != "done"
            and ("progress" not in fields or progress == prev_progress)
        ):
            progress = 100

        is_milestone = bool(target.get("is_milestone", False))
        if "is_milestone" in fields and body.is_milestone is not None:
            is_milestone = bool(body.is_milestone) and target["kind"] != "group"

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
                if (
                    body.type_id is not None
                    and conn.execute("SELECT 1 FROM task_types WHERE id = ?", (body.type_id,)).fetchone()
                    is None
                ):
                    raise AppError(404, "NOT_FOUND", f"Task type {body.type_id} not found")
                type_id = body.type_id

        note = target["note"]
        if "note" in fields and body.note is not None:
            note = body.note

        reminder_enabled = target.get("reminder_enabled", True)
        if "reminder_enabled" in fields and body.reminder_enabled is not None:
            reminder_enabled = bool(body.reminder_enabled)

        reminder_note = target.get("reminder_note", "")
        if "reminder_note" in fields and body.reminder_note is not None:
            reminder_note = body.reminder_note

        custom_fields = target.get("custom_fields", [])
        if "custom_fields" in fields:
            custom_fields = validate_custom_fields(body.custom_fields)
            if is_member and not member_custom_fields_allowed(
                target.get("custom_fields", []), custom_fields, fetch_board_fields(conn, board_id)
            ):
                raise AppError(
                    403,
                    "FORBIDDEN",
                    "Members can change custom field values and add fields the board already has, "
                    "not remove, redefine or create fields",
                )
        # An administrator's edit of a field's name or options applies to the whole board.
        stored_fields = BoardFields(conn, board_id).store(
            custom_fields, edit="custom_fields" in fields and not is_member
        )

        if "duration_days" in fields and body.duration_days is not None:
            dur_val = validate_duration(body.duration_days)
        else:
            dur_val = None

        if "start_date" in fields and body.start_date is not None:
            parse_date(body.start_date)

        start_changed = (
            "start_date" in fields and body.start_date is not None and body.start_date != target["start_date"]
        )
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
            SET name = ?, type_id = ?, owner_id = ?, status = ?, progress = ?, is_milestone = ?, note = ?,
                reminder_enabled = ?, reminder_note = ?, custom_fields_json = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (
                name,
                type_id,
                owner_id,
                status,
                progress,
                1 if is_milestone else 0,
                note,
                1 if reminder_enabled else 0,
                reminder_note,
                json.dumps(stored_fields, ensure_ascii=False),
                now_iso,
                task_id,
            ),
        )
        if updated_tasks is not None:
            persist_task_layout(conn, updated_tasks, now_iso)
        if target.get("parent_id"):
            sync_parent_progress(conn, [target["parent_id"]])
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "update_task",
            target_id=task_id,
            target_name=name,
            detail={"fields": sorted(k for k in fields if k != "expected_rev")},
        )
        conn.commit()

        all_tasks = fetch_all_tasks(conn, board_id)
        updated = next(t for t in all_tasks if t["id"] == task_id)
        return {
            "task": updated,
            "tasks": all_tasks,
            "board_fields": fetch_board_fields(conn, board_id),
            "board_rev": board_rev,
        }


@router.put("/board/tasks/move")
def move_task(
    request: Request,
    body: TaskMoveRequest,
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    duration_days = validate_duration(body.duration_days)
    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        tasks = fetch_all_tasks(conn, board_id)
        updated_tasks = apply_move(
            tasks,
            body.task_id,
            body.mode,
            body.start_date,
            duration_days,
            holidays,
            row_index=body.row_index,
            lane_index=body.lane_index,
            insert=bool(body.insert),
        )
        persist_task_layout(conn, updated_tasks, now_iso)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        moved_name = next((t["name"] for t in tasks if t["id"] == body.task_id), "")
        record_audit_log(
            conn,
            _admin,
            request,
            "move_task",
            target_id=body.task_id,
            target_name=moved_name,
            detail={
                "mode": body.mode,
                "start_date": body.start_date,
                "duration_days": duration_days,
                "insert": bool(body.insert),
            },
        )
        conn.commit()
        return {
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.put("/tasks/{task_id}/hierarchy")
def change_task_hierarchy(
    task_id: str,
    request: Request,
    body: TaskHierarchyRequest,
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """Turn a task into an ad hoc task, a group, or a task of a (different) group."""
    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        tasks = fetch_all_tasks(conn, board_id)
        before = next((t for t in tasks if t["id"] == task_id), None)
        if before is None:
            raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")
        if before["kind"] == "group" and body.kind != "group" and group_has_dependents(conn, task_id):
            raise AppError(
                409,
                "GROUP_NOT_EMPTY",
                "Move or remove the tasks of this group (archived tasks and recurring rules "
                "included) before changing it",
            )

        updated_tasks = apply_hierarchy_change(
            tasks,
            task_id,
            body.kind,
            body.parent_id,
            holidays,
            all_tasks=[*tasks, *fetch_archived_tasks(conn, board_id)],
            all_deps=fetch_dependencies(conn, board_id, include_archived=True),
            default_type_id=next((tt["id"] for tt in fetch_all_task_types(conn)), None),
        )
        after = next(t for t in updated_tasks if t["id"] == task_id)
        conn.execute(
            """
            UPDATE tasks
            SET kind = ?, parent_id = ?, type_id = ?, is_milestone = ?, updated_at = ?
            WHERE id = ? AND board_id = ? AND archived_at IS NULL
            """,
            (
                after["kind"],
                after["parent_id"],
                after["type_id"],
                1 if after["is_milestone"] else 0,
                now_iso,
                task_id,
                board_id,
            ),
        )
        persist_task_layout(conn, updated_tasks, now_iso)
        sync_parent_progress(
            conn,
            # A new group has no tasks yet, so it starts over like any emptied group.
            [
                pid
                for pid in (
                    before["parent_id"],
                    after["parent_id"],
                    task_id if before["kind"] != "group" and after["kind"] == "group" else None,
                )
                if pid
            ],
            reset_empty=True,
        )
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "change_task_hierarchy",
            target_id=task_id,
            target_name=before["name"],
            detail={
                "from": hierarchy_role(before),
                "to": hierarchy_role(after),
                "from_parent_id": before["parent_id"],
                "parent_id": after["parent_id"],
            },
        )
        conn.commit()

        all_tasks = fetch_all_tasks(conn, board_id)
        return {
            "task": next(t for t in all_tasks if t["id"] == task_id),
            "tasks": all_tasks,
            "dependencies": fetch_dependencies(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.put("/board/tasks/reorder")
def reorder_task(
    request: Request,
    body: TaskReorderRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        tasks = fetch_all_tasks(conn, board_id)
        updated_tasks, old_idx, new_idx = apply_reorder(tasks, body.task_id, body.target_index)
        persist_task_layout(conn, updated_tasks, now_iso)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        moved_name = next((t["name"] for t in tasks if t["id"] == body.task_id), "")
        record_audit_log(
            conn,
            admin,
            request,
            "reorder_task",
            target_id=body.task_id,
            target_name=moved_name,
            detail={"from_index": old_idx, "to_index": new_idx},
        )
        conn.commit()
        return {
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.post("/tasks/bulk/update")
def bulk_update_tasks(
    request: Request,
    body: TaskBulkUpdateRequest,
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """Set the owner and / or status of several tasks, and / or move them by working days."""
    ids = validate_bulk_ids(body.task_ids)
    status = validate_status(body.status) if body.status is not None else None
    shift_days = validate_shift_days(body.shift_days) if body.shift_days is not None else None
    if body.owner_id is None and status is None and shift_days is None:
        raise AppError(400, "INVALID_INPUT", "Nothing to change: give owner_id, status or shift_days")
    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)
        tasks = fetch_all_tasks(conn, board_id)
        by_id = {t["id"]: t for t in tasks}
        missing = [tid for tid in ids if tid not in by_id]
        if missing:
            raise AppError(404, "NOT_FOUND", f"Active task {missing[0]} not found")
        if (
            body.owner_id is not None
            and conn.execute("SELECT 1 FROM users WHERE id = ?", (body.owner_id,)).fetchone() is None
        ):
            raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")

        changed = 0
        for tid in ids:
            task = by_id[tid]
            owner_id = body.owner_id if body.owner_id is not None else task["owner_id"]
            new_status, progress = task["status"], int(task.get("progress", 0))
            # A group's state follows its tasks, so a status is set on tasks only.
            if status is not None and task["kind"] != "group":
                if status == "done" and task["status"] != "done":
                    progress = 100
                new_status = status
            if (owner_id, new_status, progress) != (
                task["owner_id"],
                task["status"],
                task.get("progress", 0),
            ):
                conn.execute(
                    "UPDATE tasks SET owner_id = ?, status = ?, progress = ?, updated_at = ? WHERE id = ?",
                    (owner_id, new_status, progress, now_iso, tid),
                )
                changed += 1

        if shift_days is not None:
            found = detect_board_conflicts(tasks, holidays)
            if found.get("out_of_bounds") or found.get("overlaps"):
                # A shift is refused when it leaves a collision, so on a board that already
                # has one it could never succeed; say what to do instead.
                raise AppError(409, "BULK_SHIFT_BLOCKED", "Repair the board conflicts first, then shift")
            shifted = bulk_shift(fetch_all_tasks(conn, board_id), ids, shift_days, holidays)
            validate_board(shifted, holidays)
            persist_task_layout(conn, shifted, now_iso)
            changed = len(ids)
        if changed == 0:
            # Nothing differs (same owner, or a status given for groups only): no new revision,
            # no audit line.
            conn.rollback()
            return {
                "changed_count": 0,
                "tasks": tasks,
                "dependencies": fetch_dependencies(conn, board_id),
                "board_rev": get_board_rev(conn, board_id),
                "archived_count": count_archived_tasks(conn, board_id),
            }
        sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        fields = [
            name
            for name, given in (
                ("owner_id", body.owner_id is not None),
                ("status", status is not None),
                ("shift_days", shift_days is not None),
            )
            if given
        ]
        record_audit_log(
            conn,
            _admin,
            request,
            "bulk_update_tasks",
            detail={"count": len(ids), "fields": fields, "shift_days": shift_days},
        )
        conn.commit()
        return {
            "changed_count": changed,
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.post("/tasks/bulk/archive")
def bulk_archive_tasks(
    request: Request,
    body: TaskBulkArchiveRequest,
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """Archive several tasks as one batch; a group takes its tasks with it."""
    ids = validate_bulk_ids(body.task_ids)
    expected_rev = _resolve_expected_rev(request, body.expected_rev)
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)
        tasks = fetch_all_tasks(conn, board_id)
        by_id = {t["id"]: t for t in tasks}
        missing = [tid for tid in ids if tid not in by_id]
        if missing:
            raise AppError(404, "NOT_FOUND", f"Active task {missing[0]} not found")

        archived_ids = expand_selection(tasks, ids)
        gone = set(archived_ids)
        batch_id = f"arch_{uuid.uuid4().hex[:8]}"
        conn.executemany(
            "UPDATE tasks SET archived_at = ?, archive_batch_id = ?, updated_at = ? WHERE id = ?",
            [(now_iso, batch_id, now_iso, tid) for tid in archived_ids],
        )
        remaining = compact_board(fetch_all_tasks(conn, board_id))
        persist_task_layout(conn, remaining, now_iso)
        emptied = {
            str(by_id[tid]["parent_id"])
            for tid in archived_ids
            if by_id[tid].get("parent_id") and by_id[tid]["parent_id"] not in gone
        }
        if emptied:
            sync_parent_progress(conn, sorted(emptied), reset_empty=True)
        sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "bulk_archive_tasks",
            detail={"count": len(archived_ids), "archive_batch_id": batch_id},
        )
        conn.commit()
        return {
            "archived_ids": archived_ids,
            "archive_batch_id": batch_id,
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.post("/tasks/{task_id}/archive")
def archive_task(
    task_id: str,
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev if body else None)
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        row = conn.execute(
            """
            SELECT id, kind, parent_id, name FROM tasks
            WHERE id = ? AND board_id = ? AND archived_at IS NULL
            """,
            (task_id, board_id),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Active task {task_id} not found")

        batch_id = f"arch_{uuid.uuid4().hex[:8]}"
        archived_ids = [task_id]
        if row["kind"] == "group":
            child_rows = conn.execute(
                "SELECT id FROM tasks WHERE parent_id = ? AND archived_at IS NULL",
                (task_id,),
            ).fetchall()
            archived_ids.extend(r["id"] for r in child_rows)

        conn.executemany(
            "UPDATE tasks SET archived_at = ?, archive_batch_id = ?, updated_at = ? WHERE id = ?",
            [(now_iso, batch_id, now_iso, tid) for tid in archived_ids],
        )
        remaining = compact_board(fetch_all_tasks(conn, board_id))
        persist_task_layout(conn, remaining, now_iso)
        if row["parent_id"] is not None:
            sync_parent_progress(conn, [str(row["parent_id"])], reset_empty=True)
        else:
            sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "archive_task",
            target_id=task_id,
            target_name=row["name"],
            detail={"count": len(archived_ids)},
        )
        conn.commit()
        return {
            "archived_ids": archived_ids,
            "archive_batch_id": batch_id,
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.post("/tasks/{task_id}/unarchive")
def unarchive_task(
    task_id: str,
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev if body else None)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        row = conn.execute(
            """
                SELECT id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
                       start_date, duration_days, row_index, lane_index, lanes,
                       recurring_rule_id, occurrence_date,
                       reminder_enabled, reminder_note, custom_fields_json,
                       archived_at, archive_batch_id
                FROM tasks
                WHERE id = ? AND board_id = ? AND archived_at IS NOT NULL
                """,
            (task_id, board_id),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Archived task {task_id} not found")

        target = row_to_task(row)
        batch_id = row["archive_batch_id"]
        active = fetch_all_tasks(conn, board_id)
        restored_ids: list[str] = []

        if target["kind"] == "group":
            t_start_d = parse_date(target["start_date"])
            if not is_working_day(t_start_d, holidays):
                target["start_date"] = next_working_day(t_start_d, holidays).isoformat()
            target["row_index"] = _pick_non_overlapping_row(
                active,
                target["start_date"],
                int(target["duration_days"]),
                int(target["row_index"]),
                holidays,
            )
            active.append(target)
            restored_ids.append(task_id)

            if batch_id:
                kids = conn.execute(
                    """
                        SELECT id, kind, parent_id, name, type_id, owner_id, status, progress,
                               is_milestone, note, start_date, duration_days, row_index, lane_index, lanes,
                               recurring_rule_id, occurrence_date,
                               reminder_enabled, reminder_note, custom_fields_json
                        FROM tasks
                        WHERE parent_id = ? AND archived_at IS NOT NULL AND archive_batch_id = ?
                        ORDER BY lane_index ASC, start_date ASC, id ASC
                        """,
                    (task_id, batch_id),
                ).fetchall()
                p_start, p_end = task_span(target, holidays)
                for kr in kids:
                    kid = row_to_task(kr)
                    ks_d = parse_date(kid["start_date"])
                    if not is_working_day(ks_d, holidays):
                        kid["start_date"] = next_working_day(ks_d, holidays).isoformat()
                    k_start, k_end = task_span(kid, holidays)
                    if k_start >= p_start and k_end <= p_end:
                        kid["lane_index"] = _pick_non_overlapping_lane(
                            active,
                            task_id,
                            kid["start_date"],
                            int(kid["duration_days"]),
                            int(kid["lane_index"]),
                            holidays,
                        )
                    else:
                        try:
                            lane_idx, start_d = place_child(
                                active,
                                task_id,
                                int(kid["duration_days"]),
                                holidays,
                            )
                            kid["lane_index"] = lane_idx
                            kid["start_date"] = start_d.isoformat()
                        except AppError:
                            kid["lane_index"] = _pick_non_overlapping_lane(
                                active,
                                task_id,
                                kid["start_date"],
                                int(kid["duration_days"]),
                                int(kid["lane_index"]),
                                holidays,
                            )
                    active.append(kid)
                    restored_ids.append(kid["id"])

        elif target["parent_id"] is None:
            t_start_d = parse_date(target["start_date"])
            if not is_working_day(t_start_d, holidays):
                target["start_date"] = next_working_day(t_start_d, holidays).isoformat()
            target["row_index"] = _pick_non_overlapping_row(
                active,
                target["start_date"],
                int(target["duration_days"]),
                int(target["row_index"]),
                holidays,
            )
            active.append(target)
            restored_ids.append(task_id)

        else:
            pid = target["parent_id"]
            parent = next((t for t in active if t["id"] == pid), None)
            if parent is None:
                archived_parent = conn.execute(
                    "SELECT 1 FROM tasks WHERE id = ? AND archived_at IS NOT NULL",
                    (pid,),
                ).fetchone()
                if archived_parent is not None:
                    raise AppError(
                        409,
                        "OUTSIDE_PARENT",
                        "Parent group is archived; unarchive the parent group first",
                    )
                raise AppError(404, "NOT_FOUND", f"Parent group {pid} not found")

            c_start_d = parse_date(target["start_date"])
            if not is_working_day(c_start_d, holidays):
                target["start_date"] = next_working_day(c_start_d, holidays).isoformat()
            p_start, p_end = task_span(parent, holidays)
            c_start, c_end = task_span(target, holidays)
            if c_start >= p_start and c_end <= p_end:
                target["lane_index"] = _pick_non_overlapping_lane(
                    active,
                    pid,
                    target["start_date"],
                    int(target["duration_days"]),
                    int(target["lane_index"]),
                    holidays,
                )
            else:
                lane_idx, start_d = place_child(
                    active,
                    pid,
                    int(target["duration_days"]),
                    holidays,
                )
                target["lane_index"] = lane_idx
                target["start_date"] = start_d.isoformat()

            active.append(target)
            restored_ids.append(task_id)

        conn.executemany(
            "UPDATE tasks SET archived_at = NULL, archive_batch_id = NULL, updated_at = ? WHERE id = ?",
            [(now_iso, tid) for tid in restored_ids],
        )
        compact_board(active)
        persist_task_layout(conn, active, now_iso)
        sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "unarchive_task",
            target_id=task_id,
            target_name=target["name"],
            detail={"count": len(restored_ids)},
        )
        conn.commit()
        return {
            "restored_ids": restored_ids,
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.delete("/tasks/{task_id}")
def delete_task(
    task_id: str,
    request: Request,
    _admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request)
    now_iso = now_iso_in_tz()
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        row = conn.execute(
            "SELECT id, kind, parent_id, name FROM tasks WHERE id = ? AND board_id = ?", (task_id, board_id)
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")
        if row["kind"] == "group":
            # Prevent child recurring rules from turning into top-level temp-task generators
            conn.execute("DELETE FROM recurring_rules WHERE parent_id = ?", (task_id,))
        conn.execute("DELETE FROM tasks WHERE parent_id = ?", (task_id,))
        conn.execute("DELETE FROM tasks WHERE id = ?", (task_id,))
        # A deleted task's links go with it, so an id that returns later starts without any.
        prune_orphan_dependencies(conn, board_id)
        remaining = compact_board(fetch_all_tasks(conn, board_id))
        persist_task_layout(conn, remaining, now_iso)
        if row["parent_id"] is not None:
            sync_parent_progress(conn, [str(row["parent_id"])], reset_empty=True)
        else:
            sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            _admin,
            request,
            "delete_task",
            target_id=task_id,
            target_name=row["name"],
        )
        conn.commit()
        return {
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_rev": board_rev,
            "archived_count": count_archived_tasks(conn, board_id),
        }


@router.delete("/fields/{field_id}")
def delete_board_field(
    field_id: str,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """Remove a custom field from the board, and with it the value every task holds for it."""
    expected_rev = _resolve_expected_rev(request)
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)
        fields = BoardFields(conn, board_id)
        field = fields.fields.get(field_id)
        if field is None:
            raise AppError(404, "NOT_FOUND", f"Custom field {field_id} not found")
        task_count = fields.usage(field_id)
        fields.delete(field_id)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "delete_board_field",
            target_id=field_id,
            target_name=field["label"],
            detail={"type": field["type"], "task_count": task_count},
        )
        conn.commit()
        return {
            "tasks": fetch_all_tasks(conn, board_id),
            "board_fields": fields.public(),
            "board_rev": board_rev,
        }


@router.get("/snapshots")
def list_snapshots(
    _user: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    with get_connection() as conn:
        require_board(conn, board_id)
        rows = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo, kind
            FROM snapshots
            WHERE board_id = ?
            ORDER BY id DESC
            """,
            (board_id,),
        ).fetchall()
        return {"snapshots": [row_to_snapshot_meta(r) for r in rows]}


@router.post("/snapshots")
def create_snapshot(
    request: Request,
    body: SnapshotCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    hol_data = load_holidays_data()
    now_iso = now_iso_in_tz()
    snap_date = today_in_tz().isoformat()

    with DB_LOCK, get_connection() as conn:
        require_board(conn, board_id, writable=True)
        payload = {
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "users": fetch_all_users(conn),
            "task_types": fetch_all_task_types(conn),
            "holidays": hol_data["holidays"],
            "holiday_names": hol_data["holiday_names"],
            "special_workdays": hol_data["special_workdays"],
            "work_week": hol_data["work_week"],
            "special_workday_names": hol_data["special_workday_names"],
        }
        cur = conn.execute(
            """
            INSERT INTO snapshots (
                board_id, created_at, snapshot_date, created_by, created_by_name, memo, kind, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)
            """,
            (
                board_id,
                now_iso,
                snap_date,
                admin["id"],
                admin["display_name"],
                body.memo or "",
                json.dumps(payload, ensure_ascii=False),
            ),
        )
        assert cur.lastrowid is not None
        snap_id = int(cur.lastrowid)
        record_audit_log(
            conn,
            admin,
            request,
            "create_snapshot",
            target_id=str(snap_id),
            target_name=body.memo or "",
        )
        conn.commit()
        row = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo, kind
            FROM snapshots
            WHERE id = ?
            """,
            (snap_id,),
        ).fetchone()
        return {"snapshot": row_to_snapshot_meta(row)}


# Registered BEFORE /snapshots/{snapshot_id} so "by-date" is never parsed as an int ID
@router.get("/snapshots/by-date")
def get_snapshot_by_date(
    date: str = Query(...),
    _user: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    target = parse_date(date).isoformat()
    with get_connection() as conn:
        require_board(conn, board_id)
        row = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo, kind, payload_json
            FROM snapshots
            WHERE snapshot_date <= ? AND board_id = ?
            ORDER BY snapshot_date DESC, id DESC
            LIMIT 1
            """,
            (target, board_id),
        ).fetchone()
        if row is None:
            raise AppError(404, "SNAPSHOT_NOT_FOUND_FOR_DATE", f"No snapshot found on or before {target}")
        return {"snapshot": row_to_snapshot_full(row)}


@router.get("/snapshots/{snapshot_id}")
def get_snapshot(
    snapshot_id: int,
    _user: dict[str, Any] = Depends(get_current_user),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    with get_connection() as conn:
        row = conn.execute(
            """
            SELECT id, created_at, snapshot_date, created_by_name, memo, kind, payload_json
            FROM snapshots
            WHERE id = ? AND board_id = ?
            """,
            (snapshot_id, board_id),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Snapshot {snapshot_id} not found")
        return {"snapshot": row_to_snapshot_full(row)}


def _normalize_task_for_compare(t: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": t["id"],
        "kind": t["kind"],
        "parent_id": t.get("parent_id"),
        "name": t["name"],
        "type_id": t.get("type_id"),
        "owner_id": int(t["owner_id"]),
        "status": t.get("status", "todo"),
        "progress": (
            int(t["progress"]) if t.get("progress") is not None else (100 if t.get("status") == "done" else 0)
        ),
        "is_milestone": bool(t.get("is_milestone", False)),
        "note": t.get("note", ""),
        "start_date": t["start_date"],
        "duration_days": int(t["duration_days"]),
        "row_index": int(t.get("row_index", 0)),
        "lane_index": int(t.get("lane_index", 0)),
        "lanes": int(t.get("lanes", 1)),
        "reminder_enabled": bool(t.get("reminder_enabled", True)),
        "reminder_note": str(t.get("reminder_note") or ""),
        "custom_fields": t.get("custom_fields") if isinstance(t.get("custom_fields"), list) else [],
    }


def _remap_task_fks(
    task: dict[str, Any],
    valid_user_ids: set[int],
    fallback_owner_id: int,
    valid_type_ids: set[int],
    fallback_type_id: int | None,
) -> dict[str, Any]:
    t = dict(task)
    oid = int(t["owner_id"]) if t.get("owner_id") is not None else fallback_owner_id
    t["owner_id"] = oid if oid in valid_user_ids else fallback_owner_id
    if t["kind"] == "group":
        t["type_id"] = None
    else:
        tid = int(t["type_id"]) if t.get("type_id") is not None else None
        t["type_id"] = tid if (tid is None or tid in valid_type_ids) else fallback_type_id
    t["status"] = t.get("status") if t.get("status") in ("todo", "in_progress", "done") else "todo"
    raw_prog = t.get("progress")
    if raw_prog is None:
        t["progress"] = 100 if t["status"] == "done" else 0
    else:
        t["progress"] = max(0, min(100, int(raw_prog)))
    t["is_milestone"] = bool(t.get("is_milestone", False)) and t["kind"] != "group"
    t["note"] = str(t.get("note") or "")
    t["row_index"] = int(t.get("row_index", 0))
    t["lane_index"] = int(t.get("lane_index", 0))
    t["lanes"] = int(t.get("lanes", 1))
    t["reminder_enabled"] = bool(t.get("reminder_enabled", True))
    t["reminder_note"] = str(t.get("reminder_note") or "")
    cfs = t.get("custom_fields")
    t["custom_fields"] = cfs if isinstance(cfs, list) else []
    return t


@router.post("/snapshots/{snapshot_id}/restore")
def restore_snapshot(
    snapshot_id: int,
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev if body else None)
    hol_data = load_holidays_data()
    now_iso = now_iso_in_tz()
    snap_date = today_in_tz().isoformat()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        snap_row = conn.execute(
            "SELECT id, payload_json FROM snapshots WHERE id = ? AND board_id = ?",
            (snapshot_id, board_id),
        ).fetchone()
        if snap_row is None:
            raise AppError(404, "NOT_FOUND", f"Snapshot {snapshot_id} not found")

        snap_payload = json.loads(snap_row["payload_json"])
        snap_tasks_raw = snap_payload.get("tasks", [])

        # 1. Save automatic pre_restore snapshot inside the same atomic transaction
        current_active = fetch_all_tasks(conn, board_id)
        pre_payload = {
            "tasks": current_active,
            "dependencies": fetch_dependencies(conn, board_id),
            "users": fetch_all_users(conn),
            "task_types": fetch_all_task_types(conn),
            "holidays": hol_data["holidays"],
            "holiday_names": hol_data["holiday_names"],
            "special_workdays": hol_data["special_workdays"],
            "work_week": hol_data["work_week"],
            "special_workday_names": hol_data["special_workday_names"],
        }
        pre_cur = conn.execute(
            """
            INSERT INTO snapshots (
                board_id, created_at, snapshot_date, created_by, created_by_name, memo, kind, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, 'pre_restore', ?)
            """,
            (
                board_id,
                now_iso,
                snap_date,
                admin["id"],
                admin["display_name"],
                f"Before restoring v{snapshot_id}",
                json.dumps(pre_payload, ensure_ascii=False),
            ),
        )
        assert pre_cur.lastrowid is not None
        pre_restore_id = int(pre_cur.lastrowid)

        # 2. Compute changed_count
        cur_map = {t["id"]: _normalize_task_for_compare(t) for t in current_active}
        snap_map = {t["id"]: _normalize_task_for_compare(t) for t in snap_tasks_raw}
        changed_count = 0
        for tid in set(cur_map) | set(snap_map):
            if cur_map.get(tid) != snap_map.get(tid):
                changed_count += 1

        # 3. Remap missing FKs safely and replace active tasks (keeping users/sessions/types/snapshots)
        valid_user_ids = {u["id"] for u in fetch_all_users(conn)}
        valid_type_ids = {tt["id"] for tt in fetch_all_task_types(conn)}
        fallback_type_id = min(valid_type_ids) if valid_type_ids else None

        remapped = [
            _remap_task_fks(t, valid_user_ids, admin["id"], valid_type_ids, fallback_type_id)
            for t in snap_tasks_raw
        ]
        # Order parents before children and drop orphaned children whose parent wasn't in snapshot
        group_ids = {t["id"] for t in remapped if t["kind"] == "group"}
        ordered = [t for t in remapped if t.get("parent_id") is None] + [
            t for t in remapped if t.get("parent_id") in group_ids
        ]

        # Validate snapshot payload BEFORE deleting live board tasks
        for t in ordered:
            if t.get("kind") not in VALID_KINDS:
                raise AppError(400, "INVALID_INPUT", f"Invalid task kind in snapshot: {t.get('kind')!r}")
            parse_date(str(t.get("start_date") or ""))
            validate_duration(t.get("duration_days"))
            validate_status(str(t.get("status") or "todo"))

        # Archived tasks and recurring rules of the groups survive the replacement below.
        kept = detach_group_dependents(conn, board_id)
        conn.execute("DELETE FROM tasks WHERE archived_at IS NULL AND board_id = ?", (board_id,))
        # Remove archived copies colliding on PK or unique recurring occurrence
        for t in ordered:
            conn.execute("DELETE FROM tasks WHERE id = ? AND board_id = ?", (t["id"], board_id))
            if t.get("recurring_rule_id") and t.get("occurrence_date"):
                conn.execute(
                    """
                    UPDATE tasks
                    SET recurring_rule_id = NULL, occurrence_date = NULL
                    WHERE recurring_rule_id = ? AND occurrence_date = ?
                    """,
                    (t["recurring_rule_id"], t["occurrence_date"]),
                )

        board_fields = BoardFields(conn, board_id)
        for t in ordered:
            conn.execute(
                """
                INSERT INTO tasks (
                    id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
                    start_date, duration_days, row_index, lane_index, lanes,
                    archived_at, archive_batch_id, recurring_rule_id, occurrence_date,
                    reminder_enabled, reminder_note, custom_fields_json,
                    created_at, updated_at, board_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    t["id"],
                    t["kind"],
                    t.get("parent_id"),
                    t["name"],
                    t.get("type_id"),
                    t["owner_id"],
                    t["status"],
                    int(t.get("progress", 0)),
                    1 if t.get("is_milestone") else 0,
                    t["note"],
                    t["start_date"],
                    int(t["duration_days"]),
                    int(t["row_index"]),
                    int(t["lane_index"]),
                    int(t["lanes"]),
                    t.get("recurring_rule_id"),
                    t.get("occurrence_date"),
                    1 if t.get("reminder_enabled", True) else 0,
                    str(t.get("reminder_note") or ""),
                    json.dumps(board_fields.store_loose(t.get("custom_fields")), ensure_ascii=False),
                    now_iso,
                    now_iso,
                    board_id,
                ),
            )

        reattach_group_dependents(conn, board_id, kept)
        compacted = compact_board(fetch_all_tasks(conn, board_id))
        persist_task_layout(conn, compacted, now_iso)
        sync_parent_progress(conn)
        # The links the snapshot was taken with come back too. Snapshots from before links
        # existed record none: the board keeps its current ones, minus those of tasks now gone.
        if isinstance(snap_payload, dict) and "dependencies" in snap_payload:
            replace_dependencies(conn, board_id, snap_payload["dependencies"], now_iso)
        else:
            prune_orphan_dependencies(conn, board_id)
        board_rev = bump_board_rev(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "restore_snapshot",
            target_id=str(snapshot_id),
            target_name=f"v{snapshot_id}",
            detail={"changed_count": changed_count},
        )
        conn.commit()
        return {
            "ok": True,
            "pre_restore_snapshot_id": pre_restore_id,
            "changed_count": changed_count,
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_fields": fetch_board_fields(conn, board_id),
            "board_rev": board_rev,
        }


@router.post("/snapshots/{snapshot_id}/restore-task/{task_id}")
def restore_single_task_from_snapshot(
    snapshot_id: int,
    task_id: str,
    request: Request,
    body: ExpectedRevRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev if body else None)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        snap_row = conn.execute(
            "SELECT id, payload_json FROM snapshots WHERE id = ? AND board_id = ?",
            (snapshot_id, board_id),
        ).fetchone()
        if snap_row is None:
            raise AppError(404, "NOT_FOUND", f"Snapshot {snapshot_id} not found")

        snap_tasks_raw = json.loads(snap_row["payload_json"]).get("tasks", [])
        snap_target_raw = next((t for t in snap_tasks_raw if t["id"] == task_id), None)
        if snap_target_raw is None:
            raise AppError(404, "NOT_FOUND", f"Task {task_id} not found in snapshot {snapshot_id}")

        valid_user_ids = {u["id"] for u in fetch_all_users(conn)}
        valid_type_ids = {tt["id"] for tt in fetch_all_task_types(conn)}
        fallback_type_id = min(valid_type_ids) if valid_type_ids else None

        target = _remap_task_fks(
            snap_target_raw, valid_user_ids, admin["id"], valid_type_ids, fallback_type_id
        )
        active = fetch_all_tasks(conn, board_id)

        # Replacing the row deletes whatever hangs on it: a task that became a group since the
        # snapshot keeps its tasks, so it cannot go back to being a plain task this way.
        # The same holds for every task of a restored group: each of those rows is replaced too.
        replaced = [target]
        if target["kind"] == "group":
            replaced += [c for c in snap_tasks_raw if c.get("parent_id") == task_id]
        for item in replaced:
            if item.get("kind") == "group":
                continue
            live = conn.execute(
                "SELECT kind FROM tasks WHERE id = ? AND board_id = ?", (item["id"], board_id)
            ).fetchone()
            if live is not None and live["kind"] == "group" and group_has_dependents(conn, item["id"]):
                raise AppError(
                    409,
                    "GROUP_NOT_EMPTY",
                    "A task to restore is a group with tasks now; move or remove them before restoring it",
                )

        to_upsert: list[dict[str, Any]] = []
        if target["kind"] == "group":
            snap_children = [
                _remap_task_fks(c, valid_user_ids, admin["id"], valid_type_ids, fallback_type_id)
                for c in snap_tasks_raw
                if c.get("parent_id") == task_id
            ]
            other_active = [t for t in active if t["id"] != task_id and t.get("parent_id") != task_id]
            target["row_index"] = _pick_non_overlapping_row(
                other_active,
                target["start_date"],
                int(target["duration_days"]),
                int(target["row_index"]),
                holidays,
            )
            # Replace group and its active children cleanly
            conn.execute("DELETE FROM tasks WHERE parent_id = ? AND archived_at IS NULL", (task_id,))
            to_upsert.append(target)
            to_upsert.extend(snap_children)
        elif target.get("parent_id") is None:
            other_active = [t for t in active if t["id"] != task_id]
            target["row_index"] = _pick_non_overlapping_row(
                other_active,
                target["start_date"],
                int(target["duration_days"]),
                int(target["row_index"]),
                holidays,
            )
            to_upsert.append(target)
        else:
            pid = target["parent_id"]
            other_active = [t for t in active if t["id"] != task_id]
            parent = next((t for t in other_active if t["id"] == pid), None)
            if parent is None:
                archived_parent = conn.execute(
                    "SELECT 1 FROM tasks WHERE id = ? AND archived_at IS NOT NULL",
                    (pid,),
                ).fetchone()
                if archived_parent is not None:
                    raise AppError(409, "OUTSIDE_PARENT", "Parent group is currently archived")
                raise AppError(404, "NOT_FOUND", f"Parent group {pid} not found on live board")
            if parent["kind"] != "group":
                raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")

            p_start, p_end = task_span(parent, holidays)
            c_start, c_end = task_span(target, holidays)
            if c_start >= p_start and c_end <= p_end:
                target["lane_index"] = _pick_non_overlapping_lane(
                    other_active,
                    pid,
                    target["start_date"],
                    int(target["duration_days"]),
                    int(target["lane_index"]),
                    holidays,
                )
            else:
                lane_idx, start_d = place_child(
                    other_active,
                    pid,
                    int(target["duration_days"]),
                    holidays,
                )
                target["lane_index"] = lane_idx
                target["start_date"] = start_d.isoformat()
            to_upsert.append(target)

        # Archived tasks and recurring rules of a replaced group survive the replacement.
        kept = detach_group_dependents(conn, board_id, [item["id"] for item in to_upsert])
        board_fields = BoardFields(conn, board_id)
        for item in to_upsert:
            conn.execute("DELETE FROM tasks WHERE id = ? AND board_id = ?", (item["id"], board_id))
            if item.get("recurring_rule_id") and item.get("occurrence_date"):
                conn.execute(
                    """
                    UPDATE tasks
                    SET recurring_rule_id = NULL, occurrence_date = NULL
                    WHERE recurring_rule_id = ? AND occurrence_date = ?
                    """,
                    (item["recurring_rule_id"], item["occurrence_date"]),
                )
            conn.execute(
                """
                INSERT INTO tasks (
                    id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
                    start_date, duration_days, row_index, lane_index, lanes,
                    archived_at, archive_batch_id, recurring_rule_id, occurrence_date,
                    reminder_enabled, reminder_note, custom_fields_json,
                    created_at, updated_at, board_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    item["id"],
                    item["kind"],
                    item.get("parent_id"),
                    item["name"],
                    item.get("type_id"),
                    item["owner_id"],
                    item["status"],
                    int(item.get("progress", 0)),
                    1 if item.get("is_milestone") else 0,
                    item["note"],
                    item["start_date"],
                    int(item["duration_days"]),
                    int(item["row_index"]),
                    int(item["lane_index"]),
                    int(item["lanes"]),
                    item.get("recurring_rule_id"),
                    item.get("occurrence_date"),
                    1 if item.get("reminder_enabled", True) else 0,
                    str(item.get("reminder_note") or ""),
                    json.dumps(board_fields.store_loose(item.get("custom_fields")), ensure_ascii=False),
                    now_iso,
                    now_iso,
                    board_id,
                ),
            )

        reattach_group_dependents(conn, board_id, kept)
        compacted = compact_board(fetch_all_tasks(conn, board_id))
        persist_task_layout(conn, compacted, now_iso)
        sync_parent_progress(conn)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "restore_task_from_snapshot",
            target_id=task_id,
            target_name=target["name"],
            detail={"snapshot_id": snapshot_id},
        )
        conn.commit()
        return {
            "ok": True,
            "tasks": fetch_all_tasks(conn, board_id),
            "dependencies": fetch_dependencies(conn, board_id),
            "board_fields": fetch_board_fields(conn, board_id),
            "board_rev": board_rev,
        }
