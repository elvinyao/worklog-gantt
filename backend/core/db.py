from __future__ import annotations

import copy
import json
import logging
import sqlite3
import threading
import uuid
from collections.abc import Generator, Iterable
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from backend.core.board_fields import hydrate_tasks, share_task_fields
from backend.core.config import (
    get_admin_password,
    get_admin_username,
    get_backups_dir,
    get_db_path,
    get_seed_demo_data,
    get_semver,
    get_trust_proxy_headers,
    get_tz,
    now_iso_in_tz,
    today_in_tz,
)
from backend.core.errors import AppError
from backend.domain.holidays import ensure_holidays_file, load_holidays_data, load_working_calendar
from backend.domain.scheduler import compact_board, prev_working_day, shift_working_days, validate_board

logger = logging.getLogger(__name__)
DB_LOCK = threading.RLock()
_INITIALIZED_PATHS: set[Path] = set()

_LEGACY_DEFAULT_REMINDER_TEMPLATE = (
    "**[{event}] {task_name}**\n"
    "親タスク: {parent_name} | 担当: {owner_mention} | 期間: {start_date} 〜 {end_date}"
    "{reminder_note_line}{links_line}"
)

DEFAULT_REMINDER_TEMPLATE = (
    "**[{event}] {task_name}**\n"
    "親タスク: {parent_info} | 担当: {owner_mention} | 期間: {start_date} 〜 {end_date} | 進捗: {progress}"
    "{reminder_note_line}{links_line}"
)

