from __future__ import annotations

import os
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_INITIAL_DATA_DIR_ENV = os.environ.get("DATA_DIR")
DATA_DIR = Path(_INITIAL_DATA_DIR_ENV if _INITIAL_DATA_DIR_ENV is not None else "./data")

_TZ_FALLBACKS = {
    "Asia/Tokyo": timezone(timedelta(hours=9)),
    "Asia/Shanghai": timezone(timedelta(hours=8)),
    "UTC": timezone.utc,
}


def get_data_dir() -> Path:
    env_val = os.environ.get("DATA_DIR")
    if env_val is not None and env_val != _INITIAL_DATA_DIR_ENV:
        return Path(env_val)
    return Path(DATA_DIR)


def get_db_path() -> Path:
    return get_data_dir() / "wbs.db"


def get_holidays_path() -> Path:
    return get_data_dir() / "holidays.json"


def get_backups_dir() -> Path:
    return get_data_dir() / "backups"


def get_tz_name() -> str:
    return os.environ.get("TZ", "Asia/Tokyo") or "Asia/Tokyo"


def get_tz() -> ZoneInfo | timezone:
    name = get_tz_name()
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError:
        return _TZ_FALLBACKS.get(name, timezone.utc)


def today_in_tz() -> date:
    return datetime.now(get_tz()).date()


def now_iso_in_tz() -> str:
    return datetime.now(get_tz()).isoformat(timespec="seconds")


def get_backup_retention_days() -> int:
    try:
        return max(0, int(os.environ.get("BACKUP_RETENTION_DAYS", "30")))
    except ValueError:
        return 30


def get_admin_username() -> str:
    return os.environ.get("ADMIN_USERNAME", "admin") or "admin"


def get_admin_password() -> str:
    return os.environ.get("ADMIN_PASSWORD", "admin123") or "admin123"


def get_session_ttl_days() -> int:
    try:
        return max(1, int(os.environ.get("SESSION_TTL_DAYS", "30")))
    except ValueError:
        return 30


def get_seed_demo_data() -> bool:
    return os.environ.get("SEED_DEMO_DATA", "true").strip().lower() in ("1", "true", "yes", "on")
