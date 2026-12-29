from __future__ import annotations

import json
import sqlite3
import uuid
from typing import Any

from fastapi import APIRouter, Body, Depends, Request

from backend.core.auth import get_current_user, require_admin
from backend.core.board_fields import BoardFields, fetch_board_fields
from backend.core.boards import resolve_board_id
from backend.core.config import now_iso_in_tz, today_in_tz
from backend.core.db import (
    DB_LOCK,
    bump_board_rev,
    check_expected_rev,
    ensure_daily_snapshot,
    fetch_all_tasks,
    get_connection,
    persist_task_layout,
    record_audit_log,
    row_to_template,
    sync_parent_progress,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_working_calendar
from backend.domain.scheduler import (
    MAX_DURATION_DAYS,
    allocate_top_slot,
    compact_board,
    is_working_day,
    next_working_day,
    parse_date,
    shift_working_days,
    validate_tasks_scoped,
    working_day_diff,
)
from backend.domain.schemas import (
    TemplateApplyRequest,
    TemplateCreateRequest,
    TemplateFromGroupRequest,
    TemplatePatchRequest,
    validate_custom_fields,
)

router = APIRouter(prefix="/api/templates", tags=["templates"])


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


def _validate_group_duration(val: Any) -> int:
    if isinstance(val, bool) or not isinstance(val, int) or val < 1 or val > MAX_DURATION_DAYS:
        raise AppError(
            400,
            "TEMPLATE_INVALID",
            f"group_duration_days must be between 1 and {MAX_DURATION_DAYS}",
        )
    return val


def _validate_template_children(
    conn: sqlite3.Connection,
    group_duration_days: int,
    raw_children: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not isinstance(raw_children, list):
        raise AppError(400, "TEMPLATE_INVALID", "Template children must be a list")

    valid_user_ids = {r[0] for r in conn.execute("SELECT id FROM users").fetchall()}
    valid_type_ids = {r[0] for r in conn.execute("SELECT id FROM task_types").fetchall()}

    normalized: list[dict[str, Any]] = []
    by_lane: dict[int, list[tuple[int, int]]] = {}

    for idx, item in enumerate(raw_children):
        if not isinstance(item, dict):
            raise AppError(400, "TEMPLATE_INVALID", f"Invalid child item at index {idx}")
        cname = str(item.get("name") or "").strip()
        if not cname:
            raise AppError(400, "TEMPLATE_INVALID", f"Child #{idx + 1} name is required")

        off = item.get("offset_working_days", 0)
        if isinstance(off, bool) or not isinstance(off, int) or off < 0:
            raise AppError(
                400,
                "TEMPLATE_INVALID",
                f"Child '{cname}' offset_working_days must be an integer >= 0",
            )

        dur = item.get("duration_days")
        if isinstance(dur, bool) or not isinstance(dur, int) or dur < 1 or dur > MAX_DURATION_DAYS:
            raise AppError(
                400,
                "TEMPLATE_INVALID",
                f"Child '{cname}' duration_days must be an integer >= 1",
            )

        if off + dur > group_duration_days:
            raise AppError(
                400,
                "TEMPLATE_INVALID",
                f"Child '{cname}' ({off} + {dur}) exceeds group_duration_days ({group_duration_days})",
            )

        lane = item.get("lane_index", 0)
        if isinstance(lane, bool) or not isinstance(lane, int) or lane < 0:
            raise AppError(
                400,
                "TEMPLATE_INVALID",
                f"Child '{cname}' lane_index must be an integer >= 0",
            )

        type_id = item.get("type_id")
        if type_id is not None and (
            isinstance(type_id, bool) or not isinstance(type_id, int) or type_id not in valid_type_ids
        ):
            raise AppError(
                400,
                "TEMPLATE_INVALID",
                f"Child '{cname}' references unknown type_id {type_id}",
            )

        owner_id = item.get("owner_id")
        if owner_id is not None and (
            isinstance(owner_id, bool) or not isinstance(owner_id, int) or owner_id not in valid_user_ids
        ):
            raise AppError(
                400,
                "TEMPLATE_INVALID",
                f"Child '{cname}' references unknown owner_id {owner_id}",
            )

        end_off = off + dur - 1
        for prev_s, prev_e in by_lane.get(lane, []):
            if off <= prev_e and prev_s <= end_off:
                raise AppError(
                    400,
                    "TEMPLATE_INVALID",
                    f"Child '{cname}' overlaps another child on lane {lane}",
                )
        by_lane.setdefault(lane, []).append((off, end_off))

        raw_child_cfs = item.get("custom_fields")
        child_cfs = validate_custom_fields(raw_child_cfs) if raw_child_cfs is not None else []
        child_rem_en = bool(item.get("reminder_enabled", True))
        child_rem_note = str(item.get("reminder_note") or "")

        normalized.append(
            {
                "name": cname,
                "type_id": type_id,
                "owner_id": owner_id,
                "offset_working_days": off,
                "duration_days": dur,
                "lane_index": lane,
                "is_milestone": bool(item.get("is_milestone", False)),
                "note": str(item.get("note") or ""),
                "reminder_enabled": child_rem_en,
                "reminder_note": child_rem_note,
                "custom_fields": child_cfs,
            }
        )

    # Compact lane indexes to contiguous 0..M-1 preserving relative order
    if normalized:
        unique_lanes = sorted({c["lane_index"] for c in normalized})
        lane_map = {old: i for i, old in enumerate(unique_lanes)}
        for c in normalized:
            c["lane_index"] = lane_map[c["lane_index"]]

    return normalized


@router.get("")
def list_templates(_user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM task_templates ORDER BY created_at DESC, id DESC").fetchall()
        return {"templates": [row_to_template(r) for r in rows]}


@router.post("")
def create_template(
    request: Request,
    body: TemplateCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    name = body.name.strip()
    group_name = body.group_name.strip()
    if not name or not group_name:
        raise AppError(400, "TEMPLATE_INVALID", "Template name and group_name are required")
    group_duration_days = _validate_group_duration(body.group_duration_days)
    group_custom_fields = validate_custom_fields(body.group_custom_fields)
    group_reminder_enabled = bool(body.group_reminder_enabled)
    group_reminder_note = body.group_reminder_note or ""
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        if (
            body.default_owner_id is not None
            and conn.execute("SELECT 1 FROM users WHERE id = ?", (body.default_owner_id,)).fetchone() is None
        ):
            raise AppError(400, "TEMPLATE_INVALID", f"Unknown default_owner_id {body.default_owner_id}")
        children = _validate_template_children(conn, group_duration_days, body.children)

        tpl_id = f"tpl_{uuid.uuid4().hex[:8]}"
        conn.execute(
            """
                INSERT INTO task_templates (
                    id, name, group_name, group_duration_days, default_owner_id,
                    note, group_reminder_enabled, group_reminder_note, group_custom_fields_json,
                    children_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
            (
                tpl_id,
                name,
                group_name,
                group_duration_days,
                body.default_owner_id,
                body.note or "",
                1 if group_reminder_enabled else 0,
                group_reminder_note,
                json.dumps(group_custom_fields, ensure_ascii=False),
                json.dumps(children, ensure_ascii=False),
                now_iso,
                now_iso,
            ),
        )
        record_audit_log(conn, admin, request, "create_template", target_id=tpl_id, target_name=name)
        conn.commit()
        row = conn.execute("SELECT * FROM task_templates WHERE id = ?", (tpl_id,)).fetchone()
        return {"template": row_to_template(row)}


@router.post("/from-group/{group_id}")
def create_template_from_group(
    group_id: str,
    request: Request,
    body: TemplateFromGroupRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        active = fetch_all_tasks(conn, board_id)
        group = next((t for t in active if t["id"] == group_id), None)
        if group is None:
            raise AppError(404, "NOT_FOUND", f"Group {group_id} not found")
        if group["kind"] != "group":
            raise AppError(400, "TEMPLATE_INVALID", "Source task must be a parent group")

        g_start = parse_date(group["start_date"])
        group_duration_days = int(group["duration_days"])
        kids = [t for t in active if t.get("parent_id") == group_id]
        kids.sort(key=lambda x: (int(x["lane_index"]), x["start_date"], x["id"]))

        children: list[dict[str, Any]] = []
        for c in kids:
            off = max(0, working_day_diff(g_start, parse_date(c["start_date"]), holidays))
            dur = int(c["duration_days"])
            if off + dur > group_duration_days:
                group_duration_days = off + dur
            children.append(
                {
                    "name": c["name"],
                    "type_id": c["type_id"],
                    "owner_id": c["owner_id"],
                    "offset_working_days": off,
                    "duration_days": dur,
                    "lane_index": int(c["lane_index"]),
                    "is_milestone": bool(c.get("is_milestone", False)),
                    "note": c["note"],
                    "reminder_enabled": bool(c.get("reminder_enabled", True)),
                    "reminder_note": str(c.get("reminder_note") or ""),
                    "custom_fields": c.get("custom_fields") or [],
                }
            )

        # Separate any overlapping children on same lane if group had pre-existing holiday drift
        by_lane: dict[int, list[tuple[int, int]]] = {}
        for c in children:
            off, end_off = c["offset_working_days"], c["offset_working_days"] + c["duration_days"] - 1
            ln = c["lane_index"]
            while any(off <= pe and ps <= end_off for ps, pe in by_lane.get(ln, [])):
                ln += 1
            c["lane_index"] = ln
            by_lane.setdefault(ln, []).append((off, end_off))

        validated_children = _validate_template_children(conn, group_duration_days, children)
        group_custom_fields = validate_custom_fields(group.get("custom_fields") or [])
        group_reminder_enabled = bool(group.get("reminder_enabled", True))
        group_reminder_note = str(group.get("reminder_note") or "")
        tpl_name = body.name.strip() if body and body.name and body.name.strip() else group["name"]
        tpl_id = f"tpl_{uuid.uuid4().hex[:8]}"

        conn.execute(
            """
                INSERT INTO task_templates (
                    id, name, group_name, group_duration_days, default_owner_id,
                    note, group_reminder_enabled, group_reminder_note, group_custom_fields_json,
                    children_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
            (
                tpl_id,
                tpl_name,
                group["name"],
                group_duration_days,
                group["owner_id"],
                group["note"],
                1 if group_reminder_enabled else 0,
                group_reminder_note,
                json.dumps(group_custom_fields, ensure_ascii=False),
                json.dumps(validated_children, ensure_ascii=False),
                now_iso,
                now_iso,
            ),
        )
        record_audit_log(
            conn,
            admin,
            request,
            "create_template_from_group",
            target_id=tpl_id,
            target_name=tpl_name,
            detail={"group_id": group_id},
        )
        conn.commit()
        row = conn.execute("SELECT * FROM task_templates WHERE id = ?", (tpl_id,)).fetchone()
        return {"template": row_to_template(row)}


@router.patch("/{template_id}")
def patch_template(
    template_id: str,
    request: Request,
    body: TemplatePatchRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    fields = body.model_fields_set
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        row = conn.execute("SELECT * FROM task_templates WHERE id = ?", (template_id,)).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Template {template_id} not found")
        current = row_to_template(row)

        name = current["name"]
        if "name" in fields and body.name is not None:
            name = body.name.strip()
            if not name:
                raise AppError(400, "TEMPLATE_INVALID", "Template name cannot be empty")

        group_name = current["group_name"]
        if "group_name" in fields and body.group_name is not None:
            group_name = body.group_name.strip()
            if not group_name:
                raise AppError(400, "TEMPLATE_INVALID", "group_name cannot be empty")

        group_duration_days = current["group_duration_days"]
        if "group_duration_days" in fields and body.group_duration_days is not None:
            group_duration_days = _validate_group_duration(body.group_duration_days)

        default_owner_id = current["default_owner_id"]
        if "default_owner_id" in fields:
            if (
                body.default_owner_id is not None
                and conn.execute("SELECT 1 FROM users WHERE id = ?", (body.default_owner_id,)).fetchone()
                is None
            ):
                raise AppError(
                    400,
                    "TEMPLATE_INVALID",
                    f"Unknown default_owner_id {body.default_owner_id}",
                )
            default_owner_id = body.default_owner_id

        note = current["note"]
        if "note" in fields and body.note is not None:
            note = body.note

        group_reminder_enabled = current.get("group_reminder_enabled", True)
        if "group_reminder_enabled" in fields and body.group_reminder_enabled is not None:
            group_reminder_enabled = bool(body.group_reminder_enabled)

        group_reminder_note = current.get("group_reminder_note", "")
        if "group_reminder_note" in fields and body.group_reminder_note is not None:
            group_reminder_note = body.group_reminder_note

        group_custom_fields = current.get("group_custom_fields", [])
        if "group_custom_fields" in fields:
            group_custom_fields = validate_custom_fields(body.group_custom_fields)

        raw_children = (
            body.children if ("children" in fields and body.children is not None) else current["children"]
        )
        children = _validate_template_children(conn, group_duration_days, raw_children)

        conn.execute(
            """
            UPDATE task_templates
            SET name = ?, group_name = ?, group_duration_days = ?, default_owner_id = ?,
                note = ?, group_reminder_enabled = ?, group_reminder_note = ?,
                group_custom_fields_json = ?, children_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                name,
                group_name,
                group_duration_days,
                default_owner_id,
                note,
                1 if group_reminder_enabled else 0,
                group_reminder_note,
                json.dumps(group_custom_fields, ensure_ascii=False),
                json.dumps(children, ensure_ascii=False),
                now_iso,
                template_id,
            ),
        )
        record_audit_log(
            conn,
            admin,
            request,
            "update_template",
            target_id=template_id,
            target_name=name,
        )
        conn.commit()
        updated = conn.execute("SELECT * FROM task_templates WHERE id = ?", (template_id,)).fetchone()
        return {"template": row_to_template(updated)}


@router.delete("/{template_id}")
def delete_template(
    template_id: str,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with DB_LOCK, get_connection() as conn:
        row = conn.execute("SELECT id, name FROM task_templates WHERE id = ?", (template_id,)).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Template {template_id} not found")
        conn.execute("DELETE FROM task_templates WHERE id = ?", (template_id,))
        record_audit_log(
            conn,
            admin,
            request,
            "delete_template",
            target_id=template_id,
            target_name=row["name"],
        )
        conn.commit()
        return {"ok": True}


@router.post("/{template_id}/apply")
def apply_template(
    template_id: str,
    request: Request,
    body: TemplateApplyRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
    board_id: int = Depends(resolve_board_id),
) -> dict[str, Any]:
    expected_rev = _resolve_expected_rev(request, body.expected_rev if body else None)
    holidays = load_working_calendar()
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        check_expected_rev(conn, board_id, expected_rev)

        row = conn.execute("SELECT * FROM task_templates WHERE id = ?", (template_id,)).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Template {template_id} not found")
        tpl = row_to_template(row)

        valid_user_ids = {r[0] for r in conn.execute("SELECT id FROM users").fetchall()}
        valid_type_ids = {r[0] for r in conn.execute("SELECT id FROM task_types").fetchall()}

        if body and body.owner_id is not None:
            if body.owner_id not in valid_user_ids:
                raise AppError(404, "NOT_FOUND", f"Owner user {body.owner_id} not found")
            group_owner_id = body.owner_id
        elif tpl["default_owner_id"] in valid_user_ids:
            group_owner_id = tpl["default_owner_id"]
        else:
            group_owner_id = admin["id"]

        if body and body.start_date:
            parsed_d = parse_date(body.start_date)
            start_d = parsed_d if is_working_day(parsed_d, holidays) else next_working_day(parsed_d, holidays)
        else:
            start_d = next_working_day(today_in_tz(), holidays)

        group_name = (
            body.group_name.strip()
            if (body and body.group_name and body.group_name.strip())
            else tpl["group_name"]
        )
        group_duration_days = int(tpl["group_duration_days"])

        active = fetch_all_tasks(conn, board_id)
        row_idx, placed_start = allocate_top_slot(
            active,
            group_duration_days,
            holidays,
            start_date=start_d,
            placement="top",
        )

        group_id = str(uuid.uuid4())
        children_spec = tpl["children"]
        unique_child_lanes = {int(c.get("lane_index", 0)) for c in children_spec}
        group_lanes = max(1, len(unique_child_lanes)) if children_spec else 1

        def _clone_cfs(cfs_raw: Any) -> list[dict[str, Any]]:
            if not isinstance(cfs_raw, list):
                return []
            out: list[dict[str, Any]] = []
            for cf in cfs_raw:
                if isinstance(cf, dict):
                    ftype = str(cf.get("type") or "text")
                    entry: dict[str, Any] = {
                        "id": f"cf_{uuid.uuid4().hex[:8]}",
                        "label": str(cf.get("label") or ""),
                        "type": ftype,
                        "value": str(cf.get("value") or ""),
                    }
                    if ftype == "select":
                        raw_opts = cf.get("options") if isinstance(cf.get("options"), list) else []
                        entry["options"] = [
                            {
                                "id": f"opt_{uuid.uuid4().hex[:8]}",
                                "label": str(o.get("label") or ""),
                                "color": str(o.get("color") or "#dbeafe"),
                            }
                            for o in raw_opts
                            if isinstance(o, dict)
                        ]
                    out.append(entry)
            return out

        new_group = {
            "id": group_id,
            "kind": "group",
            "parent_id": None,
            "name": group_name,
            "type_id": None,
            "owner_id": group_owner_id,
            "status": "todo",
            "note": tpl["note"],
            "start_date": placed_start.isoformat(),
            "duration_days": group_duration_days,
            "row_index": row_idx,
            "lane_index": 0,
            "lanes": group_lanes,
            "recurring_rule_id": None,
            "occurrence_date": None,
            "reminder_enabled": bool(tpl.get("group_reminder_enabled", True)),
            "reminder_note": str(tpl.get("group_reminder_note") or ""),
            "custom_fields": _clone_cfs(tpl.get("group_custom_fields")),
        }
        created_items = [new_group]
        created_ids = [group_id]

        for c in children_spec:
            cid = str(uuid.uuid4())
            c_start = shift_working_days(placed_start, int(c["offset_working_days"]), holidays)
            c_owner = c.get("owner_id") if c.get("owner_id") in valid_user_ids else group_owner_id
            c_type = c.get("type_id") if c.get("type_id") in valid_type_ids else None
            child_task = {
                "id": cid,
                "kind": "task",
                "parent_id": group_id,
                "name": c["name"],
                "type_id": c_type,
                "owner_id": c_owner,
                "status": "todo",
                "is_milestone": bool(c.get("is_milestone", False)),
                "note": str(c.get("note") or ""),
                "start_date": c_start.isoformat(),
                "duration_days": int(c["duration_days"]),
                "row_index": 0,
                "lane_index": int(c.get("lane_index", 0)),
                "lanes": 1,
                "recurring_rule_id": None,
                "occurrence_date": None,
                "reminder_enabled": bool(c.get("reminder_enabled", True)),
                "reminder_note": str(c.get("reminder_note") or ""),
                "custom_fields": _clone_cfs(c.get("custom_fields")),
            }
            created_items.append(child_task)
            created_ids.append(cid)

        active.extend(created_items)
        validate_tasks_scoped(active, holidays, created_ids)
        compact_board(active)

        # A template names its fields; on this board they are the fields of the same name and type.
        board_fields = BoardFields(conn, board_id)
        for item in created_items:
            conn.execute(
                """
                INSERT INTO tasks (
                    id, kind, parent_id, name, type_id, owner_id, status, is_milestone, note,
                    start_date, duration_days, row_index, lane_index, lanes,
                    reminder_enabled, reminder_note, custom_fields_json,
                    created_at, updated_at, board_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    item["id"],
                    item["kind"],
                    item["parent_id"],
                    item["name"],
                    item["type_id"],
                    item["owner_id"],
                    item["status"],
                    1 if item.get("is_milestone") else 0,
                    item["note"],
                    item["start_date"],
                    item["duration_days"],
                    item["row_index"],
                    item["lane_index"],
                    item["lanes"],
                    1 if item["reminder_enabled"] else 0,
                    item["reminder_note"],
                    json.dumps(
                        board_fields.store_loose(item["custom_fields"], adopt=True), ensure_ascii=False
                    ),
                    now_iso,
                    now_iso,
                    board_id,
                ),
            )

        persist_task_layout(conn, active, now_iso)
        sync_parent_progress(conn, [group_id])
        board_rev = bump_board_rev(conn, board_id)
        ensure_daily_snapshot(conn, board_id)
        record_audit_log(
            conn,
            admin,
            request,
            "apply_template",
            target_id=group_id,
            target_name=group_name,
            detail={"template_id": template_id, "count": len(created_ids)},
        )
        conn.commit()

        all_tasks = fetch_all_tasks(conn, board_id)
        created_group = next(t for t in all_tasks if t["id"] == group_id)
        return {
            "group": created_group,
            "created_ids": created_ids,
            "tasks": all_tasks,
            "board_fields": fetch_board_fields(conn, board_id),
            "board_rev": board_rev,
        }
