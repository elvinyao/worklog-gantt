from __future__ import annotations

import os
from datetime import UTC, date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_INITIAL_DATA_DIR_ENV = os.environ.get("DATA_DIR")
DATA_DIR = Path(_INITIAL_DATA_DIR_ENV if _INITIAL_DATA_DIR_ENV is not None else "./data")

_TZ_FALLBACKS = {
    "Asia/Tokyo": timezone(timedelta(hours=9)),
    "Asia/Shanghai": timezone(timedelta(hours=8)),
    "UTC": UTC,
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
        return _TZ_FALLBACKS.get(name, UTC)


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


def get_trust_proxy_headers() -> bool:
    return os.environ.get("TRUST_PROXY_HEADERS", "false").strip().lower() in ("1", "true", "yes", "on")


def get_cookie_secure_mode() -> str:
    """Return 'true', 'false', or 'auto' for session cookie Secure attribute."""
    raw = os.environ.get("COOKIE_SECURE", "auto").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return "true"
    if raw in ("0", "false", "no", "off"):
        return "false"
    return "auto"


def get_allow_private_webhooks() -> bool:
    return os.environ.get("ALLOW_PRIVATE_WEBHOOKS", "false").strip().lower() in ("1", "true", "yes", "on")


MAX_DB_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MiB
MAX_JSON_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MiB
MAX_CSV_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MiB
MAX_ICAL_BYTES = 5 * 1024 * 1024  # 5 MiB