DEFAULT_MATTERMOST_CONFIG = {
    "webhook_url": "",
    "channel": "",
    "username": "WBS Bot",
    "icon_emoji": "",
    "board_url": "",
}

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS boards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    color TEXT NOT NULL,
    chat_handle TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    names_json TEXT NOT NULL DEFAULT '{}',
    color TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('group', 'task')),
    parent_id TEXT NULL,
    name TEXT NOT NULL,
    type_id INTEGER NULL,
    owner_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done')),
    progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
    is_milestone INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    start_date TEXT NOT NULL,
    duration_days INTEGER NOT NULL CHECK (duration_days >= 1),
    row_index INTEGER NOT NULL DEFAULT 0,
    lane_index INTEGER NOT NULL DEFAULT 0,
    lanes INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT NULL,
    archive_batch_id TEXT NULL,
    recurring_rule_id TEXT NULL,
    occurrence_date TEXT NULL,
    reminder_enabled INTEGER NOT NULL DEFAULT 1,
    reminder_note TEXT NOT NULL DEFAULT '',
    custom_fields_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (parent_id) REFERENCES tasks(id) ON DELETE CASCADE,
    FOREIGN KEY (type_id) REFERENCES task_types(id) ON DELETE RESTRICT,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    snapshot_date TEXT NOT NULL,
    created_by INTEGER NULL,
    created_by_name TEXT NOT NULL,
    memo TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'manual',
    payload_json TEXT NOT NULL,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS recurring_rules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT NULL,
    type_id INTEGER NULL,
    owner_id INTEGER NOT NULL,
    duration_days INTEGER NOT NULL CHECK (duration_days >= 1),
    note TEXT NOT NULL DEFAULT '',
    cron_expr TEXT NOT NULL,
    horizon_days INTEGER NOT NULL DEFAULT 90,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (parent_id) REFERENCES tasks(id) ON DELETE CASCADE,
    FOREIGN KEY (type_id) REFERENCES task_types(id) ON DELETE SET NULL,
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS task_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    group_name TEXT NOT NULL,
    group_duration_days INTEGER NOT NULL CHECK (group_duration_days >= 1),
    default_owner_id INTEGER NULL,
    note TEXT NOT NULL DEFAULT '',
    group_reminder_enabled INTEGER NOT NULL DEFAULT 1,
    group_reminder_note TEXT NOT NULL DEFAULT '',
    group_custom_fields_json TEXT NOT NULL DEFAULT '[]',
    children_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (default_owner_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS notification_channels (
    id TEXT PRIMARY KEY,
    plugin_type TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    config_json TEXT NOT NULL DEFAULT '{}',
    schedule_time TEXT NOT NULL DEFAULT '09:00',
    days_before_end INTEGER NOT NULL DEFAULT 1,
    events_json TEXT NOT NULL DEFAULT '["end_today","before_end","overdue"]',
    template_text TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    fire_date TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
    message_preview TEXT NOT NULL DEFAULT '',
    error_detail TEXT NOT NULL DEFAULT '',
    sent_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NULL,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT NULL,
    target_name TEXT NOT NULL DEFAULT '',
    ip_address TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_dependencies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id INTEGER NOT NULL,
    predecessor_id TEXT NOT NULL,
    successor_id TEXT NOT NULL,
    lag_days INTEGER NOT NULL DEFAULT 0 CHECK (lag_days >= 0),
    created_at TEXT NOT NULL,
    UNIQUE (predecessor_id, successor_id)
);

CREATE INDEX IF NOT EXISTS idx_task_dependencies_board ON task_dependencies(board_id);

CREATE TABLE IF NOT EXISTS board_fields (
    id TEXT PRIMARY KEY,
    board_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    type TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '[]',
    position INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_board_fields_board ON board_fields(board_id, position);

CREATE TABLE IF NOT EXISTS share_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('view', 'ical')),
    board_id INTEGER NOT NULL,
    owner_id INTEGER NULL,
    label TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL UNIQUE,
    token_hint TEXT NOT NULL DEFAULT '',
    created_by INTEGER NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NULL,
    revoked_at TEXT NULL,
    last_used_at TEXT NULL,
    last_used_ip TEXT NOT NULL DEFAULT '',
    use_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_share_links_board ON share_links(board_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_snapshots_date ON snapshots(snapshot_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_notif_logs_sent_at ON notification_logs(id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(id DESC);
"""


def ensure_default_notification_channel(conn: sqlite3.Connection) -> None:
    cnt = conn.execute("SELECT COUNT(*) FROM notification_channels").fetchone()[0]
    if cnt == 0:
        conn.execute(
            """
            INSERT INTO notification_channels (
                id, plugin_type, name, enabled, config_json, schedule_time,
                days_before_end, events_json, template_text, updated_at
            ) VALUES (?, 'mattermost', 'Mattermost', 0, ?, '09:00', 1, ?, ?, ?)
            """,
            (
                "default_mattermost",
                json.dumps(DEFAULT_MATTERMOST_CONFIG, ensure_ascii=False),
                json.dumps(["end_today", "before_end", "overdue"]),
                DEFAULT_REMINDER_TEMPLATE,
                now_iso_in_tz(),
            ),
        )


# Bump whenever `run_migrations()` changes the stored shape (new table, column, index, or data
# rewrite). An existing database below this number gets a `pre-upgrade-*` backup before migrating;
# one above it was written by a newer release and is refused (no silent downgrade).
SCHEMA_VERSION = 7

# The board every pre-multi-board database is migrated into; requests without a board land here.
DEFAULT_BOARD_ID = 1
DEFAULT_BOARD_NAME = "Main"
MAX_BOARD_NAME_LEN = 60
MAX_BOARDS = 50


class SchemaVersionError(RuntimeError):
    """The database cannot be opened by this release (newer schema, or a migration failed)."""


def read_schema_version(conn: sqlite3.Connection) -> int | None:
    """Stored schema version; 0 for a pre-versioning database, None for an empty file."""
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    if "users" not in tables:
        return None
    if "meta" not in tables:
        return 0
    row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
    if row is None:
        return 0
    try:
        version = int(row[0])
    except (TypeError, ValueError):
        version = -1
    if version < 0:
        # Never guess: treating an unreadable stamp as "legacy" would migrate (and re-stamp) a
        # database this release may not understand.
        raise SchemaVersionError(
            f"Database has an unreadable schema_version ({row[0]!r}); refusing to open it. "
            "Restore a backup, or fix the value in the meta table."
        )
    return version


def _stored_app_version(conn: sqlite3.Connection) -> str:
    try:
        row = conn.execute("SELECT value FROM meta WHERE key = 'app_version'").fetchone()
    except sqlite3.Error:
        return ""
    return str(row[0]) if row else ""


def assert_schema_not_newer(conn: sqlite3.Connection) -> None:
    stored = read_schema_version(conn)
    if stored is not None and stored > SCHEMA_VERSION:
        written_by = _stored_app_version(conn)
        raise SchemaVersionError(
            f"Database schema version {stored} is newer than this release supports ({SCHEMA_VERSION})"
            + (f"; it was last opened by v{written_by}" if written_by else "")
            + ". Start the newer release again, or restore a backup taken before the upgrade."
        )


def run_migrations(conn: sqlite3.Connection) -> None:
    """Schema upgrades for existing databases. No stored data is ever discarded: a column is only
    dropped after its content has been copied to the column that replaces it."""
    assert_schema_not_newer(conn)
    conn.executescript(SCHEMA_SQL)

    user_cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
    if "chat_handle" not in user_cols:
        conn.execute("ALTER TABLE users ADD COLUMN chat_handle TEXT NOT NULL DEFAULT ''")
    if "must_change_password" not in user_cols:
        conn.execute("ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0")
    if "email" not in user_cols:
        conn.execute("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''")

    task_cols = {row[1] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()}
    if "progress" not in task_cols:
        conn.execute("ALTER TABLE tasks ADD COLUMN progress INTEGER NOT NULL DEFAULT 0")
        conn.execute("UPDATE tasks SET progress = 100 WHERE status = 'done'")
    if "is_milestone" not in task_cols:
        conn.execute("ALTER TABLE tasks ADD COLUMN is_milestone INTEGER NOT NULL DEFAULT 0")
    for col_name, col_def in (
        ("archived_at", "TEXT NULL"),
        ("archive_batch_id", "TEXT NULL"),
        ("recurring_rule_id", "TEXT NULL"),
        ("occurrence_date", "TEXT NULL"),
        ("reminder_enabled", "INTEGER NOT NULL DEFAULT 1"),
        ("reminder_note", "TEXT NOT NULL DEFAULT ''"),
        ("custom_fields_json", "TEXT NOT NULL DEFAULT '[]'"),
    ):
        if col_name not in task_cols:
            conn.execute(f"ALTER TABLE tasks ADD COLUMN {col_name} {col_def}")

    snap_cols = {row[1] for row in conn.execute("PRAGMA table_info(snapshots)").fetchall()}
    if "kind" not in snap_cols:
        conn.execute("ALTER TABLE snapshots ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual'")

    # Task type names (schema 3): one name plus optional per-language names replaces the fixed
    # Japanese / Chinese pair. The old Japanese name becomes the name; both old names are kept
    # as translations, and the built-in default types also get their English name.
    type_cols = {row[1] for row in conn.execute("PRAGMA table_info(task_types)").fetchall()}
    if "name" not in type_cols:
        conn.execute("ALTER TABLE task_types ADD COLUMN name TEXT NOT NULL DEFAULT ''")
    if "names_json" not in type_cols:
        conn.execute("ALTER TABLE task_types ADD COLUMN names_json TEXT NOT NULL DEFAULT '{}'")
    if "name_ja" in type_cols:
        zh_col = "name_zh" if "name_zh" in type_cols else "name_ja"
        default_en = {(ja, zh): en for ja, zh, en, _c, _o in DEFAULT_TASK_TYPES}
        for row in conn.execute(f"SELECT id, name_ja, {zh_col} FROM task_types").fetchall():
            ja, zh = str(row[1] or "").strip(), str(row[2] or "").strip()
            names = {lang: val for lang, val in (("ja", ja), ("zh", zh)) if val}
            if (ja, zh) in default_en:
                names["en"] = default_en[(ja, zh)]
            if len(set(names.values())) <= 1:
                names = {}
            conn.execute(
                "UPDATE task_types SET name = ?, names_json = ? WHERE id = ?",
                (ja or zh, json.dumps(names, ensure_ascii=False), row[0]),
            )
        conn.execute("ALTER TABLE task_types DROP COLUMN name_ja")
    # Dropped on its own so an upgrade interrupted between the two drops finishes on the next start.
    if "name_zh" in type_cols:
        conn.execute("ALTER TABLE task_types DROP COLUMN name_zh")

    # Multiple boards (schema 2): everything that existed before belongs to the default board,
    # which also inherits the old instance-wide revision counter.
    conn.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('board_rev', '1')")
    if conn.execute("SELECT 1 FROM boards WHERE id = ?", (DEFAULT_BOARD_ID,)).fetchone() is None:
        legacy_rev = conn.execute("SELECT value FROM meta WHERE key = 'board_rev'").fetchone()
        try:
            rev = max(1, int(legacy_rev[0])) if legacy_rev is not None else 1
        except (TypeError, ValueError):
            rev = 1
        stamp = now_iso_in_tz()
        conn.execute(
            "INSERT INTO boards (id, name, rev, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (DEFAULT_BOARD_ID, DEFAULT_BOARD_NAME, rev, stamp, stamp),
        )
    rule_cols = {row[1] for row in conn.execute("PRAGMA table_info(recurring_rules)").fetchall()}
    for table, cols in (("tasks", task_cols), ("snapshots", snap_cols), ("recurring_rules", rule_cols)):
        if "board_id" not in cols:
            conn.execute(
                f"ALTER TABLE {table} ADD COLUMN board_id INTEGER NOT NULL DEFAULT {DEFAULT_BOARD_ID}"
            )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_board ON tasks(board_id, archived_at)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_snapshots_board ON snapshots(board_id, snapshot_date DESC)")

    tpl_cols = {row[1] for row in conn.execute("PRAGMA table_info(task_templates)").fetchall()}
    for col_name, col_def in (
        ("group_reminder_enabled", "INTEGER NOT NULL DEFAULT 1"),
        ("group_reminder_note", "TEXT NOT NULL DEFAULT ''"),
        ("group_custom_fields_json", "TEXT NOT NULL DEFAULT '[]'"),
    ):
        if col_name not in tpl_cols:
            conn.execute(f"ALTER TABLE task_templates ADD COLUMN {col_name} {col_def}")

    conn.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_recurring_occ
        ON tasks(recurring_rule_id, occurrence_date)
        WHERE recurring_rule_id IS NOT NULL
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_archived ON tasks(archived_at)")
    conn.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_idempotent
        ON notification_logs(channel_id, task_id, event_type, fire_date)
        WHERE status = 'sent' AND event_type != 'test'
        """
    )
    ensure_default_notification_channel(conn)
    conn.execute(
        """
        UPDATE notification_channels
        SET template_text = ?
        WHERE id = 'default_mattermost' AND template_text = ?
        """,
        (DEFAULT_REMINDER_TEMPLATE, _LEGACY_DEFAULT_REMINDER_TEMPLATE),
    )
    sync_parent_progress(conn)
    # v7: custom field definitions move from each task to its board.
    share_task_fields(conn)
    # Stamp last: a migration that raised above leaves the old version in place, so the next
    # start retries (and the pre-upgrade backup stays the rollback point).
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)", (str(SCHEMA_VERSION),)
    )
    conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('app_version', ?)", (get_semver(),))


_PRE_UPGRADE_KEEP = 5


_UPGRADE_MARKER = ".upgrade-in-progress"


def validate_env_admin_password(password: str) -> None:
    """Raise ValueError when ADMIN_PASSWORD is below the floor the app enforces for its own users."""
    if len(password) < 8:
        raise ValueError("shorter than 8 characters")
    if len(set(password)) < 3:
        raise ValueError("fewer than 3 distinct characters")


def _pending_upgrade_backup(from_version: int) -> Path | None:
    """Rollback copy of an upgrade that started but never finished (failed migration, crash)."""
    marker = get_backups_dir() / _UPGRADE_MARKER
    try:
        name = marker.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    candidate = get_backups_dir() / name
    if name.startswith(f"pre-upgrade-s{from_version}-to-s{SCHEMA_VERSION}-") and candidate.is_file():
        return candidate
    return None


def _clear_upgrade_marker() -> None:
    (get_backups_dir() / _UPGRADE_MARKER).unlink(missing_ok=True)


def _write_pre_upgrade_backup(db_path: Path, from_version: int) -> Path:
    """Copy the database (sessions scrubbed) to backups/ before a schema upgrade touches it.

    A retry of an unfinished upgrade reuses the first copy: a failed migration can leave the
    database half-migrated, and a container restart loop must neither overwrite the only clean
    copy with half-migrated ones nor prune it away.
    """
    backups_dir = get_backups_dir()
    backups_dir.mkdir(parents=True, exist_ok=True)
    pending = _pending_upgrade_backup(from_version)
    if pending is not None:
        return pending
    ts = datetime.now(get_tz()).strftime("%Y%m%d-%H%M%S")
    target = backups_dir / f"pre-upgrade-s{from_version}-to-s{SCHEMA_VERSION}-{ts}.db"
    tmp = target.with_name(f".{target.name}.tmp")
    try:
        src = sqlite3.connect(str(db_path), timeout=30.0)
        try:
            dst = sqlite3.connect(str(tmp), timeout=30.0)
            try:
                src.backup(dst)
                has_sessions = dst.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'"
                ).fetchone()
                if has_sessions is not None:
                    dst.execute("DELETE FROM sessions")
                    dst.commit()
            finally:
                dst.close()
        finally:
            src.close()
        tmp.replace(target)
        (backups_dir / _UPGRADE_MARKER).write_text(target.name + "\n", encoding="utf-8")
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    # Keep only the newest few; each upgrade adds one and they are full copies of the database.
    old = sorted(backups_dir.glob("pre-upgrade-s*.db"), key=lambda p: p.stat().st_mtime, reverse=True)
    for stale in old[_PRE_UPGRADE_KEEP:]:
        stale.unlink(missing_ok=True)
    return target


