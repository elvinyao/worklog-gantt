from __future__ import annotations

import asyncio
import json
import sqlite3
from typing import Any

from fastapi import APIRouter, Body, Depends, Query, Request
from starlette.datastructures import UploadFile as StarletteUploadFile

from backend.core.auth import (
    SESSION_COOKIE_NAME,
    get_current_user,
    hash_password,
    require_admin,
    validate_new_password,
)
from backend.core.config import MAX_CSV_UPLOAD_BYTES, now_iso_in_tz
from backend.core.db import (
    DB_LOCK,
    check_type_name_lengths,
    fetch_all_task_types,
    fetch_all_users,
    get_connection,
    merge_type_naming,
    record_audit_log,
    row_to_audit_log,
    row_to_task_type,
    row_to_user,
)
from backend.core.errors import AppError
from backend.domain.holidays import (
    HOLIDAY_FEED_PRESETS,
    import_holidays_csv,
    load_holidays_data,
    redact_sync_config_for,
    save_holidays,
    save_holidays_structured,
    sync_ical_holidays,
)
from backend.domain.schemas import (
    GoogleHolidaysSyncRequest,
    HolidaysUpdateRequest,
    TaskTypeCreateRequest,
    TaskTypePatchRequest,
    UserCreateRequest,
    UserPatchRequest,
    normalize_chat_handle,
    normalize_email,
    validate_hex_color,
    validate_role,
)

router = APIRouter(prefix="/api", tags=["admin"])


