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
    """Initial admin password for unattended installs; empty means "use the first-run setup wizard"."""
    return os.environ.get("ADMIN_PASSWORD", "")


def get_session_ttl_days() -> int:
    try:
        return max(1, int(os.environ.get("SESSION_TTL_DAYS", "30")))
    except ValueError:
        return 30


def get_seed_demo_data() -> bool:
    return os.environ.get("SEED_DEMO_DATA", "false").strip().lower() in ("1", "true", "yes", "on")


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


def get_share_links_enabled() -> bool:
    """Read-only share links and iCal feeds answer without a session, so they are opt-in."""
    return os.environ.get("SHARE_LINKS_ENABLED", "false").strip().lower() in ("1", "true", "yes", "on")


def get_allow_private_webhooks() -> bool:
    return os.environ.get("ALLOW_PRIVATE_WEBHOOKS", "false").strip().lower() in ("1", "true", "yes", "on")


_BUILD_VERSION_FILE = Path(__file__).resolve().parent.parent.parent / ".build_version"
_PROCESS_START_TIME = datetime.now(get_tz()).strftime("%Y-%m-%d %H:%M")


def get_semver() -> str:
    """Release version (`MAJOR.MINOR.PATCH`) baked into the code."""
    from backend import __version__

    return __version__


def get_build_time() -> str:
    """Build time (`YYYY-MM-DD HH:MM`) from `APP_VERSION` env, the image's `.build_version`, or process start.

    Older images wrote the stamp with a leading `v`; it is accepted and stripped.
    """
    raw = os.environ.get("APP_VERSION", "").strip()
    if not raw:
        try:
            if _BUILD_VERSION_FILE.is_file():
                raw = _BUILD_VERSION_FILE.read_text(encoding="utf-8").strip()
        except OSError:
            raw = ""
    return raw.removeprefix("v").strip() or _PROCESS_START_TIME


def get_app_version() -> str:
    """Label shown in the UI: `v<semver> (<build time>)`."""
    return f"v{get_semver()} ({get_build_time()})"


MAX_DB_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MiB
MAX_JSON_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MiB
MAX_CSV_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MiB
MAX_ICAL_BYTES = 5 * 1024 * 1024  # 5 MiB