def _open_raw_connection(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


def row_to_user(row: sqlite3.Row) -> dict[str, Any]:
    """`email` is present only when the query selected it: administrators' views do, the board's
    user list (which every member reads) does not."""
    keys = row.keys()
    user = _row_to_user_base(row)
    if "email" in keys:
        user["email"] = row["email"] or ""
    return user


def _row_to_user_base(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "id": int(row["id"]),
        "username": row["username"],
        "display_name": row["display_name"],
        "role": row["role"],
        "color": row["color"],
        "chat_handle": (
            row["chat_handle"] if ("chat_handle" in keys and row["chat_handle"] is not None) else ""
        ),
        "must_change_password": bool(row["must_change_password"])
        if "must_change_password" in keys
        else False,
    }


TYPE_NAME_LANGS = ("ja", "zh", "en")
MAX_TYPE_NAME_LEN = 40


def clean_type_names(raw: Any) -> dict[str, str]:
    """Per-language task type names: known languages only, trimmed, empty ones dropped."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for lang in TYPE_NAME_LANGS:
        val = raw.get(lang)
        if isinstance(val, str) and val.strip():
            out[lang] = val.strip()
    return out


def check_type_name_lengths(name: str, names: dict[str, str]) -> None:
    """Length limit for names entered through the API (migrated and restored names are kept whole)."""
    if any(len(v) > MAX_TYPE_NAME_LEN for v in (name, *names.values())):
        raise AppError(400, "INVALID_INPUT", f"Task type names are limited to {MAX_TYPE_NAME_LEN} characters")


def merge_type_naming(
    name: Any,
    names: Any,
    name_ja: Any = None,
    name_zh: Any = None,
    *,
    base_name: str = "",
    base_names: dict[str, str] | None = None,
) -> tuple[str, dict[str, str]]:
    """(name, names) from a request or backup entry laid over the current values.

    `name_ja` / `name_zh` are the fields of releases before 0.3: they set those two languages,
    and the Japanese one stands in for a missing `name`.
    """
    old_names = dict(base_names or {})
    out_names = dict(old_names)
    if names is not None:
        out_names = clean_type_names(names)
    for lang, legacy in (("ja", name_ja), ("zh", name_zh)):
        if isinstance(legacy, str) and legacy.strip():
            out_names[lang] = legacy.strip()
    out_name = base_name
    if isinstance(name, str):
        out_name = name.strip()
        # A rename carries along the translations that only repeated the old name; otherwise
        # viewers in that language would keep seeing the old name.
        if base_name and out_name != base_name:
            out_names = {k: (out_name if v == base_name else v) for k, v in out_names.items()}
    elif isinstance(name_ja, str) and name_ja.strip() and old_names.get("ja", base_name) == base_name:
        # Old clients rename through `name_ja`: it is the name unless the two had diverged.
        out_name = name_ja.strip()
    elif not out_name:
        out_name = out_names.get("ja") or out_names.get("zh") or out_names.get("en") or ""
    # Translations that all repeat the name carry no information.
    if out_names and set(out_names.values()) == {out_name}:
        out_names = {}
    return out_name, out_names


def row_to_task_type(row: sqlite3.Row) -> dict[str, Any]:
    try:
        names = clean_type_names(json.loads(row["names_json"] or "{}"))
    except (TypeError, ValueError):
        names = {}
    return {
        "id": int(row["id"]),
        # `name` is shown when the viewer's language has no entry in `names`.
        "name": row["name"],
        "names": names,
        "color": row["color"],
        "sort_order": int(row["sort_order"]),
    }


def _parse_custom_fields_json(raw: str | None) -> list[dict[str, Any]]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except (ValueError, TypeError):
        return []


def row_to_task(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    raw_progress = row["progress"] if ("progress" in keys and row["progress"] is not None) else None
    if raw_progress is None:
        progress = 100 if row["status"] == "done" else 0
    else:
        progress = max(0, min(100, int(raw_progress)))
    return {
        "id": row["id"],
        "kind": row["kind"],
        "parent_id": row["parent_id"],
        "name": row["name"],
        "type_id": int(row["type_id"]) if row["type_id"] is not None else None,
        "owner_id": int(row["owner_id"]),
        "status": row["status"],
        "progress": progress,
        "is_milestone": (
            bool(row["is_milestone"])
            if ("is_milestone" in keys and row["is_milestone"] is not None)
            else False
        ),
        "note": row["note"],
        "start_date": row["start_date"],
        "duration_days": int(row["duration_days"]),
        "row_index": int(row["row_index"]),
        "lane_index": int(row["lane_index"]),
        "lanes": int(row["lanes"]),
        "recurring_rule_id": row["recurring_rule_id"] if "recurring_rule_id" in keys else None,
        "occurrence_date": row["occurrence_date"] if "occurrence_date" in keys else None,
        "reminder_enabled": (
            bool(row["reminder_enabled"])
            if ("reminder_enabled" in keys and row["reminder_enabled"] is not None)
            else True
        ),
        "reminder_note": (
            row["reminder_note"] if ("reminder_note" in keys and row["reminder_note"] is not None) else ""
        ),
        "custom_fields": (
            _parse_custom_fields_json(row["custom_fields_json"]) if "custom_fields_json" in keys else []
        ),
    }


def row_to_archived_task(row: sqlite3.Row) -> dict[str, Any]:
    item = row_to_task(row)
    item["archived_at"] = row["archived_at"]
    item["archive_batch_id"] = row["archive_batch_id"]
    return item


def row_to_snapshot_meta(row: sqlite3.Row) -> dict[str, Any]:
    sid = int(row["id"])
    keys = row.keys()
    return {
        "id": sid,
        "version": sid,
        "created_at": row["created_at"],
        "snapshot_date": row["snapshot_date"],
        "created_by_name": row["created_by_name"],
        "memo": row["memo"],
        "kind": row["kind"] if "kind" in keys and row["kind"] else "manual",
    }


def row_to_snapshot_full(row: sqlite3.Row) -> dict[str, Any]:
    meta = row_to_snapshot_meta(row)
    payload = json.loads(row["payload_json"])
    if isinstance(payload, dict) and isinstance(payload.get("tasks"), list):
        for t in payload["tasks"]:
            if isinstance(t, dict) and t.get("progress") is None:
                t["progress"] = 100 if t.get("status") == "done" else 0
        compute_group_progress([t for t in payload["tasks"] if isinstance(t, dict)])
    meta["payload"] = payload
    return meta


def row_to_template(row: sqlite3.Row) -> dict[str, Any]:
    keys = row.keys()
    return {
        "id": row["id"],
        "name": row["name"],
        "group_name": row["group_name"],
        "group_duration_days": int(row["group_duration_days"]),
        "default_owner_id": int(row["default_owner_id"]) if row["default_owner_id"] is not None else None,
        "note": row["note"],
        "group_reminder_enabled": (
            bool(row["group_reminder_enabled"])
            if ("group_reminder_enabled" in keys and row["group_reminder_enabled"] is not None)
            else True
        ),
        "group_reminder_note": (
            row["group_reminder_note"]
            if ("group_reminder_note" in keys and row["group_reminder_note"] is not None)
            else ""
        ),
        "group_custom_fields": (
            _parse_custom_fields_json(row["group_custom_fields_json"])
            if "group_custom_fields_json" in keys
            else []
        ),
        "children": json.loads(row["children_json"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def row_to_recurring_rule(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "board_id": int(row["board_id"]) if "board_id" in row.keys() else DEFAULT_BOARD_ID,  # noqa: SIM118
        "name": row["name"],
        "parent_id": row["parent_id"],
        "type_id": int(row["type_id"]) if row["type_id"] is not None else None,
        "owner_id": int(row["owner_id"]),
        "duration_days": int(row["duration_days"]),
        "note": row["note"],
        "cron_expr": row["cron_expr"],
        "horizon_days": int(row["horizon_days"]),
        "enabled": bool(row["enabled"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def redact_channel_secrets(channel: dict[str, Any], secret_fields: tuple[str, ...]) -> dict[str, Any]:
    """A copy for the browser: each secret config value becomes '' plus a `<key>_set` flag."""
    if not secret_fields:
        return channel
    config = dict(channel.get("config") or {})
    for key in secret_fields:
        config[f"{key}_set"] = bool(config.get(key))
        config[key] = ""
    return {**channel, "config": config}


def row_to_notification_channel(row: sqlite3.Row) -> dict[str, Any]:
    try:
        cfg = json.loads(row["config_json"]) if row["config_json"] else {}
    except (ValueError, TypeError):
        cfg = {}
    try:
        events = json.loads(row["events_json"]) if row["events_json"] else []
    except (ValueError, TypeError):
        events = []
    return {
        "id": row["id"],
        "plugin_type": row["plugin_type"],
        "name": row["name"],
        "enabled": bool(row["enabled"]),
        "config": cfg if isinstance(cfg, dict) else {},
        "schedule_time": row["schedule_time"],
        "days_before_end": int(row["days_before_end"]),
        "events": events if isinstance(events, list) else [],
        "template_text": row["template_text"],
        "updated_at": row["updated_at"],
    }


def row_to_notification_log(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "channel_id": row["channel_id"],
        "task_id": row["task_id"],
        "event_type": row["event_type"],
        "fire_date": row["fire_date"],
        "status": row["status"],
        "message_preview": row["message_preview"],
        "error_detail": row["error_detail"],
        "sent_at": row["sent_at"],
    }


def row_to_audit_log(row: sqlite3.Row) -> dict[str, Any]:
    try:
        detail = json.loads(row["detail_json"]) if row["detail_json"] else {}
    except (ValueError, TypeError):
        detail = {}
    return {
        "id": int(row["id"]),
        "user_id": int(row["user_id"]) if row["user_id"] is not None else None,
        "username": row["username"],
        "action": row["action"],
        "target_id": row["target_id"],
        "target_name": row["target_name"],
        "ip_address": row["ip_address"],
        "detail": detail if isinstance(detail, dict) else {},
        "created_at": row["created_at"],
    }


def extract_client_ip(request: Any | None) -> str:
    if request is None:
        return ""
    if get_trust_proxy_headers():
        headers = getattr(request, "headers", None)
        if headers is not None:
            xff = headers.get("x-forwarded-for") or headers.get("X-Forwarded-For")
            if isinstance(xff, str) and xff.strip():
                return xff.split(",")[0].strip()
    client = getattr(request, "client", None)
    host = getattr(client, "host", None) if client is not None else None
    return str(host) if host else ""


def _format_audit_actor(user: dict[str, Any] | None) -> str:
    if not user:
        return "system"
    dname = str(user.get("display_name") or "").strip()
    uname = str(user.get("username") or "").strip()
    if dname and uname and dname != uname:
        return f"{dname} ({uname})"
    return dname or uname or "unknown"


def record_audit_log(
    conn: sqlite3.Connection,
    user: dict[str, Any] | None,
    request: Any | None,
    action: str,
    *,
    target_id: str | None = None,
    target_name: str = "",
    detail: dict[str, Any] | None = None,
) -> None:
    user_id = int(user["id"]) if (user and user.get("id") is not None) else None
    username = _format_audit_actor(user)
    ip_address = extract_client_ip(request)
    conn.execute(
        """
        INSERT INTO audit_logs (
            user_id, username, action, target_id, target_name, ip_address, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            user_id,
            username,
            action,
            target_id,
            str(target_name or ""),
            ip_address,
            json.dumps(detail or {}, ensure_ascii=False),
            now_iso_in_tz(),
        ),
    )


