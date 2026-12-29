from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import sqlite3
import tempfile
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from backend.core.board_fields import (
    FIELD_TYPES,
    MAX_SELECT_OPTIONS,
    BoardFields,
    clean_options,
    share_task_fields,
)
from backend.core.config import (
    get_backup_retention_days,
    get_backups_dir,
    get_data_dir,
    get_db_path,
    get_session_ttl_days,
    get_tz,
    now_iso_in_tz,
    today_in_tz,
)
from backend.core.db import (
    DB_LOCK,
    DEFAULT_BOARD_ID,
    DEFAULT_BOARD_NAME,
    MAX_BOARD_NAME_LEN,
    MAX_BOARDS,
    SchemaVersionError,
    assert_schema_not_newer,
    ensure_db_ready,
    ensure_default_notification_channel,
    get_board_rev,
    get_connection,
    mark_db_uninitialized,
    merge_type_naming,
    replace_dependencies,
    row_to_audit_log,
    row_to_notification_channel,
    row_to_task_type,
    run_migrations,
    sync_parent_progress,
)
from backend.core.errors import AppError
from backend.domain.holidays import (
    ensure_holidays_file,
    load_holidays_data,
    parse_raw_holidays_file,
    save_holidays,
    save_holidays_structured,
)
from backend.domain.scheduler import parse_date, validate_duration

_FIELD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_ROLLING_DB_RE = re.compile(r"^wbs-(\d{4}-\d{2}-\d{2})\.db$")
_ROLLING_HOL_RE = re.compile(r"^holidays-(\d{4}-\d{2}-\d{2})\.json$")
_PRE_RESTORE_RE = re.compile(r"^pre-restore-(\d{4})(\d{2})(\d{2})-\d{6}-[0-9a-f]+(?:\.db|-holidays\.json)$")
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_REQUIRED_TABLES = {"users", "task_types", "tasks", "snapshots"}
_PRE_RESTORE_KEEP_MIN = 5


def _restored_email(value: Any) -> str:
    """An address from a backup file, or '' when it is not one (a backup can be edited by hand)."""
    from backend.domain.schemas import normalize_email

    try:
        return normalize_email(value if isinstance(value, str) else "")
    except AppError:
        return ""


def backup_sqlite_to_path(src_db: Path, dst_db: Path, *, scrub_sessions: bool = True) -> Path:
    dst_db.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".backup-", suffix=".db.tmp", dir=str(dst_db.parent))
    os.close(fd)
    try:
        src_conn = sqlite3.connect(str(src_db), timeout=30.0)
        try:
            dst_conn = sqlite3.connect(tmp_name, timeout=30.0)
            try:
                src_conn.backup(dst_conn)
                if scrub_sessions:
                    has_sessions = dst_conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'"
                    ).fetchone()
                    if has_sessions is not None:
                        dst_conn.execute("DELETE FROM sessions")
                        dst_conn.commit()
            finally:
                dst_conn.close()
        finally:
            src_conn.close()
        os.replace(tmp_name, dst_db)
        return dst_db
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _atomic_copy_file(src: Path, dst: Path) -> Path:
    dst.parent.mkdir(parents=True, exist_ok=True)
    data = src.read_bytes()
    fd, tmp_name = tempfile.mkstemp(prefix=".backup-", suffix=".tmp", dir=str(dst.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, dst)
        return dst
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def prune_rolling_backups(reference_date: date | None = None) -> list[str]:
    backups_dir = get_backups_dir()
    if not backups_dir.exists():
        return []
    retention_days = get_backup_retention_days()
    cutoff = (reference_date or today_in_tz()) - timedelta(days=retention_days)
    pruned: list[str] = []
    pre_restore_entries: list[tuple[date, str, Path]] = []
    for entry in backups_dir.iterdir():
        if not entry.is_file():
            continue
        m = _ROLLING_DB_RE.match(entry.name) or _ROLLING_HOL_RE.match(entry.name)
        if m:
            try:
                file_date = date.fromisoformat(m.group(1))
            except ValueError:
                continue
            if file_date < cutoff:
                try:
                    entry.unlink()
                    pruned.append(entry.name)
                except OSError:
                    pass
            continue
        mp = _PRE_RESTORE_RE.match(entry.name)
        if mp:
            try:
                p_date = date(int(mp.group(1)), int(mp.group(2)), int(mp.group(3)))
                pre_restore_entries.append((p_date, entry.name, entry))
            except ValueError:
                continue

    # Prune old pre-restore safety backups beyond retention window while keeping the newest N pairs
    pre_restore_entries.sort(key=lambda item: item[1], reverse=True)
    keep_files = _PRE_RESTORE_KEEP_MIN * 2
    for p_date, name, path in pre_restore_entries[keep_files:]:
        if p_date < cutoff:
            try:
                path.unlink()
                pruned.append(name)
            except OSError:
                pass
    return pruned


def run_rolling_backup(backup_date: date | None = None) -> dict[str, Any]:
    ensure_db_ready()
    target_date = backup_date or today_in_tz()
    date_str = target_date.isoformat()
    backups_dir = get_backups_dir()
    backups_dir.mkdir(parents=True, exist_ok=True)

    db_target = backups_dir / f"wbs-{date_str}.db"
    hol_target = backups_dir / f"holidays-{date_str}.json"

    with DB_LOCK:
        backup_sqlite_to_path(get_db_path(), db_target)
        hol_src = ensure_holidays_file()
        _atomic_copy_file(hol_src, hol_target)
        pruned = prune_rolling_backups(target_date)

    st = db_target.stat()
    created_at = datetime.fromtimestamp(st.st_mtime, tz=get_tz()).isoformat(timespec="seconds")
    return {
        "filename": db_target.name,
        "holidays_filename": hol_target.name,
        "size_bytes": st.st_size,
        "created_at": created_at,
        "kind": "db",
        "pruned": pruned,
    }


def create_pre_restore_backup() -> tuple[str, str]:
    ensure_db_ready()
    backups_dir = get_backups_dir()
    backups_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(get_tz()).strftime("%Y%m%d-%H%M%S")
    suffix = secrets.token_hex(2)
    db_name = f"pre-restore-{ts}-{suffix}.db"
    hol_name = f"pre-restore-{ts}-{suffix}-holidays.json"
    backup_sqlite_to_path(get_db_path(), backups_dir / db_name)
    hol_src = ensure_holidays_file()
    _atomic_copy_file(hol_src, backups_dir / hol_name)
    return db_name, hol_name


def list_backups() -> list[dict[str, Any]]:
    ensure_db_ready()
    backups_dir = get_backups_dir()
    if not backups_dir.exists():
        return []
    tz = get_tz()
    entries: list[tuple[float, str, dict[str, Any]]] = []
    for p in backups_dir.iterdir():
        if not p.is_file() or p.name.startswith("."):
            continue
        st = p.stat()
        lower = p.name.lower()
        if lower.endswith(".db"):
            kind = "db"
        elif "holidays" in lower and lower.endswith(".json"):
            kind = "holidays"
        elif lower.endswith(".json"):
            kind = "json"
        else:
            kind = "other"
        entries.append(
            (
                st.st_mtime,
                p.name,
                {
                    "filename": p.name,
                    "size_bytes": st.st_size,
                    "created_at": datetime.fromtimestamp(st.st_mtime, tz=tz).isoformat(timespec="seconds"),
                    "kind": kind,
                },
            )
        )
    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in entries]


