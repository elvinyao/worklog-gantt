from __future__ import annotations

import json
import os
import re
import secrets
import sqlite3
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from backend.config import (
    get_backup_retention_days,
    get_backups_dir,
    get_data_dir,
    get_db_path,
    get_holidays_path,
    get_session_ttl_days,
    get_tz,
    now_iso_in_tz,
    today_in_tz,
)
from backend.db import DB_LOCK, SCHEMA_SQL, ensure_db_ready, get_connection, mark_db_uninitialized
from backend.errors import AppError
from backend.holidays import ensure_holidays_file, load_holidays, save_holidays, validate_holidays
from backend.scheduler import parse_date, validate_duration

_ROLLING_DB_RE = re.compile(r"^wbs-(\d{4}-\d{2}-\d{2})\.db$")
_ROLLING_HOL_RE = re.compile(r"^holidays-(\d{4}-\d{2}-\d{2})\.json$")
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_REQUIRED_TABLES = {"users", "task_types", "tasks", "snapshots"}


def backup_sqlite_to_path(src_db: Path, dst_db: Path) -> Path:
    dst_db.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".backup-", suffix=".db.tmp", dir=str(dst_db.parent))
    os.close(fd)
    try:
        src_conn = sqlite3.connect(str(src_db), timeout=30.0)
        try:
            dst_conn = sqlite3.connect(tmp_name, timeout=30.0)
            try:
                src_conn.backup(dst_conn)
            finally:
                dst_conn.close()
        finally:
            src_conn.close()
        os.replace(tmp_name, dst_db)
        return dst_db
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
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
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def prune_rolling_backups(reference_date: date | None = None) -> list[str]:
    backups_dir = get_backups_dir()
    if not backups_dir.exists():
        return []
    retention_days = get_backup_retention_days()
    cutoff = (reference_date or today_in_tz()) - timedelta(days=retention_days)
    pruned: list[str] = []
    for entry in backups_dir.iterdir():
        if not entry.is_file():
            continue
        m = _ROLLING_DB_RE.match(entry.name) or _ROLLING_HOL_RE.match(entry.name)
        if not m:
            continue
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
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def export_full_json() -> dict[str, Any]:
    ensure_db_ready()
    holidays = load_holidays()
    with get_connection() as conn:
        users = [
            {
                "id": int(r["id"]),
                "username": r["username"],
                "display_name": r["display_name"],
                "password_hash": r["password_hash"],
                "role": r["role"],
                "color": r["color"],
                "created_at": r["created_at"],
            }
            for r in conn.execute(
                "SELECT id, username, display_name, password_hash, role, color, created_at FROM users ORDER BY id ASC"
            ).fetchall()
        ]
        task_types = [
            {
                "id": int(r["id"]),
                "name_ja": r["name_ja"],
                "name_zh": r["name_zh"],
                "color": r["color"],
                "sort_order": int(r["sort_order"]),
            }
            for r in conn.execute(
                "SELECT id, name_ja, name_zh, color, sort_order FROM task_types ORDER BY sort_order ASC, id ASC"
            ).fetchall()
        ]
        tasks = [
            {
                "id": r["id"],
                "kind": r["kind"],
                "parent_id": r["parent_id"],
                "name": r["name"],
                "type_id": int(r["type_id"]) if r["type_id"] is not None else None,
                "owner_id": int(r["owner_id"]),
                "status": r["status"],
                "note": r["note"],
                "start_date": r["start_date"],
                "duration_days": int(r["duration_days"]),
                "row_index": int(r["row_index"]),
                "lane_index": int(r["lane_index"]),
                "lanes": int(r["lanes"]),
                "created_at": r["created_at"],
                "updated_at": r["updated_at"],
            }
            for r in conn.execute(
                """
                SELECT id, kind, parent_id, name, type_id, owner_id, status, note,
                       start_date, duration_days, row_index, lane_index, lanes, created_at, updated_at
                FROM tasks
                ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, row_index ASC, lane_index ASC, id ASC
                """
            ).fetchall()
        ]
        snapshots = [
            {
                "id": int(r["id"]),
                "created_at": r["created_at"],
                "snapshot_date": r["snapshot_date"],
                "created_by": int(r["created_by"]) if r["created_by"] is not None else None,
                "created_by_name": r["created_by_name"],
                "memo": r["memo"],
                "payload": json.loads(r["payload_json"]),
            }
            for r in conn.execute(
                "SELECT id, created_at, snapshot_date, created_by, created_by_name, memo, payload_json FROM snapshots ORDER BY id ASC"
            ).fetchall()
        ]

    return {
        "format_version": 1,
        "exported_at": now_iso_in_tz(),
        "users": users,
        "task_types": task_types,
        "tasks": tasks,
        "snapshots": snapshots,
        "holidays": holidays,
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
    now = datetime.now(timezone.utc)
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
                admin_cnt = check_conn.execute(
                    "SELECT COUNT(*) FROM users WHERE role = 'admin'"
                ).fetchone()[0]
                if admin_cnt < 1:
                    raise AppError(400, "INVALID_BACKUP", "Backup must contain at least one admin user")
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
                    dst_conn.executescript(SCHEMA_SQL)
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
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _validate_json_backup(payload: Any) -> tuple[list[dict], list[dict], list[dict], list[dict], list[str]]:
    if not isinstance(payload, dict):
        raise AppError(400, "INVALID_BACKUP", "Backup JSON must be an object")
    if payload.get("format_version") != 1:
        raise AppError(400, "INVALID_BACKUP", "Unsupported or missing format_version")

    for key in ("users", "task_types", "tasks", "snapshots", "holidays"):
        if not isinstance(payload.get(key), list):
            raise AppError(400, "INVALID_BACKUP", f"Missing or invalid list field: {key}")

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
        for req in ("id", "name_ja", "name_zh", "color", "sort_order"):
            if req not in tt or tt[req] is None:
                raise AppError(400, "INVALID_BACKUP", f"TaskType missing field: {req}")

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

    try:
        holidays = validate_holidays(payload["holidays"])
    except AppError as exc:
        raise AppError(400, "INVALID_BACKUP", exc.detail) from exc

    return users, task_types, tasks, snapshots, holidays


def restore_json_payload(
    payload: Any,
    *,
    session_token: str | None = None,
    current_user: dict[str, Any] | None = None,
) -> None:
    users, task_types, tasks, snapshots, holidays = _validate_json_backup(payload)
    ensure_db_ready()
    now_iso = now_iso_in_tz()

    with DB_LOCK:
        create_pre_restore_backup()
        with get_connection() as conn:
            conn.execute("PRAGMA foreign_keys = OFF")
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute("DELETE FROM snapshots")
                conn.execute("DELETE FROM tasks")
                conn.execute("DELETE FROM task_types")
                conn.execute("DELETE FROM sessions")
                conn.execute("DELETE FROM users")

                for u in users:
                    conn.execute(
                        """
                        INSERT INTO users (id, username, display_name, password_hash, role, color, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            int(u["id"]),
                            str(u["username"]),
                            str(u["display_name"]),
                            str(u["password_hash"]),
                            str(u["role"]),
                            str(u["color"]),
                            str(u.get("created_at") or now_iso),
                        ),
                    )

                for tt in task_types:
                    conn.execute(
                        """
                        INSERT INTO task_types (id, name_ja, name_zh, color, sort_order)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (
                            int(tt["id"]),
                            str(tt["name_ja"]),
                            str(tt["name_zh"]),
                            str(tt["color"]),
                            int(tt["sort_order"]),
                        ),
                    )

                ordered_tasks = sorted(tasks, key=lambda x: 0 if x.get("parent_id") is None else 1)
                for t in ordered_tasks:
                    conn.execute(
                        """
                        INSERT INTO tasks (
                            id, kind, parent_id, name, type_id, owner_id, status, note,
                            start_date, duration_days, row_index, lane_index, lanes, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            str(t["id"]),
                            str(t["kind"]),
                            t.get("parent_id"),
                            str(t["name"]),
                            int(t["type_id"]) if t.get("type_id") is not None else None,
                            int(t["owner_id"]),
                            str(t.get("status") or "todo"),
                            str(t.get("note") or ""),
                            str(t["start_date"]),
                            int(t["duration_days"]),
                            int(t.get("row_index", 0)),
                            int(t.get("lane_index", 0)),
                            int(t.get("lanes", 1)),
                            str(t.get("created_at") or now_iso),
                            str(t.get("updated_at") or now_iso),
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
                        INSERT INTO snapshots (id, created_at, snapshot_date, created_by, created_by_name, memo, payload_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            int(s["id"]),
                            str(s["created_at"]),
                            str(s["snapshot_date"]),
                            int(s["created_by"]) if s.get("created_by") is not None else None,
                            str(s["created_by_name"]),
                            str(s["memo"]),
                            pjson,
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

        save_holidays(holidays)