def sync_parent_progress(
    conn: sqlite3.Connection,
    parent_ids: Iterable[str] | None = None,
    *,
    reset_empty: bool = False,
) -> None:
    """Persist each parent group's computed average child progress to `tasks.progress`."""
    if parent_ids is not None:
        ids = [str(pid) for pid in parent_ids if pid]
        if not ids:
            return
        placeholders = ",".join("?" for _ in ids)
        rows = conn.execute(
            f"""
            SELECT parent_id, ROUND(AVG(progress)) AS avg_prog
            FROM tasks
            WHERE archived_at IS NULL AND parent_id IN ({placeholders})
            GROUP BY parent_id
            """,
            ids,
        ).fetchall()
    else:
        ids = None
        rows = conn.execute(
            """
            SELECT parent_id, ROUND(AVG(progress)) AS avg_prog
            FROM tasks
            WHERE archived_at IS NULL AND parent_id IS NOT NULL
            GROUP BY parent_id
            """
        ).fetchall()

    avg_by_parent = {str(r[0]): max(0, min(100, int(r[1] or 0))) for r in rows}
    updates = [(prog, pid) for pid, prog in avg_by_parent.items()]
    if updates:
        conn.executemany(
            "UPDATE tasks SET progress = ? WHERE id = ? AND kind = 'group'",
            updates,
        )

    if reset_empty and ids:
        empty_ids = [pid for pid in ids if pid not in avg_by_parent]
        if empty_ids:
            placeholders = ",".join("?" for _ in empty_ids)
            conn.execute(
                f"""
                UPDATE tasks
                SET progress = CASE WHEN status = 'done' THEN 100 ELSE 0 END
                WHERE kind = 'group' AND archived_at IS NULL AND id IN ({placeholders})
                """,
                empty_ids,
            )