@router.get("/users")
def list_users(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    # E-mail addresses are for administrators (they are only used to deliver reminders).
    with get_connection() as conn:
        return {"users": fetch_all_users(conn, include_email=user.get("role") == "admin")}


@router.post("/users")
def create_user(
    request: Request,
    body: UserCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    username = body.username.strip()
    display_name = body.display_name.strip()
    if not username or not display_name or not body.password:
        raise AppError(400, "INVALID_INPUT", "username, display_name, and password are required")
    validate_new_password(body.password, username)
    role = validate_role(body.role)
    color = validate_hex_color(body.color)
    chat_handle = normalize_chat_handle(body.chat_handle)
    email = normalize_email(body.email)
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        try:
            cur = conn.execute(
                """
                INSERT INTO users (
                    username, display_name, password_hash, role, color, chat_handle, email, created_at,
                    must_change_password
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
                """,
                (
                    username,
                    display_name,
                    hash_password(body.password),
                    role,
                    color,
                    chat_handle,
                    email,
                    now_iso,
                ),
            )
            assert cur.lastrowid is not None
            uid = int(cur.lastrowid)
            record_audit_log(
                conn,
                admin,
                request,
                "create_user",
                target_id=str(uid),
                target_name=f"{display_name} ({username})",
                detail={"role": role},
            )
            conn.commit()
        except sqlite3.IntegrityError as exc:
            raise AppError(409, "USER_EXISTS", f"Username {username!r} already exists") from exc
        row = conn.execute(
            "SELECT id, username, display_name, role, color, chat_handle, email FROM users WHERE id = ?",
            (uid,),
        ).fetchone()
        return {"user": row_to_user(row)}


@router.patch("/users/{user_id}")
def patch_user(
    user_id: int,
    request: Request,
    body: UserPatchRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    fields = body.model_fields_set
    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT id, username, display_name, role, color, chat_handle, email FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"User {user_id} not found")

        display_name = row["display_name"]
        if "display_name" in fields and body.display_name is not None:
            display_name = body.display_name.strip()
            if not display_name:
                raise AppError(400, "INVALID_INPUT", "display_name cannot be empty")

        role = row["role"]
        if "role" in fields and body.role is not None:
            new_role = validate_role(body.role)
            if row["role"] == "admin" and new_role != "admin":
                admin_count = conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin'").fetchone()[0]
                if admin_count <= 1:
                    raise AppError(400, "LAST_ADMIN", "Cannot demote the last administrator")
            role = new_role

        color = row["color"]
        if "color" in fields and body.color is not None:
            color = validate_hex_color(body.color)

        chat_handle = row["chat_handle"] or ""
        if "chat_handle" in fields:
            chat_handle = normalize_chat_handle(body.chat_handle)

        if "email" in fields:
            conn.execute("UPDATE users SET email = ? WHERE id = ?", (normalize_email(body.email), user_id))

        password_changed = "password" in fields and bool(body.password)
        role_changed = role != row["role"]
        if password_changed and body.password:
            validate_new_password(body.password, row["username"])
            # A password handed out by someone else must be replaced at next sign-in.
            must_change = 0 if user_id == admin["id"] else 1
            conn.execute(
                """
                UPDATE users
                SET display_name = ?, role = ?, color = ?, chat_handle = ?, password_hash = ?,
                    must_change_password = ?
                WHERE id = ?
                """,
                (display_name, role, color, chat_handle, hash_password(body.password), must_change, user_id),
            )
        else:
            conn.execute(
                "UPDATE users SET display_name = ?, role = ?, color = ?, chat_handle = ? WHERE id = ?",
                (display_name, role, color, chat_handle, user_id),
            )
        if password_changed or role_changed:
            if user_id == admin["id"]:
                current_token = request.cookies.get(SESSION_COOKIE_NAME) or ""
                conn.execute(
                    "DELETE FROM sessions WHERE user_id = ? AND token != ?",
                    (user_id, current_token),
                )
            else:
                conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        record_audit_log(
            conn,
            admin,
            request,
            "update_user",
            target_id=str(user_id),
            target_name=f"{display_name} ({row['username']})",
            detail={"fields": sorted(k for k in fields if k != "password")},
        )
        conn.commit()
        updated = conn.execute(
            "SELECT id, username, display_name, role, color, chat_handle, email, must_change_password "
            "FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        return {"user": row_to_user(updated)}


@router.delete("/users/{user_id}")
def delete_user(
    user_id: int,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    if user_id == admin["id"]:
        raise AppError(400, "CANNOT_DELETE_SELF", "Cannot delete your own account")

    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT id, username, display_name, role FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"User {user_id} not found")
        if row["role"] == "admin":
            admin_count = conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin'").fetchone()[0]
            if admin_count <= 1:
                raise AppError(400, "LAST_ADMIN", "Cannot delete the last administrator")

        task_count = conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE owner_id = ?",
            (user_id,),
        ).fetchone()[0]
        rule_count = conn.execute(
            "SELECT COUNT(*) FROM recurring_rules WHERE owner_id = ?",
            (user_id,),
        ).fetchone()[0]
        if task_count > 0 or rule_count > 0:
            raise AppError(409, "USER_HAS_TASKS", "Cannot delete user who still owns tasks")

        conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        record_audit_log(
            conn,
            admin,
            request,
            "delete_user",
            target_id=str(user_id),
            target_name=f"{row['display_name']} ({row['username']})",
        )
        conn.commit()
        return {"ok": True}


@router.get("/task-types")
def list_task_types(_user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    with get_connection() as conn:
        return {"task_types": fetch_all_task_types(conn)}


@router.post("/task-types")
def create_task_type(
    request: Request,
    body: TaskTypeCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    name, names = merge_type_naming(body.name, body.names, body.name_ja, body.name_zh)
    if not name:
        raise AppError(400, "INVALID_INPUT", "name is required")
    check_type_name_lengths(name, names)
    color = validate_hex_color(body.color)

    with DB_LOCK, get_connection() as conn:
        if body.sort_order is None:
            max_order = conn.execute("SELECT COALESCE(MAX(sort_order), -1) FROM task_types").fetchone()[0]
            sort_order = int(max_order) + 1
        else:
            sort_order = int(body.sort_order)

        cur = conn.execute(
            "INSERT INTO task_types (name, names_json, color, sort_order) VALUES (?, ?, ?, ?)",
            (name, json.dumps(names, ensure_ascii=False), color, sort_order),
        )
        assert cur.lastrowid is not None
        tid = int(cur.lastrowid)
        record_audit_log(
            conn,
            admin,
            request,
            "create_task_type",
            target_id=str(tid),
            target_name=name,
        )
        conn.commit()
        row = conn.execute(
            "SELECT id, name, names_json, color, sort_order FROM task_types WHERE id = ?",
            (tid,),
        ).fetchone()
        return {"task_type": row_to_task_type(row)}


@router.patch("/task-types/{type_id}")
def patch_task_type(
    type_id: int,
    request: Request,
    body: TaskTypePatchRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    fields = body.model_fields_set
    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT id, name, names_json, color, sort_order FROM task_types WHERE id = ?",
            (type_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Task type {type_id} not found")

        current = row_to_task_type(row)
        name, names = merge_type_naming(
            body.name if "name" in fields else None,
            body.names if "names" in fields else None,
            body.name_ja if "name_ja" in fields else None,
            body.name_zh if "name_zh" in fields else None,
            base_name=current["name"],
            base_names=current["names"],
        )
        if not name:
            raise AppError(400, "INVALID_INPUT", "name cannot be empty")
        if fields & {"name", "names", "name_ja", "name_zh"}:
            check_type_name_lengths(name, names)

        color = row["color"]
        if "color" in fields and body.color is not None:
            color = validate_hex_color(body.color)

        sort_order = int(row["sort_order"])
        if "sort_order" in fields and body.sort_order is not None:
            sort_order = int(body.sort_order)

        conn.execute(
            "UPDATE task_types SET name = ?, names_json = ?, color = ?, sort_order = ? WHERE id = ?",
            (name, json.dumps(names, ensure_ascii=False), color, sort_order, type_id),
        )
        record_audit_log(
            conn,
            admin,
            request,
            "update_task_type",
            target_id=str(type_id),
            target_name=name,
        )
        conn.commit()
        updated = conn.execute(
            "SELECT id, name, names_json, color, sort_order FROM task_types WHERE id = ?",
            (type_id,),
        ).fetchone()
        return {"task_type": row_to_task_type(updated)}


@router.delete("/task-types/{type_id}")
def delete_task_type(
    type_id: int,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT id, name FROM task_types WHERE id = ?",
            (type_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Task type {type_id} not found")
        in_use = conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE type_id = ?",
            (type_id,),
        ).fetchone()[0]
        if in_use > 0:
            raise AppError(409, "TYPE_IN_USE", "Cannot delete task type referenced by existing tasks")
        conn.execute("DELETE FROM task_types WHERE id = ?", (type_id,))
        record_audit_log(
            conn,
            admin,
            request,
            "delete_task_type",
            target_id=str(type_id),
            target_name=row["name"],
        )
        conn.commit()
        return {"ok": True}


@router.get("/holidays")
def get_holidays(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    data = redact_sync_config_for(user, load_holidays_data())
    data["feed_presets"] = list(HOLIDAY_FEED_PRESETS)
    return data


@router.put("/holidays")
def update_holidays(
    request: Request,
    body: HolidaysUpdateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    fields = body.model_fields_set
    if "work_week" in fields and body.work_week is None:
        raise AppError(400, "INVALID_HOLIDAYS", "work_week must be a non-empty list of weekdays")
    if fields & {"statutory", "company", "sync_config", "work_week"}:
        current = load_holidays_data()
        statutory = body.statutory if "statutory" in fields else current["statutory"]
        company = body.company if "company" in fields else current["company"]
        sync_config = body.sync_config if "sync_config" in fields else current["sync_config"]
        work_week = body.work_week if "work_week" in fields else current["work_week"]
        result = save_holidays_structured(statutory, company, sync_config=sync_config, work_week=work_week)
    elif "holidays" in fields:
        save_holidays(body.holidays)
        result = load_holidays_data()
    else:
        raise AppError(
            400,
            "INVALID_HOLIDAYS",
            "Provide 'holidays' or one of 'statutory'/'company'/'sync_config'",
        )
    with DB_LOCK, get_connection() as conn:
        record_audit_log(
            conn,
            admin,
            request,
            "update_holidays",
            target_name=f"{len(result.get('holidays', []))} days",
        )
        conn.commit()
    return result


async def _read_upload_limited(upload: StarletteUploadFile, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await upload.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            limit_label = (
                f"{max_bytes // (1024 * 1024)} MB" if max_bytes >= 1024 * 1024 else f"{max_bytes} bytes"
            )
            raise AppError(413, "PAYLOAD_TOO_LARGE", f"Uploaded file exceeds limit ({limit_label})")
        chunks.append(chunk)
    return b"".join(chunks)


async def _read_body_limited(request: Request, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            limit_label = (
                f"{max_bytes // (1024 * 1024)} MB" if max_bytes >= 1024 * 1024 else f"{max_bytes} bytes"
            )
            raise AppError(413, "PAYLOAD_TOO_LARGE", f"Request body exceeds limit ({limit_label})")
        chunks.append(chunk)
    return b"".join(chunks)


@router.post("/holidays/import-csv")
async def import_holidays_from_csv(
    request: Request,
    target: str | None = Query(default=None),
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    content_type = (request.headers.get("content-type") or "").lower()
    resolved_target = target or "auto"

    if content_type.startswith("multipart/form-data"):
        form = await request.form()
        upload = form.get("file")
        if not isinstance(upload, StarletteUploadFile):
            raise AppError(400, "INVALID_CSV", "Missing CSV file in multipart form")
        form_target = form.get("target")
        if isinstance(form_target, str) and form_target.strip():
            resolved_target = form_target.strip()
        raw_bytes = await _read_upload_limited(upload, MAX_CSV_UPLOAD_BYTES)
        csv_input: bytes | str = raw_bytes
    else:
        raw_body = await _read_body_limited(request, MAX_CSV_UPLOAD_BYTES)
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AppError(400, "INVALID_CSV", f"Invalid JSON request body: {exc}") from exc

        if not isinstance(parsed, dict) or not isinstance(parsed.get("csv_text"), str):
            raise AppError(400, "INVALID_CSV", "Request JSON must include string field 'csv_text'")
        if isinstance(parsed.get("target"), str) and parsed["target"].strip():
            resolved_target = parsed["target"].strip()
        csv_input = parsed["csv_text"]

    def _apply_csv() -> dict[str, Any]:
        res = import_holidays_csv(csv_input, target=resolved_target)
        with DB_LOCK, get_connection() as conn:
            record_audit_log(
                conn,
                admin,
                request,
                "import_holidays_csv",
                target_name=resolved_target,
                detail={"imported": res.get("imported_count", 0)},
            )
            conn.commit()
        return res

    return await asyncio.to_thread(_apply_csv)


@router.post("/holidays/sync")
@router.post("/holidays/sync-google")  # former path, kept for existing clients
def sync_holidays_google(
    request: Request,
    body: GoogleHolidaysSyncRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    sent = body.model_fields_set if body is not None else set()
    extras = body.extra_observances if (body is not None and "extra_observances" in sent) else None
    source = (
        {key: getattr(body, key) for key in ("ical_preset", "ical_url", "public_categories") if key in sent}
        if body is not None
        else None
    )
    result = sync_ical_holidays(extra_observances=extras, source=source)
    result["feed_presets"] = list(HOLIDAY_FEED_PRESETS)
    with DB_LOCK, get_connection() as conn:
        record_audit_log(
            conn,
            admin,
            request,
            "sync_holidays_google",
            target_name=f"{len(result.get('holidays', []))} days",
        )
        conn.commit()
    return result


@router.get("/admin/audit-logs")
def list_audit_logs(
    limit: int = Query(default=100, ge=1, le=500),
    _admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    with get_connection() as conn:
        rows = conn.execute(
            """
            SELECT id, user_id, username, action, target_id, target_name, ip_address, detail_json, created_at
            FROM audit_logs
            ORDER BY id DESC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
        return {"logs": [row_to_audit_log(r) for r in rows]}