def resolve_backup_file(filename: str) -> Path:
    if (
        not filename
        or "/" in filename
        or "\\" in filename
        or ".." in filename
        or Path(filename).name != filename
        or not _SAFE_FILENAME_RE.match(filename)
    ):
        raise AppError(400, "INVALID_BACKUP", "Invalid backup filename")

    backups_dir = get_backups_dir().resolve()
    target = (backups_dir / filename).resolve()
    if target.parent != backups_dir:
        raise AppError(400, "INVALID_BACKUP", "Invalid backup path")
    if not target.is_file():
        raise AppError(404, "NOT_FOUND", "Backup file not found")
    return target


def create_temp_db_snapshot() -> Path:
    ensure_db_ready()
    data_dir = get_data_dir()
    data_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".export-", suffix=".db", dir=str(data_dir))
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with DB_LOCK:
            backup_sqlite_to_path(get_db_path(), tmp_path)
        return tmp_path
    except Exception:
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)
        raise


def export_full_json() -> dict[str, Any]:
    ensure_db_ready()
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN")
        hol_data = load_holidays_data()
        board_rev = get_board_rev(conn, DEFAULT_BOARD_ID)
        boards = [
            {
                "id": int(r["id"]),
                "name": r["name"],
                "rev": int(r["rev"]),
                "sort_order": int(r["sort_order"]),
                "archived_at": r["archived_at"],
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in conn.execute("SELECT * FROM boards ORDER BY id ASC").fetchall()
        ]
        users = [
            {
                "id": int(r["id"]),
                "username": r["username"],
                "display_name": r["display_name"],
                "password_hash": r["password_hash"],
                "role": r["role"],
                "color": r["color"],
                "chat_handle": r["chat_handle"] or "",
                "email": r["email"] or "",
                "must_change_password": bool(r["must_change_password"]),
                "created_at": r["created_at"],
            }
            for r in conn.execute(
                """
                SELECT id, username, display_name, password_hash, role, color, chat_handle, email,
                       must_change_password, created_at
                FROM users
                ORDER BY id ASC
                """
            ).fetchall()
        ]
        task_types = [
            {
                "id": int(r["id"]),
                "name": r["name"],
                "names": row_to_task_type(r)["names"],
                "color": r["color"],
                "sort_order": int(r["sort_order"]),
            }
            for r in conn.execute(
                """
                SELECT id, name, names_json, color, sort_order
                FROM task_types
                ORDER BY sort_order ASC, id ASC
                """
            ).fetchall()
        ]
        tasks = [
            {
                "id": r["id"],
                "board_id": int(r["board_id"]),
                "kind": r["kind"],
                "parent_id": r["parent_id"],
                "name": r["name"],
                "type_id": int(r["type_id"]) if r["type_id"] is not None else None,
                "owner_id": int(r["owner_id"]),
                "status": r["status"],
                "progress": int(r["progress"]) if r["progress"] is not None else 0,
                "is_milestone": bool(r["is_milestone"]) if r["is_milestone"] is not None else False,
                "note": r["note"],
                "start_date": r["start_date"],
                "duration_days": int(r["duration_days"]),
                "row_index": int(r["row_index"]),
                "lane_index": int(r["lane_index"]),
                "lanes": int(r["lanes"]),
                "archived_at": r["archived_at"],
                "archive_batch_id": r["archive_batch_id"],
                "recurring_rule_id": r["recurring_rule_id"],
                "occurrence_date": r["occurrence_date"],
                "reminder_enabled": bool(r["reminder_enabled"]),
                "reminder_note": r["reminder_note"] or "",
                "custom_fields": json.loads(r["custom_fields_json"]) if r["custom_fields_json"] else [],
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in conn.execute(
                """
                SELECT id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
                       start_date, duration_days, row_index, lane_index, lanes,
                       archived_at, archive_batch_id, recurring_rule_id, occurrence_date,
                       reminder_enabled, reminder_note, custom_fields_json,
                       created_at, updated_at, board_id
                FROM tasks
                ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, row_index ASC, lane_index ASC, id ASC
                """
            ).fetchall()
        ]
        # Tasks are written with self-contained fields, so the file reads the same as before
        # fields were shared; `board_fields` adds each board's own list (order, unused fields).
        fields_by_board: dict[int, BoardFields] = {}
        for t in tasks:
            bid = t["board_id"]
            if not isinstance(bid, int):
                continue
            if bid not in fields_by_board:
                fields_by_board[bid] = BoardFields(conn, bid)
            stored = t["custom_fields"] if isinstance(t["custom_fields"], list) else []
            t["custom_fields"] = fields_by_board[bid].hydrate(stored)
        board_fields = [
            {
                "id": r["id"],
                "board_id": int(r["board_id"]),
                "label": r["label"],
                "type": r["type"],
                "options": json.loads(r["options_json"]) if r["options_json"] else [],
                "position": int(r["position"]),
            }
            for r in conn.execute(
                "SELECT id, board_id, label, type, options_json, position FROM board_fields "
                "ORDER BY board_id ASC, position ASC, id ASC"
            ).fetchall()
        ]
        snapshots = [
            {
                "id": int(r["id"]),
                "board_id": int(r["board_id"]),
                "created_at": r["created_at"],
                "snapshot_date": r["snapshot_date"],
                "created_by": int(r["created_by"]) if r["created_by"] is not None else None,
                "created_by_name": r["created_by_name"],
                "memo": r["memo"],
                "kind": r["kind"] or "manual",
                "payload": json.loads(r["payload_json"]),
            }
            for r in conn.execute(
                """
                SELECT id, board_id, created_at, snapshot_date, created_by, created_by_name, memo, kind,
                       payload_json
                FROM snapshots
                ORDER BY id ASC
                """
            ).fetchall()
        ]
        task_dependencies = [
            {
                "board_id": int(r["board_id"]),
                "predecessor_id": str(r["predecessor_id"]),
                "successor_id": str(r["successor_id"]),
                "lag_days": int(r["lag_days"]),
            }
            for r in conn.execute("SELECT * FROM task_dependencies ORDER BY id ASC").fetchall()
        ]
        recurring_rules = [
            {
                "id": r["id"],
                "board_id": int(r["board_id"]),
                "name": r["name"],
                "parent_id": r["parent_id"],
                "type_id": int(r["type_id"]) if r["type_id"] is not None else None,
                "owner_id": int(r["owner_id"]),
                "duration_days": int(r["duration_days"]),
                "note": r["note"],
                "cron_expr": r["cron_expr"],
                "horizon_days": int(r["horizon_days"]),
                "enabled": bool(r["enabled"]),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in conn.execute("SELECT * FROM recurring_rules ORDER BY created_at ASC, id ASC").fetchall()
        ]
        task_templates = [
            {
                "id": r["id"],
                "name": r["name"],
                "group_name": r["group_name"],
                "group_duration_days": int(r["group_duration_days"]),
                "default_owner_id": int(r["default_owner_id"]) if r["default_owner_id"] is not None else None,
                "note": r["note"],
                "group_reminder_enabled": bool(r["group_reminder_enabled"]),
                "group_reminder_note": r["group_reminder_note"] or "",
                "group_custom_fields": (
                    json.loads(r["group_custom_fields_json"]) if r["group_custom_fields_json"] else []
                ),
                "children": json.loads(r["children_json"]),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in conn.execute("SELECT * FROM task_templates ORDER BY created_at ASC, id ASC").fetchall()
        ]
        notification_channels = [
            row_to_notification_channel(r)
            for r in conn.execute("SELECT * FROM notification_channels ORDER BY id ASC").fetchall()
        ]
        audit_logs = [
            row_to_audit_log(r) for r in conn.execute("SELECT * FROM audit_logs ORDER BY id ASC").fetchall()
        ]

    return {
        # v3: `boards`, and `board_id` on tasks / snapshots / recurring rules. `meta.board_rev`
        # stays as the default board's revision for anything still reading the v2 field.
        "format_version": 3,
        "exported_at": now_iso_in_tz(),
        "meta": {"board_rev": board_rev},
        "boards": boards,
        "users": users,
        "task_types": task_types,
        "tasks": tasks,
        "board_fields": board_fields,
        "snapshots": snapshots,
        "recurring_rules": recurring_rules,
        "task_dependencies": task_dependencies,
        "task_templates": task_templates,
        "notification_channels": notification_channels,
        "audit_logs": audit_logs,
        "holidays": hol_data["holidays"],
        "special_workdays": hol_data["special_workdays"],
        "holidays_structured": {
            "sync_config": hol_data["sync_config"],
            "statutory": hol_data["statutory"],
            "company": hol_data["company"],
            "work_week": hol_data["work_week"],
        },
    }


def _preserve_admin_session(
    conn: sqlite3.Connection,
    session_token: str | None,
    current_user: dict[str, Any] | None,
) -> None:
    if not session_token or not current_user:
        return
    row = conn.execute(
        "SELECT id FROM users WHERE id = ? AND role = 'admin'",
        (current_user["id"],),
    ).fetchone()
    if row is None:
        row = conn.execute(
            "SELECT id FROM users WHERE username = ? AND role = 'admin'",
            (current_user["username"],),
        ).fetchone()
    if row is None:
        return
    admin_id = int(row[0])
    now = datetime.now(UTC)
    expires = now + timedelta(days=get_session_ttl_days())
    conn.execute(
        "INSERT OR REPLACE INTO sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (
            session_token,
            admin_id,
            expires.isoformat(timespec="seconds"),
            now.isoformat(timespec="seconds"),
        ),
    )


def restore_db_bytes(
    data: bytes,
    *,
    session_token: str | None = None,
    current_user: dict[str, Any] | None = None,
) -> None:
    if not data or len(data) < 16 or not data.startswith(b"SQLite format 3\x00"):
        raise AppError(400, "INVALID_BACKUP", "Uploaded file is not a valid SQLite database")

    ensure_db_ready()
    data_dir = get_data_dir()
    fd, tmp_name = tempfile.mkstemp(prefix=".restore-", suffix=".db", dir=str(data_dir))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()

        # Validate SQLite integrity and required schema before replacing live DB
        try:
            check_conn = sqlite3.connect(str(tmp_path), timeout=10.0)
            try:
                integrity = check_conn.execute("PRAGMA integrity_check").fetchone()
                if not integrity or integrity[0] != "ok":
                    raise AppError(400, "INVALID_BACKUP", "SQLite integrity check failed")
                tables = {
                    r[0]
                    for r in check_conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    ).fetchall()
                }
                if not _REQUIRED_TABLES.issubset(tables):
                    raise AppError(400, "INVALID_BACKUP", "SQLite backup is missing required tables")
                admin_cnt = check_conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin'").fetchone()[
                    0
                ]
                if admin_cnt < 1:
                    raise AppError(400, "INVALID_BACKUP", "Backup must contain at least one admin user")
                try:
                    # A backup from a newer release must be refused before it replaces the live DB.
                    assert_schema_not_newer(check_conn)
                except SchemaVersionError as exc:
                    raise AppError(400, "INVALID_BACKUP", str(exc)) from exc
            finally:
                check_conn.close()
        except sqlite3.DatabaseError as exc:
            raise AppError(400, "INVALID_BACKUP", f"Corrupted SQLite database: {exc}") from exc

        with DB_LOCK:
            create_pre_restore_backup()
            src_conn = sqlite3.connect(str(tmp_path), timeout=30.0)
            try:
                dst_conn = sqlite3.connect(str(get_db_path()), timeout=30.0)
                try:
                    src_conn.backup(dst_conn)
                    dst_conn.execute("PRAGMA journal_mode = WAL")
                    dst_conn.execute("PRAGMA foreign_keys = ON")
                    run_migrations(dst_conn)
                    sync_parent_progress(dst_conn)
                    # A copy can predate a revoke: every share link ends with a restore, as it
                    # does for a JSON restore, and has to be handed out again on purpose.
                    dst_conn.execute(
                        "UPDATE share_links SET revoked_at = ? WHERE revoked_at IS NULL", (now_iso_in_tz(),)
                    )
                    _preserve_admin_session(dst_conn, session_token, current_user)
                    dst_conn.commit()
                    dst_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                finally:
                    dst_conn.close()
            finally:
                src_conn.close()
            mark_db_uninitialized()
            ensure_db_ready()
    finally:
        with contextlib.suppress(OSError):
            tmp_path.unlink(missing_ok=True)


def _validate_json_backup(
    payload: Any,
) -> tuple[
    list[dict],
    list[dict],
    list[dict],
    list[dict],
    list[dict],
    list[dict],
    list[dict] | None,
    list[dict],
    dict[str, Any],
    list[dict],
]:
    if not isinstance(payload, dict):
        raise AppError(400, "INVALID_BACKUP", "Backup JSON must be an object")
    fmt_ver = payload.get("format_version")
    if fmt_ver not in (1, 2, 3):
        raise AppError(400, "INVALID_BACKUP", "Unsupported or missing format_version")

    for key in ("users", "task_types", "tasks", "snapshots"):
        if not isinstance(payload.get(key), list):
            raise AppError(400, "INVALID_BACKUP", f"Missing or invalid list field: {key}")

    if "holidays" not in payload and "holidays_structured" not in payload:
        raise AppError(400, "INVALID_BACKUP", "Missing holidays field in backup")

    users = payload["users"]
    if not users:
        raise AppError(400, "INVALID_BACKUP", "Backup must include at least one user")

    admin_count = 0
    for u in users:
        if not isinstance(u, dict):
            raise AppError(400, "INVALID_BACKUP", "Invalid user entry in backup")
        for req in ("id", "username", "display_name", "password_hash", "role", "color"):
            if req not in u or u[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"User missing field: {req}")
        if u["role"] not in ("admin", "user"):
            raise AppError(400, "INVALID_BACKUP", f"Invalid user role: {u['role']}")
        if u["role"] == "admin":
            admin_count += 1
    if admin_count < 1:
        raise AppError(400, "INVALID_BACKUP", "Backup must contain at least one admin user")

    task_types = payload["task_types"]
    for tt in task_types:
        if not isinstance(tt, dict):
            raise AppError(400, "INVALID_BACKUP", "Invalid task_type entry in backup")
        for req in ("id", "color", "sort_order"):
            if req not in tt or tt[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"TaskType missing field: {req}")
        # v3 carries `name` (+ optional `names`); v1 / v2 carry `name_ja` and `name_zh`.
        if "names" in tt and tt["names"] is not None and not isinstance(tt["names"], dict):
            raise AppError(400, "INVALID_BACKUP", "TaskType names must be an object")
        if not merge_type_naming(tt.get("name"), tt.get("names"), tt.get("name_ja"), tt.get("name_zh"))[0]:
            raise AppError(400, "INVALID_BACKUP", "TaskType missing field: name")

    tasks = payload["tasks"]
    for t in tasks:
        if not isinstance(t, dict):
            raise AppError(400, "INVALID_BACKUP", "Invalid task entry in backup")
        for req in ("id", "kind", "name", "owner_id", "start_date", "duration_days"):
            if req not in t or t[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"Task missing field: {req}")
        if t["kind"] not in ("group", "task"):
            raise AppError(400, "INVALID_BACKUP", f"Invalid task kind: {t['kind']}")
        if t.get("status", "todo") not in ("todo", "in_progress", "done"):
            raise AppError(400, "INVALID_BACKUP", f"Invalid task status: {t.get('status')}")
        try:
            parse_date(t["start_date"])
            validate_duration(int(t["duration_days"]))
        except AppError as exc:
            raise AppError(400, "INVALID_BACKUP", f"Invalid task schedule in backup: {exc.detail}") from exc

    snapshots = payload["snapshots"]
    for s in snapshots:
        if not isinstance(s, dict):
            raise AppError(400, "INVALID_BACKUP", "Invalid snapshot entry in backup")
        for req in ("id", "created_at", "snapshot_date", "created_by_name", "memo"):
            if req not in s or s[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"Snapshot missing field: {req}")
        if "payload" not in s and "payload_json" not in s:
            raise AppError(400, "INVALID_BACKUP", "Snapshot missing payload")

    recurring_rules = payload.get("recurring_rules", [])
    if not isinstance(recurring_rules, list):
        raise AppError(400, "INVALID_BACKUP", "Invalid recurring_rules field")
    for rr in recurring_rules:
        if not isinstance(rr, dict):
            raise AppError(400, "INVALID_BACKUP", "Invalid recurring_rule entry")
        for req in ("id", "name", "owner_id", "duration_days", "cron_expr"):
            if req not in rr or rr[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"Recurring rule missing field: {req}")

    task_templates = payload.get("task_templates", [])
    if not isinstance(task_templates, list):
        raise AppError(400, "INVALID_BACKUP", "Invalid task_templates field")
    for tpl in task_templates:
        if not isinstance(tpl, dict):
            raise AppError(400, "INVALID_BACKUP", "Invalid task_template entry")
        for req in ("id", "name", "group_name", "group_duration_days"):
            if req not in tpl or tpl[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"Task template missing field: {req}")

    notification_channels: list[dict] | None = None
    if "notification_channels" in payload and payload["notification_channels"] is not None:
        raw_chs = payload["notification_channels"]
        if not isinstance(raw_chs, list):
            raise AppError(400, "INVALID_BACKUP", "Invalid notification_channels field")
        for ch in raw_chs:
            if not isinstance(ch, dict):
                raise AppError(400, "INVALID_BACKUP", "Invalid notification_channel entry")
            for req in ("id", "plugin_type", "name"):
                if req not in ch or ch[req] is None:
                    raise AppError(400, "INVALID_BACKUP", f"Notification channel missing field: {req}")
        notification_channels = raw_chs

    raw_audit = payload.get("audit_logs")
    audit_logs: list[dict] = []
    if raw_audit is not None:
        if not isinstance(raw_audit, list):
            raise AppError(400, "INVALID_BACKUP", "Invalid audit_logs field")
        for lg in raw_audit:
            if not isinstance(lg, dict):
                raise AppError(400, "INVALID_BACKUP", "Invalid audit_log entry")
            if not lg.get("action") or not lg.get("username"):
                raise AppError(400, "INVALID_BACKUP", "Audit log entry missing required fields")
        audit_logs = raw_audit

    raw_hol = (
        payload.get("holidays_structured")
        if payload.get("holidays_structured") is not None
        else payload.get("holidays")
    )
    try:
        hol_parsed = parse_raw_holidays_file(raw_hol)
    except AppError as exc:
        raise AppError(400, "INVALID_BACKUP", exc.detail) from exc

    board_rev = 1
    meta = payload.get("meta")
    if isinstance(meta, dict) and meta.get("board_rev") is not None:
        try:
            board_rev = max(1, int(meta["board_rev"]))
        except (TypeError, ValueError):
            board_rev = 1

    # Boards: v3 lists them; an older backup is one board, restored as the default board.
    stamp = now_iso_in_tz()
    if fmt_ver == 3:
        raw_boards = payload.get("boards")
        if not isinstance(raw_boards, list) or not raw_boards or len(raw_boards) > MAX_BOARDS:
            raise AppError(400, "INVALID_BACKUP", "Missing or invalid list field: boards")
        boards: list[dict] = []
        for b in raw_boards:
            if not isinstance(b, dict):
                raise AppError(400, "INVALID_BACKUP", "Invalid board entry in backup")
            bid, name = b.get("id"), b.get("name")
            if isinstance(bid, bool) or not isinstance(bid, int) or bid < 1:
                raise AppError(400, "INVALID_BACKUP", "Board missing a valid id")
            if not isinstance(name, str) or not name.strip() or len(name) > MAX_BOARD_NAME_LEN:
                raise AppError(400, "INVALID_BACKUP", "Board missing a valid name")
            try:
                rev = max(1, int(b.get("rev") or 1))
                sort_order = int(b.get("sort_order") or 0)
            except (TypeError, ValueError) as exc:
                raise AppError(400, "INVALID_BACKUP", "Invalid board revision or order") from exc
            boards.append(
                {
                    "id": bid,
                    "name": name.strip(),
                    "rev": rev,
                    "sort_order": sort_order,
                    "archived_at": b.get("archived_at") if isinstance(b.get("archived_at"), str) else None,
                    "created_at": str(b.get("created_at") or stamp),
                    "updated_at": str(b.get("updated_at") or stamp),
                }
            )
        board_ids = {b["id"] for b in boards}
        if len(board_ids) != len(boards):
            raise AppError(400, "INVALID_BACKUP", "Duplicate board id in backup")
        default_board = next((b for b in boards if b["id"] == DEFAULT_BOARD_ID), None)
        if default_board is None or default_board["archived_at"] is not None:
            raise AppError(400, "INVALID_BACKUP", "Backup must contain an active default board")
    else:
        boards = [
            {
                "id": DEFAULT_BOARD_ID,
                "name": DEFAULT_BOARD_NAME,
                "rev": board_rev,
                "sort_order": 0,
                "archived_at": None,
                "created_at": stamp,
                "updated_at": stamp,
            }
        ]
        board_ids = {DEFAULT_BOARD_ID}
    for label, items in (("Task", tasks), ("Snapshot", snapshots), ("Recurring rule", recurring_rules)):
        for item in items:
            bid = item.get("board_id", DEFAULT_BOARD_ID)
            if isinstance(bid, bool) or not isinstance(bid, int) or bid not in board_ids:
                raise AppError(400, "INVALID_BACKUP", f"{label} belongs to an unknown board")
    board_of_task = {str(t["id"]): t.get("board_id", DEFAULT_BOARD_ID) for t in tasks}
    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None and board_of_task.get(str(pid), t.get("board_id", DEFAULT_BOARD_ID)) != t.get(
            "board_id", DEFAULT_BOARD_ID
        ):
            raise AppError(400, "INVALID_BACKUP", "A child task is on a different board than its parent")

    return (
        users,
        task_types,
        tasks,
        snapshots,
        recurring_rules,
        task_templates,
        notification_channels,
        audit_logs,
        hol_parsed,
        boards,
    )


def restore_json_payload(
    payload: Any,
    *,
    session_token: str | None = None,
    current_user: dict[str, Any] | None = None,
) -> None:
    (
        users,
        task_types,
        tasks,
        snapshots,
        recurring_rules,
        task_templates,
        notification_channels,
        audit_logs,
        hol_parsed,
        boards,
    ) = _validate_json_backup(payload)
    ensure_db_ready()
    now_iso = now_iso_in_tz()

    with DB_LOCK:
        create_pre_restore_backup()
        with get_connection() as conn:
            conn.execute("PRAGMA foreign_keys = OFF")
            try:
                conn.execute("BEGIN IMMEDIATE")
                # Never reuse a revision number: a browser still holding a pre-restore board (and
                # its undo history) must get a conflict, not a match with the restored one.
                live_revs = {int(r[0]): int(r[1]) for r in conn.execute("SELECT id, rev FROM boards")}
                conn.execute("DELETE FROM boards")
                for b in boards:
                    conn.execute(
                        """
                        INSERT INTO boards (id, name, rev, sort_order, archived_at, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            b["id"],
                            b["name"],
                            max(b["rev"], live_revs.get(b["id"], 0)) + 1,
                            b["sort_order"],
                            b["archived_at"],
                            b["created_at"],
                            b["updated_at"],
                        ),
                    )
                conn.execute("DELETE FROM audit_logs")
                conn.execute("DELETE FROM task_templates")
                conn.execute("DELETE FROM recurring_rules")
                conn.execute("DELETE FROM snapshots")
                conn.execute("DELETE FROM task_dependencies")
                conn.execute("DELETE FROM tasks")
                conn.execute("DELETE FROM board_fields")
                conn.execute("DELETE FROM task_types")
                conn.execute("DELETE FROM sessions")
                # Share links point at boards and users of the replaced data: none survive.
                conn.execute("DELETE FROM share_links")
                conn.execute("DELETE FROM users")

                for u in users:
                    conn.execute(
                        """
                        INSERT INTO users (
                            id, username, display_name, password_hash, role, color, chat_handle,
                            email, must_change_password, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            int(u["id"]),
                            str(u["username"]),
                            str(u["display_name"]),
                            str(u["password_hash"]),
                            str(u["role"]),
                            str(u["color"]),
                            str(u.get("chat_handle") or "").strip().lstrip("@"),
                            _restored_email(u.get("email")),
                            1 if u.get("must_change_password") is True else 0,
                            str(u.get("created_at") or now_iso),
                        ),
                    )

                for tt in task_types:
                    tt_name, tt_names = merge_type_naming(
                        tt.get("name"), tt.get("names"), tt.get("name_ja"), tt.get("name_zh")
                    )
                    conn.execute(
                        """
                        INSERT INTO task_types (id, name, names_json, color, sort_order)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (
                            int(tt["id"]),
                            tt_name,
                            json.dumps(tt_names, ensure_ascii=False),
                            str(tt["color"]),
                            int(tt["sort_order"]),
                        ),
                    )

                ordered_tasks = sorted(tasks, key=lambda x: 0 if x.get("parent_id") is None else 1)
                for t in ordered_tasks:
                    cf_json = (
                        t["custom_fields_json"]
                        if isinstance(t.get("custom_fields_json"), str)
                        else json.dumps(t.get("custom_fields") or [], ensure_ascii=False)
                    )
                    status_val = str(t.get("status") or "todo")
                    raw_prog = t.get("progress")
                    if raw_prog is None:
                        prog_val = 100 if status_val == "done" else 0
                    else:
                        prog_val = max(0, min(100, int(raw_prog)))
                    is_ms = 1 if (bool(t.get("is_milestone", False)) and str(t["kind"]) != "group") else 0
                    conn.execute(
                        """
                        INSERT INTO tasks (
                            id, kind, parent_id, name, type_id, owner_id, status, progress,
                            is_milestone, note, start_date, duration_days, row_index, lane_index, lanes,
                            archived_at, archive_batch_id, recurring_rule_id, occurrence_date,
                            reminder_enabled, reminder_note, custom_fields_json,
                            created_at, updated_at, board_id
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(t["id"]),
                            str(t["kind"]),
                            t.get("parent_id"),
                            str(t["name"]),
                            int(t["type_id"]) if t.get("type_id") is not None else None,
                            int(t["owner_id"]),
                            status_val,
                            prog_val,
                            is_ms,
                            str(t.get("note") or ""),
                            str(t["start_date"]),
                            int(t["duration_days"]),
                            int(t.get("row_index", 0)),
                            int(t.get("lane_index", 0)),
                            int(t.get("lanes", 1)),
                            t.get("archived_at"),
                            t.get("archive_batch_id"),
                            t.get("recurring_rule_id"),
                            t.get("occurrence_date"),
                            1 if t.get("reminder_enabled", True) else 0,
                            str(t.get("reminder_note") or ""),
                            cf_json,
                            str(t.get("created_at") or now_iso),
                            str(t.get("updated_at") or now_iso),
                            int(t.get("board_id", DEFAULT_BOARD_ID)),
                        ),
                    )

                for s in snapshots:
                    pjson = (
                        s["payload_json"]
                        if isinstance(s.get("payload_json"), str)
                        else json.dumps(s["payload"], ensure_ascii=False)
                    )
                    conn.execute(
                        """
                        INSERT INTO snapshots (
                            board_id, id, created_at, snapshot_date, created_by, created_by_name, memo, kind,
                            payload_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            int(s.get("board_id", DEFAULT_BOARD_ID)),
                            int(s["id"]),
                            str(s["created_at"]),
                            str(s["snapshot_date"]),
                            int(s["created_by"]) if s.get("created_by") is not None else None,
                            str(s["created_by_name"]),
                            str(s["memo"]),
                            str(s.get("kind") or "manual"),
                            pjson,
                        ),
                    )

                for rr in recurring_rules:
                    conn.execute(
                        """
                        INSERT INTO recurring_rules (
                            board_id, id, name, parent_id, type_id, owner_id, duration_days, note,
                            cron_expr, horizon_days, enabled, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            int(rr.get("board_id", DEFAULT_BOARD_ID)),
                            str(rr["id"]),
                            str(rr["name"]),
                            rr.get("parent_id"),
                            int(rr["type_id"]) if rr.get("type_id") is not None else None,
                            int(rr["owner_id"]),
                            int(rr["duration_days"]),
                            str(rr.get("note") or ""),
                            str(rr["cron_expr"]),
                            int(rr.get("horizon_days", 90)),
                            1 if rr.get("enabled", True) else 0,
                            str(rr.get("created_at") or now_iso),
                            str(rr.get("updated_at") or now_iso),
                        ),
                    )

                # Links between tasks (absent in backups from before they existed).
                raw_deps = payload.get("task_dependencies") if isinstance(payload, dict) else None
                deps_by_board: dict[int, list[Any]] = {}
                for dep in raw_deps if isinstance(raw_deps, list) else []:
                    if isinstance(dep, dict):
                        bid = dep.get("board_id", DEFAULT_BOARD_ID)
                        if isinstance(bid, int) and not isinstance(bid, bool):
                            deps_by_board.setdefault(bid, []).append(dep)
                for bid, board_deps in deps_by_board.items():
                    replace_dependencies(conn, bid, board_deps, now_iso)

                for tpl in task_templates:
                    cjson = (
                        tpl["children_json"]
                        if isinstance(tpl.get("children_json"), str)
                        else json.dumps(tpl.get("children", []), ensure_ascii=False)
                    )
                    gcf_json = (
                        tpl["group_custom_fields_json"]
                        if isinstance(tpl.get("group_custom_fields_json"), str)
                        else json.dumps(tpl.get("group_custom_fields") or [], ensure_ascii=False)
                    )
                    conn.execute(
                        """
                        INSERT INTO task_templates (
                            id, name, group_name, group_duration_days, default_owner_id,
                            note, group_reminder_enabled, group_reminder_note, group_custom_fields_json,
                            children_json, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(tpl["id"]),
                            str(tpl["name"]),
                            str(tpl["group_name"]),
                            int(tpl["group_duration_days"]),
                            int(tpl["default_owner_id"]) if tpl.get("default_owner_id") is not None else None,
                            str(tpl.get("note") or ""),
                            1 if tpl.get("group_reminder_enabled", True) else 0,
                            str(tpl.get("group_reminder_note") or ""),
                            gcf_json,
                            cjson,
                            str(tpl.get("created_at") or now_iso),
                            str(tpl.get("updated_at") or now_iso),
                        ),
                    )

                if notification_channels is not None:
                    conn.execute("DELETE FROM notification_channels")
                    for ch in notification_channels:
                        cfg_json = (
                            ch["config_json"]
                            if isinstance(ch.get("config_json"), str)
                            else json.dumps(ch.get("config") or {}, ensure_ascii=False)
                        )
                        ev_json = (
                            ch["events_json"]
                            if isinstance(ch.get("events_json"), str)
                            else json.dumps(
                                ch.get("events") or ["end_today", "before_end", "overdue"],
                                ensure_ascii=False,
                            )
                        )
                        conn.execute(
                            """
                            INSERT INTO notification_channels (
                                id, plugin_type, name, enabled, config_json, schedule_time,
                                days_before_end, events_json, template_text, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                str(ch["id"]),
                                str(ch["plugin_type"]),
                                str(ch["name"]),
                                1 if ch.get("enabled", False) else 0,
                                cfg_json,
                                str(ch.get("schedule_time") or "09:00"),
                                int(ch.get("days_before_end", 1)),
                                ev_json,
                                str(ch.get("template_text") or ""),
                                str(ch.get("updated_at") or now_iso),
                            ),
                        )
                    ensure_default_notification_channel(conn)

                # Channels (restored or kept) must not stay bound to boards the restore removed:
                # a channel bound only to missing boards would silently stop sending.
                restored_board_ids = {b["id"] for b in boards}
                for ch_row in conn.execute("SELECT id, config_json FROM notification_channels").fetchall():
                    try:
                        ch_cfg = json.loads(ch_row["config_json"] or "{}")
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(ch_cfg, dict) or "board_ids" not in ch_cfg:
                        continue
                    raw_ids = ch_cfg["board_ids"] if isinstance(ch_cfg["board_ids"], list) else []
                    kept_ids = [
                        i
                        for i in raw_ids
                        if isinstance(i, int) and not isinstance(i, bool) and i in restored_board_ids
                    ]
                    if kept_ids != ch_cfg["board_ids"]:
                        ch_cfg["board_ids"] = kept_ids
                        conn.execute(
                            "UPDATE notification_channels SET config_json = ? WHERE id = ?",
                            (json.dumps(ch_cfg, ensure_ascii=False), ch_row["id"]),
                        )

                sync_parent_progress(conn)

                # Each board's fields first, then the tasks' fields are fitted to them. A backup
                # from before fields were shared has no list: the tasks' own fields make it.
                raw_fields = payload.get("board_fields") if isinstance(payload, dict) else None
                seen_field_ids: set[str] = set()
                seen_field_labels: set[tuple[int, str]] = set()
                for bf in raw_fields if isinstance(raw_fields, list) else []:
                    if not isinstance(bf, dict):
                        continue
                    fid, bid, label, ftype = bf.get("id"), bf.get("board_id"), bf.get("label"), bf.get("type")
                    if (
                        not isinstance(fid, str)
                        or not _FIELD_ID_RE.match(fid)
                        or fid in seen_field_ids
                        or not isinstance(bid, int)
                        or isinstance(bid, bool)
                        or bid not in restored_board_ids
                        or not isinstance(label, str)
                        or not label.strip()
                        or ftype not in FIELD_TYPES
                        or (bid, label.strip()) in seen_field_labels
                    ):
                        continue
                    seen_field_ids.add(fid)
                    seen_field_labels.add((bid, label.strip()))
                    options = bf.get("options") if ftype == "select" else []
                    position = bf.get("position")
                    conn.execute(
                        "INSERT INTO board_fields (id, board_id, label, type, options_json, position) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            fid,
                            bid,
                            label.strip(),
                            ftype,
                            json.dumps(clean_options(options)[:MAX_SELECT_OPTIONS], ensure_ascii=False),
                            position if isinstance(position, int) and not isinstance(position, bool) else 0,
                        ),
                    )
                share_task_fields(conn)

                for lg in audit_logs:
                    d_json = (
                        lg["detail_json"]
                        if isinstance(lg.get("detail_json"), str)
                        else json.dumps(lg.get("detail") or {}, ensure_ascii=False)
                    )
                    conn.execute(
                        """
                        INSERT INTO audit_logs (
                            user_id, username, action, target_id, target_name,
                            ip_address, detail_json, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            int(lg["user_id"]) if lg.get("user_id") is not None else None,
                            str(lg["username"]),
                            str(lg["action"]),
                            str(lg["target_id"]) if lg.get("target_id") is not None else None,
                            str(lg.get("target_name") or ""),
                            str(lg.get("ip_address") or ""),
                            d_json,
                            str(lg.get("created_at") or now_iso),
                        ),
                    )

                _preserve_admin_session(conn, session_token, current_user)

                fk_errors = conn.execute("PRAGMA foreign_key_check").fetchall()
                if fk_errors:
                    conn.rollback()
                    raise AppError(400, "INVALID_BACKUP", "Referential integrity error in JSON backup")

                conn.commit()
            except sqlite3.IntegrityError as exc:
                conn.rollback()
                raise AppError(400, "INVALID_BACKUP", f"Integrity error in JSON backup: {exc}") from exc
            finally:
                conn.execute("PRAGMA foreign_keys = ON")

        # Preserve flat list format on disk when backup only contains unnamed legacy holidays
        has_structured_meta = (
            bool(hol_parsed["statutory"])
            or any(bool(c.get("name")) or c.get("type") == "workday" for c in hol_parsed["company"])
            or bool(hol_parsed["sync_config"].get("google_extra_observances"))
            or bool(hol_parsed["sync_config"].get("last_synced_at"))
            or hol_parsed["work_week"] != [0, 1, 2, 3, 4]
        )
        if has_structured_meta:
            save_holidays_structured(
                hol_parsed["statutory"],
                hol_parsed["company"],
                sync_config=hol_parsed["sync_config"],
                work_week=hol_parsed["work_week"],
            )
        else:
            save_holidays(hol_parsed["holidays"])