def group_has_dependents(conn: sqlite3.Connection, group_id: str, *, archived_only: bool = False) -> bool:
    """True while rows hang on a group: its tasks (archived ones too) or recurring rules.

    Such a group must stay a group; `archived_only` leaves the active tasks to the caller.
    """
    task_filter = " AND archived_at IS NOT NULL" if archived_only else ""
    if conn.execute(f"SELECT 1 FROM tasks WHERE parent_id = ?{task_filter} LIMIT 1", (group_id,)).fetchone():
        return True
    return (
        conn.execute("SELECT 1 FROM recurring_rules WHERE parent_id = ? LIMIT 1", (group_id,)).fetchone()
        is not None
    )


def detach_group_dependents(
    conn: sqlite3.Connection, board_id: int, group_ids: Iterable[str] | None = None
) -> dict[str, list[tuple[str, str]]]:
    """Unhook archived tasks and recurring rules from their groups before group rows are replaced.

    Deleting a group row cascades to everything that points at it. A restore deletes and
    re-inserts rows, so what must survive is unhooked first and put back afterwards with
    `reattach_group_dependents`. `group_ids` limits this to some groups; None means the board.
    """
    scope = ""
    params: list[Any] = [board_id]
    if group_ids is not None:
        ids = [str(g) for g in group_ids]
        if not ids:
            return {"tasks": [], "rules": []}
        scope = f" AND parent_id IN ({','.join('?' for _ in ids)})"
        params += ids
    tasks = [
        (str(r["id"]), str(r["parent_id"]))
        for r in conn.execute(
            "SELECT id, parent_id FROM tasks "
            f"WHERE board_id = ? AND parent_id IS NOT NULL AND archived_at IS NOT NULL{scope}",
            params,
        )
    ]
    rules = [
        (str(r["id"]), str(r["parent_id"]))
        for r in conn.execute(
            f"SELECT id, parent_id FROM recurring_rules WHERE board_id = ? AND parent_id IS NOT NULL{scope}",
            params,
        )
    ]
    conn.executemany("UPDATE tasks SET parent_id = NULL WHERE id = ?", [(tid,) for tid, _ in tasks])
    conn.executemany("UPDATE recurring_rules SET parent_id = NULL WHERE id = ?", [(rid,) for rid, _ in rules])
    return {"tasks": tasks, "rules": rules}


def reattach_group_dependents(
    conn: sqlite3.Connection, board_id: int, stash: dict[str, list[tuple[str, str]]]
) -> None:
    """Hook what `detach_group_dependents` set aside back onto its group.

    Where the group no longer exists as a group, an archived task stays in the archive as an
    ad hoc task, and a recurring rule is removed (as when its group is deleted).
    """
    groups = {
        str(r["id"])
        for r in conn.execute("SELECT id FROM tasks WHERE board_id = ? AND kind = 'group'", (board_id,))
    }
    # Only rows that are still archived: a task the restore re-created is active and already
    # has the parent the snapshot gave it.
    conn.executemany(
        "UPDATE tasks SET parent_id = ? WHERE id = ? AND board_id = ? AND archived_at IS NOT NULL",
        [(pid, tid, board_id) for tid, pid in stash["tasks"] if pid in groups],
    )
    conn.executemany(
        """
        UPDATE tasks SET lane_index = 0
        WHERE id = ? AND board_id = ? AND archived_at IS NOT NULL AND parent_id IS NULL
        """,
        [(tid, board_id) for tid, pid in stash["tasks"] if pid not in groups],
    )
    for rid, pid in stash["rules"]:
        if pid in groups:
            conn.execute(
                "UPDATE recurring_rules SET parent_id = ? WHERE id = ? AND board_id = ?", (pid, rid, board_id)
            )
        else:
            conn.execute("DELETE FROM recurring_rules WHERE id = ? AND board_id = ?", (rid, board_id))
            conn.execute(
                """
                UPDATE tasks SET recurring_rule_id = NULL, occurrence_date = NULL
                WHERE recurring_rule_id = ? AND board_id = ?
                """,
                (rid, board_id),
            )


def compute_group_progress(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Derive each parent group's progress as the simple integer average of its active children."""
    children_by_parent: dict[str, list[int]] = {}
    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None:
            children_by_parent.setdefault(str(pid), []).append(int(t.get("progress", 0)))
    for t in tasks:
        if t.get("kind") == "group":
            vals = children_by_parent.get(str(t["id"]))
            if vals:
                t["progress"] = round(sum(vals) / len(vals))
    return tasks


def fetch_all_users(conn: sqlite3.Connection, *, include_email: bool = False) -> list[dict[str, Any]]:
    cols = "id, username, display_name, role, color, chat_handle" + (", email" if include_email else "")
    rows = conn.execute(f"SELECT {cols} FROM users ORDER BY id ASC").fetchall()
    return [row_to_user(r) for r in rows]


def fetch_all_task_types(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT id, name, names_json, color, sort_order FROM task_types ORDER BY sort_order ASC, id ASC"
    ).fetchall()
    return [row_to_task_type(r) for r in rows]


def row_to_board(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "rev": int(row["rev"]),
        "sort_order": int(row["sort_order"]),
        "archived": row["archived_at"] is not None,
        "archived_at": row["archived_at"],
        "is_default": int(row["id"]) == DEFAULT_BOARD_ID,
    }


def fetch_boards(conn: sqlite3.Connection, *, include_archived: bool = True) -> list[dict[str, Any]]:
    where = "" if include_archived else "WHERE archived_at IS NULL"
    rows = conn.execute(
        f"SELECT id, name, rev, sort_order, archived_at FROM boards {where} ORDER BY sort_order ASC, id ASC"
    ).fetchall()
    return [row_to_board(r) for r in rows]


def fetch_active_board_ids(conn: sqlite3.Connection) -> list[int]:
    """Boards that background jobs (snapshots, recurring tasks, reminders) still work on."""
    rows = conn.execute("SELECT id FROM boards WHERE archived_at IS NULL ORDER BY sort_order ASC, id ASC")
    return [int(r[0]) for r in rows.fetchall()]


def fetch_board(conn: sqlite3.Connection, board_id: int) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT id, name, rev, sort_order, archived_at FROM boards WHERE id = ?", (board_id,)
    ).fetchone()
    return row_to_board(row) if row is not None else None


def require_board(conn: sqlite3.Connection, board_id: int, *, writable: bool = False) -> dict[str, Any]:
    """The board, or 404. With `writable`, an archived board answers 409 BOARD_ARCHIVED."""
    board = fetch_board(conn, board_id)
    if board is None:
        raise AppError(404, "BOARD_NOT_FOUND", f"Board {board_id} not found")
    if writable and board["archived"]:
        raise AppError(409, "BOARD_ARCHIVED", "This board is archived and cannot be changed")
    return board


