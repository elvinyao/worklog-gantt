"""CSV task import (G-09): `POST /api/tasks/import-csv` for the selected board."""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Request
from starlette.datastructures import UploadFile as StarletteUploadFile

from backend.core.auth import require_admin
from backend.core.boards import resolve_board_id
from backend.core.config import MAX_CSV_UPLOAD_BYTES, now_iso_in_tz
from backend.core.db import (
    DB_LOCK,
    bump_board_rev,
    check_expected_rev,
    ensure_daily_snapshot,
    fetch_all_task_types,
    fetch_all_tasks,
    fetch_all_users,
    get_connection,
    persist_task_layout,
    record_audit_log,
    sync_parent_progress,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_working_calendar
from backend.domain.scheduler import (
    allocate_child_slot,
    allocate_top_slot,
    compact_board,
    validate_tasks_scoped,
)
from backend.domain.task_csv import MAX_REPORTED_ERRORS, parse_task_csv

router = APIRouter(prefix="/api", tags=["board"])


def _new_task(row: dict[str, Any], *, parent_id: str | None) -> dict[str, Any]:
    return {
        "id": str(uuid.uuid4()),
        "kind": row["kind"],
        "parent_id": parent_id,
        "name": row["name"],
        "type_id": row["type_id"],
        "owner_id": row["owner_id"],
        "status": row["status"],
        "progress": row["progress"],
        "is_milestone": row["is_milestone"],
        "note": row["note"],
        "start_date": row["start"].isoformat(),
        "duration_days": row["duration_days"],
        "row_index": 0,
        "lane_index": 0,
        "lanes": 1,
        "recurring_rule_id": None,
        "occurrence_date": None,
        "reminder_enabled": True,
        "reminder_note": "",
        "custom_fields": [],
    }


def _summary(rows: list[dict[str, Any]], errors: list[dict[str, Any]], adjusted: int) -> dict[str, Any]:
    return {
        "ok": not errors,
        "rows": len(rows),
        "groups": sum(1 for r in rows if r["kind"] == "group"),
        "adjusted": adjusted,
        "error_count": len(errors),
        "errors": errors[:MAX_REPORTED_ERRORS],
    }


def _run_import(
    data: bytes,
    *,
    dry_run: bool,
    expected_rev: int | None,
    board_id: int,
    admin: dict[str, Any],
    request: Request,
) -> dict[str, Any]:
    calendar = load_working_calendar()
    now_iso = now_iso_in_tz()

    # Reading and checking the file needs no lock: only users and task types are looked up, and
    # a huge or hostile file must not hold up everybody else's writes.
    with get_connection() as conn:
        users = fetch_all_users(conn)
        task_types = fetch_all_task_types(conn)
    parsed = parse_task_csv(
        data,
        users=users,
        task_types=task_types,
        calendar=calendar,
        default_owner_id=int(admin["id"]),
    )

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)
        # Someone the file names may have been removed since it was checked.
        known_users = {int(r[0]) for r in conn.execute("SELECT id FROM users")}
        known_types = {int(r[0]) for r in conn.execute("SELECT id FROM task_types")}
        rows: list[dict[str, Any]] = parsed["rows"]
        errors: list[dict[str, Any]] = list(parsed["errors"])
        for row in rows:
            if row["owner_id"] not in known_users or (
                row["type_id"] is not None and row["type_id"] not in known_types
            ):
                errors.append({"row": row["line"], "message": "owner or task type no longer exists"})

        tasks = fetch_all_tasks(conn, board_id)
        created: list[dict[str, Any]] = []
        if not errors:
            existing_groups: dict[str, list[str]] = {}
            for t in tasks:
                if t["kind"] == "group":
                    existing_groups.setdefault(t["name"], []).append(t["id"])
            file_groups: dict[int, str] = {}
            failed_groups: set[int] = set()

            # Top-level rows first, in file order, so a child may be listed before its group.
            for row in (r for r in rows if not r["parent"]):
                item = _new_task(row, parent_id=None)
                try:
                    item["row_index"], _ = allocate_top_slot(
                        tasks, row["duration_days"], calendar, start_date=row["start"], placement="bottom"
                    )
                except (AppError, OverflowError) as exc:
                    errors.append({"row": row["line"], "message": getattr(exc, "detail", str(exc))})
                    failed_groups.add(row["line"])
                    continue
                tasks.append(item)
                created.append(item)
                if row["kind"] == "group":
                    file_groups[row["line"]] = item["id"]

            for row in (r for r in rows if r["parent"]):
                if row["parent_line"] in failed_groups:
                    continue  # its group already has an error; one message is enough
                parent_id = file_groups.get(row["parent_line"])
                if parent_id is None:
                    matches = existing_groups.get(row["parent"], [])
                    if len(matches) != 1:
                        reason = "was not found" if not matches else "exists more than once on the board"
                        errors.append({"row": row["line"], "message": f"parent {row['parent']!r} {reason}"})
                        continue
                    parent_id = matches[0]
                item = _new_task(row, parent_id=parent_id)
                try:
                    item["lane_index"], _ = allocate_child_slot(
                        tasks,
                        parent_id,
                        row["duration_days"],
                        calendar,
                        start_date=row["start"],
                        placement="pack",
                    )
                except (AppError, OverflowError) as exc:
                    errors.append({"row": row["line"], "message": getattr(exc, "detail", str(exc))})
                    continue
                tasks.append(item)
                created.append(item)

        if not errors:
            try:
                validate_tasks_scoped(tasks, calendar, [t["id"] for t in created])
            except AppError as exc:
                errors.append({"row": 0, "message": exc.detail})

        errors.sort(key=lambda e: e["row"])
        summary = _summary(rows, errors, parsed["adjusted"])
        if errors or dry_run:
            conn.rollback()
            if errors and not dry_run:
                first = errors[0]
                where = f"Row {first['row']}: " if first["row"] else ""
                more = f" (+{len(errors) - 1} more)" if len(errors) > 1 else ""
                raise AppError(400, "INVALID_CSV", f"{where}{first['message']}{more}", extra=summary)
            return summary

        compact_board(tasks)
        for item in created:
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
                    item["id"],
                    item["kind"],
                    item["parent_id"],
                    item["name"],
                    item["type_id"],
                    item["owner_id"],
                    item["status"],
                    item["progress"],
                    1 if item["is_milestone"] else 0,
                    item["note"],
                    item["start_date"],
                    item["duration_days"],
                    item["row_index"],
                    item["lane_index"],
                    item["lanes"],
                    1,
                    "",
                    json.dumps([], ensure_ascii=False),
                    now_iso,
                    now_iso,
                ),
            )
        persist_task_layout(conn, tasks, now_iso)
        parent_ids = sorted({t["parent_id"] for t in created if t["parent_id"]})
        if parent_ids:
            sync_parent_progress(conn, parent_ids)
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "import_tasks_csv",
            target_name=f"{len(created)} tasks",
            detail={"count": len(created), "groups": summary["groups"], "adjusted": summary["adjusted"]},
        )
        conn.commit()
        return {
            **summary,
            "created_ids": [t["id"] for t in created],
            "tasks": fetch_all_tasks(conn, board_id),
            "board_rev": board_rev,
        }