def fetch_all_tasks(conn: sqlite3.Connection, board_id: int) -> list[dict[str, Any]]:
    """Fetch one board's active (non-archived) tasks ordered deterministically."""
    rows = conn.execute(
        """
        SELECT id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
               start_date, duration_days, row_index, lane_index, lanes,
               recurring_rule_id, occurrence_date,
               reminder_enabled, reminder_note, custom_fields_json
        FROM tasks
        WHERE archived_at IS NULL AND board_id = ?
        ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END,
                 row_index ASC, lane_index ASC, start_date ASC, id ASC
        """,
        (board_id,),
    ).fetchall()
    tasks = [row_to_task(r) for r in rows]
    hydrate_tasks(conn, board_id, tasks)
    return compute_group_progress(tasks)


def fetch_archived_tasks(conn: sqlite3.Connection, board_id: int) -> list[dict[str, Any]]:
    rows = conn.execute(
        """
        SELECT id, kind, parent_id, name, type_id, owner_id, status, progress, is_milestone, note,
               start_date, duration_days, row_index, lane_index, lanes,
               recurring_rule_id, occurrence_date,
               reminder_enabled, reminder_note, custom_fields_json,
               archived_at, archive_batch_id
        FROM tasks
        WHERE archived_at IS NOT NULL AND board_id = ?
        ORDER BY archived_at DESC, id ASC
        """,
        (board_id,),
    ).fetchall()
    tasks = [row_to_archived_task(r) for r in rows]
    hydrate_tasks(conn, board_id, tasks)
    return tasks


def count_archived_tasks(conn: sqlite3.Connection, board_id: int) -> int:
    return int(
        conn.execute(
            "SELECT COUNT(*) FROM tasks WHERE archived_at IS NOT NULL AND board_id = ?", (board_id,)
        ).fetchone()[0]
    )


def get_board_rev(conn: sqlite3.Connection, board_id: int) -> int:
    """Each board has its own revision counter: an edit on one never conflicts with another."""
    row = conn.execute("SELECT rev FROM boards WHERE id = ?", (board_id,)).fetchone()
    if row is None:
        raise AppError(404, "BOARD_NOT_FOUND", f"Board {board_id} not found")
    return int(row[0])


def bump_board_rev(conn: sqlite3.Connection, board_id: int) -> int:
    new_rev = get_board_rev(conn, board_id) + 1
    conn.execute("UPDATE boards SET rev = ? WHERE id = ?", (new_rev, board_id))
    return new_rev


def check_expected_rev(conn: sqlite3.Connection, board_id: int, expected_rev: int | None) -> int:
    """Gate of every board write: the board must exist, be active and be at the caller's revision."""
    require_board(conn, board_id, writable=True)
    current_rev = get_board_rev(conn, board_id)
    if expected_rev is not None and expected_rev != current_rev:
        raise AppError(
            409,
            "BOARD_CONFLICT",
            "Board was modified by another session",
            extra={"board_rev": current_rev, "tasks": fetch_all_tasks(conn, board_id)},
        )
    return current_rev


def ensure_daily_snapshot(conn: sqlite3.Connection, board_id: int) -> int | None:
    """Create today's automatic daily snapshot of one board if none exists yet and its tasks changed."""
    today = today_in_tz().isoformat()
    exists = conn.execute(
        "SELECT 1 FROM snapshots WHERE kind = 'daily' AND snapshot_date = ? AND board_id = ? LIMIT 1",
        (today, board_id),
    ).fetchone()
    if exists is not None:
        return None

    active_tasks = fetch_all_tasks(conn, board_id)
    if not active_tasks:
        return None

    latest = conn.execute(
        "SELECT payload_json FROM snapshots WHERE board_id = ? ORDER BY id DESC LIMIT 1", (board_id,)
    ).fetchone()
    if latest is not None:
        try:
            prev_tasks = json.loads(latest["payload_json"]).get("tasks", [])
            if prev_tasks == active_tasks:
                return None
        except (ValueError, TypeError):
            pass

    hol_data = load_holidays_data()
    payload = {
        "tasks": active_tasks,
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
        ) VALUES (?, ?, ?, NULL, 'System', ?, 'daily', ?)
        """,
        (
            board_id,
            now_iso_in_tz(),
            today,
            f"daily-{today}",
            json.dumps(payload, ensure_ascii=False),
        ),
    )
    assert cur.lastrowid is not None
    return int(cur.lastrowid)


def fetch_dependencies(
    conn: sqlite3.Connection, board_id: int, *, include_archived: bool = False
) -> list[dict[str, Any]]:
    """A board's Finish-to-Start links whose two tasks are both on the board and not archived.

    `include_archived` also returns the links of archived tasks: they come back with the task,
    so a new link must not form a loop with them either.

    Links of archived tasks stay stored and come back with the task; links of deleted tasks are
    removed by `prune_orphan_dependencies`.
    """
    rows = conn.execute(
        """
        SELECT d.id, d.predecessor_id, d.successor_id, d.lag_days
        FROM task_dependencies d
        JOIN tasks p ON p.id = d.predecessor_id AND p.board_id = d.board_id
        JOIN tasks s ON s.id = d.successor_id AND s.board_id = d.board_id
        WHERE d.board_id = ? AND (? OR (p.archived_at IS NULL AND s.archived_at IS NULL))
        ORDER BY d.id ASC
        """,
        (board_id, 1 if include_archived else 0),
    ).fetchall()
    return [
        {
            "id": int(r["id"]),
            "predecessor_id": str(r["predecessor_id"]),
            "successor_id": str(r["successor_id"]),
            "lag_days": int(r["lag_days"]),
        }
        for r in rows
    ]


def prune_orphan_dependencies(conn: sqlite3.Connection, board_id: int) -> None:
    """Drop links whose predecessor or successor no longer exists on the board at all."""
    conn.execute(
        """
        DELETE FROM task_dependencies
        WHERE board_id = ?
          AND (
              predecessor_id NOT IN (SELECT id FROM tasks WHERE board_id = ?)
              OR successor_id NOT IN (SELECT id FROM tasks WHERE board_id = ?)
          )
        """,
        (board_id, board_id, board_id),
    )


def replace_dependencies(conn: sqlite3.Connection, board_id: int, deps: Any, now_iso: str) -> None:
    """Make a board's links equal to `deps` (from a snapshot or a backup), keeping only usable ones."""
    task_ids = {str(r[0]) for r in conn.execute("SELECT id FROM tasks WHERE board_id = ?", (board_id,))}
    conn.execute("DELETE FROM task_dependencies WHERE board_id = ?", (board_id,))
    seen: set[tuple[str, str]] = set()
    for dep in deps if isinstance(deps, list) else []:
        if not isinstance(dep, dict):
            continue
        pred, succ = str(dep.get("predecessor_id") or ""), str(dep.get("successor_id") or "")
        lag = dep.get("lag_days", 0)
        if isinstance(lag, bool) or not isinstance(lag, int) or not 0 <= lag <= 365:
            lag = 0
        if pred == succ or pred not in task_ids or succ not in task_ids or (pred, succ) in seen:
            continue
        seen.add((pred, succ))
        conn.execute(
            """
            INSERT OR IGNORE INTO task_dependencies (
                board_id, predecessor_id, successor_id, lag_days, created_at
            ) VALUES (?, ?, ?, ?, ?)
            """,
            (board_id, pred, succ, lag, now_iso),
        )


def persist_task_layout(conn: sqlite3.Connection, tasks: list[dict[str, Any]], updated_at: str) -> None:
    """Persist layout fields, touching `updated_at` ONLY for rows whose layout actually changed."""
    conn.executemany(
        """
        UPDATE tasks
        SET start_date = ?, duration_days = ?, row_index = ?, lane_index = ?, lanes = ?, updated_at = ?
        WHERE id = ?
          AND (
              start_date != ?
              OR duration_days != ?
              OR row_index != ?
              OR lane_index != ?
              OR lanes != ?
          )
        """,
        [
            (
                t["start_date"],
                int(t["duration_days"]),
                int(t["row_index"]),
                int(t["lane_index"]),
                int(t["lanes"]),
                updated_at,
                t["id"],
                t["start_date"],
                int(t["duration_days"]),
                int(t["row_index"]),
                int(t["lane_index"]),
                int(t["lanes"]),
            )
            for t in tasks
        ],
    )


DEFAULT_TASK_TYPES = [
    ("調査", "调查", "Research", "#8ab4f8", 0),
    ("準備", "准备", "Preparation", "#f6c177", 1),
    ("コード", "开发", "Coding", "#7fcf9b", 2),
    ("テスト", "测试", "Testing", "#d0aef0", 3),
]

# Password of the demo members created by the unattended `SEED_DEMO_DATA=true` path (dev / demo only).
DEMO_MEMBER_PASSWORD = "user123"


def is_setup_required(conn: sqlite3.Connection) -> bool:
    """True until the first account exists (fresh install without ADMIN_PASSWORD)."""
    return conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0