@router.post("/tasks/import-csv")
async def import_tasks_csv(
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    """Create tasks from an uploaded CSV. All rows are imported or none.

    Multipart form: `file` (the CSV) and optional `dry_run=1`, which checks the file against the
    board and reports what would happen without writing anything.
    """
    content_type = (request.headers.get("content-type") or "").lower()
    if not content_type.startswith("multipart/form-data"):
        raise AppError(400, "INVALID_CSV", "Upload the CSV as a multipart form field named 'file'")
    form = await request.form()
    upload = form.get("file")
    if not isinstance(upload, StarletteUploadFile):
        raise AppError(400, "INVALID_CSV", "Missing CSV file in multipart form")
    data = await upload.read(MAX_CSV_UPLOAD_BYTES + 1)
    if len(data) > MAX_CSV_UPLOAD_BYTES:
        raise AppError(413, "PAYLOAD_TOO_LARGE", "CSV file is too large")
    dry_run = str(form.get("dry_run") or "").strip().lower() in ("1", "true", "yes")

    expected_rev: int | None = None
    hdr = (request.headers.get("X-Board-Rev") or "").strip()
    if hdr:
        try:
            expected_rev = int(hdr)
        except ValueError as exc:
            raise AppError(400, "INVALID_INPUT", f"Invalid X-Board-Rev header: {hdr!r}") from exc

    return await asyncio.to_thread(
        _run_import,
        data,
        dry_run=dry_run,
        expected_rev=expected_rev,
        board_id=board_id,
        admin=admin,
        request=request,
    )