def create_initial_admin(
    conn: sqlite3.Connection,
    *,
    username: str,
    display_name: str,
    password: str,
    seed_demo: bool,
    demo_member_password: str | None = None,
) -> int:
    """Create the first administrator, the default task types and (optionally) the demo board.

    `demo_member_password=None` gives demo members a random password nobody knows, so they
    cannot sign in until an administrator sets one.
    """
    import secrets

    from backend.core.auth import hash_password

    now_iso = now_iso_in_tz()

    cur = conn.execute(
        """
        INSERT INTO users (username, display_name, password_hash, role, color, chat_handle, created_at)
        VALUES (?, ?, ?, 'admin', '#e5484d', '', ?)
        """,
        (username, display_name, hash_password(password), now_iso),
    )
    assert cur.lastrowid is not None
    admin_id = int(cur.lastrowid)

    type_ids: list[int] = []
    for name_ja, name_zh, name_en, color, sort_order in DEFAULT_TASK_TYPES:
        names = {"ja": name_ja, "zh": name_zh, "en": name_en}
        c = conn.execute(
            "INSERT INTO task_types (name, names_json, color, sort_order) VALUES (?, ?, ?, ?)",
            (name_ja, json.dumps(names, ensure_ascii=False), color, sort_order),
        )
        assert c.lastrowid is not None
        type_ids.append(int(c.lastrowid))

    if not seed_demo:
        return admin_id

    member_hash = hash_password(demo_member_password or secrets.token_urlsafe(32))
    demo_members = [
        ("member_a", "メンバーA", member_hash, "user", "#0e9bd8"),
        ("member_b", "メンバーB", member_hash, "user", "#2f9e6b"),
        ("member_c", "メンバーC", member_hash, "user", "#8b5cf6"),
    ]
    user_ids: dict[str, int] = {"admin": admin_id}
    for uname, dname, phash, role, color in demo_members:
        c = conn.execute(
            """
            INSERT INTO users (username, display_name, password_hash, role, color, chat_handle, created_at)
            VALUES (?, ?, ?, ?, ?, '', ?)
            """,
            (uname, dname, phash, role, color, now_iso),
        )
        assert c.lastrowid is not None
        user_ids[uname] = int(c.lastrowid)

    t_inv, t_prep, t_code, t_test = type_ids
    holidays = load_working_calendar()
    today = today_in_tz()
    base = prev_working_day(today, holidays)

    def wd(offset: int) -> str:
        return shift_working_days(base, offset, holidays).isoformat()

    def seed_uuid(key: str) -> str:
        return str(uuid.uuid5(uuid.NAMESPACE_DNS, f"worklog-gantt.seed.{key}"))

    g_auth_id = seed_uuid("g_auth")
    t_auth_1_id = seed_uuid("t_auth_1")
    g_ops_id = seed_uuid("g_ops")

    seed_tasks: list[dict[str, Any]] = [
        {
            "id": g_auth_id,
            "kind": "group",
            "parent_id": None,
            "name": "認証基盤刷新",
            "type_id": None,
            "owner_id": user_ids["admin"],
            "status": "in_progress",
            "note": "認証・権限管理の全面刷新マイルストーン",
            "start_date": wd(-4),
            "duration_days": 14,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 2,
        },
        {
            "id": t_auth_1_id,
            "kind": "task",
            "parent_id": g_auth_id,
            "name": "現行仕様調査",
            "type_id": t_inv,
            "owner_id": user_ids["member_a"],
            "status": "done",
            "note": "既存セッション方式と権限一覧の棚卸し完了",
            "start_date": wd(-4),
            "duration_days": 3,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_auth_2"),
            "kind": "task",
            "parent_id": g_auth_id,
            "name": "DB・認証設計",
            "type_id": t_prep,
            "owner_id": user_ids["admin"],
            "status": "done",
            "note": "SQLite WAL + HttpOnly Cookie構成で確定",
            "start_date": wd(-1),
            "duration_days": 3,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_auth_3"),
            "kind": "task",
            "parent_id": g_auth_id,
            "name": "バックエンド実装",
            "type_id": t_code,
            "owner_id": user_ids["member_b"],
            "status": "in_progress",
            "note": "RBACとスナップショットAPIを実装中",
            "start_date": wd(2),
            "duration_days": 5,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_auth_4"),
            "kind": "task",
            "parent_id": g_auth_id,
            "name": "結合テスト",
            "type_id": t_test,
            "owner_id": user_ids["member_c"],
            "status": "todo",
            "note": "境界値と権限テストケースを実施予定",
            "start_date": wd(7),
            "duration_days": 3,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_auth_5"),
            "kind": "task",
            "parent_id": g_auth_id,
            "name": "フロント画面対応",
            "type_id": t_code,
            "owner_id": user_ids["member_a"],
            "status": "in_progress",
            "note": "ログイン画面・管理モーダル実装中",
            "start_date": wd(0),
            "duration_days": 6,
            "row_index": 0,
            "lane_index": 1,
            "lanes": 1,
        },
        {
            "id": g_ops_id,
            "kind": "group",
            "parent_id": None,
            "name": "運用自動化・バックアップ",
            "type_id": None,
            "owner_id": user_ids["member_b"],
            "status": "todo",
            "note": "日次ローリングバックアップとリストア手順の整備",
            "start_date": wd(1),
            "duration_days": 10,
            "row_index": 1,
            "lane_index": 0,
            "lanes": 2,
        },
        {
            "id": seed_uuid("t_ops_1"),
            "kind": "task",
            "parent_id": g_ops_id,
            "name": "要件ヒアリング",
            "type_id": t_inv,
            "owner_id": user_ids["member_c"],
            "status": "in_progress",
            "note": "保持日数30日・復旧手順の要件確認中",
            "start_date": wd(1),
            "duration_days": 2,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_ops_2"),
            "kind": "task",
            "parent_id": g_ops_id,
            "name": "バックアップ構築",
            "type_id": t_code,
            "owner_id": user_ids["member_b"],
            "status": "todo",
            "note": "SQLiteオンラインバックアップとJSON出力対応",
            "start_date": wd(3),
            "duration_days": 4,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_ops_3"),
            "kind": "task",
            "parent_id": g_ops_id,
            "name": "復旧リハーサル",
            "type_id": t_test,
            "owner_id": user_ids["admin"],
            "status": "todo",
            "note": "DB・JSON両形式からの復元テスト",
            "start_date": wd(7),
            "duration_days": 4,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_ops_4"),
            "kind": "task",
            "parent_id": g_ops_id,
            "name": "運用手順書作成",
            "type_id": t_prep,
            "owner_id": user_ids["member_a"],
            "status": "todo",
            "note": "Docker運用と障害対応マニュアル",
            "start_date": wd(4),
            "duration_days": 4,
            "row_index": 0,
            "lane_index": 1,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_tmp_1"),
            "kind": "task",
            "parent_id": None,
            "name": "障害調査対応",
            "type_id": t_inv,
            "owner_id": user_ids["admin"],
            "status": "done",
            "note": "ログ解析と暫定パッチ適用済み",
            "start_date": wd(-3),
            "duration_days": 2,
            "row_index": 2,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_tmp_2"),
            "kind": "task",
            "parent_id": None,
            "name": "祝日データ整備",
            "type_id": t_prep,
            "owner_id": user_ids["member_c"],
            "status": "in_progress",
            "note": "年末年始および法定祝日JSONの反映",
            "start_date": wd(1),
            "duration_days": 3,
            "row_index": 2,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": seed_uuid("t_tmp_3"),
            "kind": "task",
            "parent_id": None,
            "name": "リリース前性能確認",
            "type_id": t_test,
            "owner_id": user_ids["member_a"],
            "status": "todo",
            "note": "長期スケジュール描画の負荷計測",
            "start_date": wd(5),
            "duration_days": 3,
            "row_index": 3,
            "lane_index": 0,
            "lanes": 1,
        },
    ]

    validate_board(seed_tasks, holidays)
    compact_board(seed_tasks)

    for t in seed_tasks:
        default_prog = 100 if t["status"] == "done" else (50 if t["status"] == "in_progress" else 0)
        prog = int(t.get("progress", default_prog))
        conn.execute(
            """
            INSERT INTO tasks (
                id, kind, parent_id, name, type_id, owner_id, status, progress, note,
                start_date, duration_days, row_index, lane_index, lanes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                t["id"],
                t["kind"],
                t["parent_id"],
                t["name"],
                t["type_id"],
                t["owner_id"],
                t["status"],
                prog,
                t["note"],
                t["start_date"],
                t["duration_days"],
                t["row_index"],
                t["lane_index"],
                t["lanes"],
                now_iso,
                now_iso,
            ),
        )

    sync_parent_progress(conn)

    # Seed 1 initial Push snapshot dated 5 days earlier so history viewing works out of the box
    snap_dt = datetime.now(get_tz()) - timedelta(days=5)
    snap_date = snap_dt.date().isoformat()
    snap_created_at = snap_dt.isoformat(timespec="seconds")

    snap_tasks = copy.deepcopy(fetch_all_tasks(conn, DEFAULT_BOARD_ID))
    for st in snap_tasks:
        st["status"] = "in_progress" if st["id"] == t_auth_1_id else "todo"
        st["progress"] = 50 if st["id"] == t_auth_1_id else 0
    compute_group_progress(snap_tasks)

    hol_data = load_holidays_data()
    snap_payload = {
        "tasks": snap_tasks,
        "users": fetch_all_users(conn),
        "task_types": fetch_all_task_types(conn),
        "holidays": hol_data["holidays"],
        "holiday_names": hol_data["holiday_names"],
        "special_workdays": hol_data["special_workdays"],
        "work_week": hol_data["work_week"],
        "special_workday_names": hol_data["special_workday_names"],
    }
    conn.execute(
        """
        INSERT INTO snapshots (
            created_at, snapshot_date, created_by, created_by_name, memo, kind, payload_json
        ) VALUES (?, ?, ?, ?, ?, 'manual', ?)
        """,
        (
            snap_created_at,
            snap_date,
            admin_id,
            display_name,
            "初回計画 / 初始计划",
            json.dumps(snap_payload, ensure_ascii=False),
        ),
    )
    return admin_id


def init_db() -> None:
    db_path = get_db_path()
    resolved = db_path.resolve()
    with DB_LOCK:
        if db_path.exists() and db_path.stat().st_size > 0:
            # Refuse a newer database before this release creates or changes anything in the data
            # directory; the check opens the file read-only.
            probe = sqlite3.connect(f"{db_path.resolve().as_uri()}?mode=ro", uri=True, timeout=30.0)
            try:
                assert_schema_not_newer(probe)
            except sqlite3.DatabaseError as exc:
                raise SchemaVersionError(f"{db_path.name} is not a readable SQLite database: {exc}") from exc
            finally:
                probe.close()

        db_path.parent.mkdir(parents=True, exist_ok=True)
        get_backups_dir().mkdir(parents=True, exist_ok=True)
        ensure_holidays_file()

        conn = _open_raw_connection(db_path)
        try:
            stored_version = read_schema_version(conn)
            backup_name = ""
            if stored_version is not None and stored_version < SCHEMA_VERSION:
                try:
                    backup_name = _write_pre_upgrade_backup(db_path, stored_version).name
                except Exception as exc:
                    raise SchemaVersionError(
                        f"Could not write the pre-upgrade backup ({exc}); the database was not changed. "
                        "Check free space and permissions of the backups directory."
                    ) from exc
                logger.warning(
                    "Upgrading database schema %s -> %s; rollback copy is backups/%s",
                    stored_version,
                    SCHEMA_VERSION,
                    backup_name,
                )
            conn.execute("PRAGMA journal_mode = WAL")
            try:
                run_migrations(conn)
                conn.commit()
            except SchemaVersionError:
                raise
            except Exception as exc:
                # Any failure, not just SQLite errors: a malformed legacy row can raise ValueError.
                conn.rollback()
                hint = (
                    f" Roll back by restoring backups/{backup_name} over {db_path.name} "
                    "and starting the previous release."
                    if backup_name
                    else ""
                )
                raise SchemaVersionError(f"Database migration failed: {exc}.{hint}") from exc
            _clear_upgrade_marker()
            if get_admin_password() and is_setup_required(conn):
                try:
                    validate_env_admin_password(get_admin_password())
                except ValueError as exc:
                    logger.warning("ADMIN_PASSWORD is weak (%s); change it after first sign-in", exc)
            # Unattended install: ADMIN_PASSWORD creates the first admin. Without it the database
            # stays empty and the UI shows the first-run setup wizard (POST /api/setup).
            if is_setup_required(conn) and get_admin_password():
                create_initial_admin(
                    conn,
                    username=get_admin_username(),
                    display_name=get_admin_username(),
                    password=get_admin_password(),
                    seed_demo=get_seed_demo_data(),
                    demo_member_password=DEMO_MEMBER_PASSWORD,
                )
            conn.commit()
        finally:
            conn.close()
        _INITIALIZED_PATHS.add(resolved)


def ensure_db_ready() -> None:
    db_path = get_db_path()
    resolved = db_path.resolve()
    if resolved in _INITIALIZED_PATHS and db_path.exists():
        return
    init_db()


def mark_db_uninitialized(db_path: Path | None = None) -> None:
    target = (db_path or get_db_path()).resolve()
    with DB_LOCK:
        _INITIALIZED_PATHS.discard(target)


@contextmanager
def get_connection() -> Generator[sqlite3.Connection]:
    ensure_db_ready()
    conn = _open_raw_connection(get_db_path())
    try:
        yield conn
    finally:
        conn.close()
