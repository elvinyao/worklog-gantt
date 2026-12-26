from __future__ import annotations

import contextlib
import csv
import io
import json
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path
from typing import Any

from backend.core.config import MAX_ICAL_BYTES, get_holidays_path, now_iso_in_tz
from backend.core.errors import AppError
from backend.core.netguard import NO_REDIRECT_OPENER, check_outbound_url, is_valid_http_url
from backend.domain.jp_holidays import DEFAULT_COMPANY_HOLIDAYS, JP_STATUTORY_HOLIDAYS
from backend.domain.scheduler import DEFAULT_WORK_WEEK, WorkingCalendar

VALID_STATUTORY_SOURCES = ("google", "csv", "builtin")
VALID_COMPANY_TYPES = ("holiday", "workday")
MAX_EXTRA_OBSERVANCES = 50
MAX_EXTRA_OBSERVANCE_LEN = 60

# Country presets: public Google holiday calendars (English names except Japan).
# Key = ISO 3166 region code shown in the UI, value = Google calendar id prefix.
HOLIDAY_FEED_PRESETS: dict[str, str] = {
    "JP": "ja.japanese",
    "US": "en.usa",
    "GB": "en.uk",
    "CN": "en.china",
    "KR": "en.south_korea",
    "SG": "en.singapore",
    "IN": "en.indian",
    "DE": "en.german",
    "FR": "en.french",
    "AU": "en.australian",
    "CA": "en.canadian",
}
DEFAULT_ICAL_PRESET = "JP"
CUSTOM_ICAL_PRESET = "custom"
MAX_ICAL_URL_LEN = 500
# An event counts as a holiday when the first line of its DESCRIPTION is one of these
# (Google marks nationwide days "Public holiday" and everything else "Observance" or
# "Public holiday in <regions>"). Events without a description always count.
DEFAULT_PUBLIC_CATEGORIES: tuple[str, ...] = ("祝日", "国民の祝日", "Public holiday", "National holiday")

DEFAULT_SYNC_CONFIG: dict[str, Any] = {
    "statutory_source": "google",
    "ical_preset": DEFAULT_ICAL_PRESET,
    "ical_url": "",
    "public_categories": list(DEFAULT_PUBLIC_CATEGORIES),
    "google_extra_observances": [],
    "last_synced_at": "",
}


def _copy_sync_config(sc: dict[str, Any]) -> dict[str, Any]:
    return {
        "statutory_source": sc["statutory_source"],
        "ical_preset": sc["ical_preset"],
        "ical_url": sc["ical_url"],
        "public_categories": list(sc["public_categories"]),
        "google_extra_observances": list(sc["google_extra_observances"]),
        "last_synced_at": sc["last_synced_at"],
    }


DEFAULT_HOLIDAYS_STRUCTURED: dict[str, Any] = {
    "sync_config": dict(DEFAULT_SYNC_CONFIG),
    "statutory": [dict(x) for x in JP_STATUTORY_HOLIDAYS],
    "company": [{**dict(x), "type": "holiday"} for x in DEFAULT_COMPANY_HOLIDAYS],
}
DEFAULT_HOLIDAYS: list[str] = sorted(
    {x["date"] for x in JP_STATUTORY_HOLIDAYS} | {x["date"] for x in DEFAULT_COMPANY_HOLIDAYS}
)


def google_holiday_feed_url(calendar_prefix: str) -> str:
    return (
        "https://calendar.google.com/calendar/ical/"
        f"{calendar_prefix}%23holiday%40group.v.calendar.google.com/public/basic.ics"
    )


DEFAULT_GOOGLE_ICS_URL = google_holiday_feed_url(HOLIDAY_FEED_PRESETS[DEFAULT_ICAL_PRESET])

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SLASH_DATE_RE = re.compile(r"^(\d{4})/(\d{1,2})/(\d{1,2})$")
_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})$")
_LOCK = threading.Lock()
# Cache keyed by resolved path -> (mtime_ns, size, ino, structured_payload)
_CACHE: dict[Path, tuple[int, int, int, dict[str, Any]]] = {}

_COMPANY_TYPE_ALIASES: dict[str, str] = {
    "holiday": "holiday",
    "off": "holiday",
    "休日": "holiday",
    "会社休日": "holiday",
    "休假": "holiday",
    "公司休假": "holiday",
    "workday": "workday",
    "work": "workday",
    "特別出勤": "workday",
    "特别出勤": "workday",
    "出勤": "workday",
}


def _validate_iso_date(item: Any, error_code: str = "INVALID_HOLIDAYS") -> str:
    if not isinstance(item, str) or not _DATE_RE.match(item):
        raise AppError(400, error_code, f"Invalid holiday date: {item!r}")
    try:
        date.fromisoformat(item)
    except ValueError as exc:
        raise AppError(400, error_code, f"Invalid calendar date: {item!r}") from exc
    return item


def validate_holidays(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        raise AppError(400, "INVALID_HOLIDAYS", "Holidays must be a JSON array of YYYY-MM-DD strings")
    result: set[str] = set()
    for item in raw:
        result.add(_validate_iso_date(item))
    return sorted(result)


def validate_holiday_entries(raw: Any, error_code: str = "INVALID_HOLIDAYS") -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        raise AppError(400, error_code, "Holiday entries must be a JSON array")
    by_date: dict[str, dict[str, Any]] = {}
    for item in raw:
        if isinstance(item, str):
            d = _validate_iso_date(item, error_code)
            by_date.setdefault(d, {"date": d, "name": ""})
        elif isinstance(item, dict):
            d = _validate_iso_date(item.get("date"), error_code)
            name = item.get("name", "")
            if name is None:
                name = ""
            if not isinstance(name, str):
                raise AppError(400, error_code, f"Invalid holiday name for {d}")
            cleaned = name.strip()
            entry: dict[str, Any] = {"date": d, "name": cleaned}
            if bool(item.get("extra")):
                entry["extra"] = True
            if d not in by_date or cleaned:
                by_date[d] = entry
        else:
            raise AppError(400, error_code, f"Invalid holiday entry: {item!r}")
    return [dict(by_date[d]) for d in sorted(by_date)]


def validate_company_entries(raw: Any, error_code: str = "INVALID_HOLIDAYS") -> list[dict[str, str]]:
    if not isinstance(raw, list):
        raise AppError(400, error_code, "Company holiday entries must be a JSON array")
    by_date: dict[str, dict[str, str]] = {}
    for item in raw:
        if isinstance(item, str):
            d = _validate_iso_date(item, error_code)
            by_date.setdefault(d, {"date": d, "name": "", "type": "holiday"})
        elif isinstance(item, dict):
            d = _validate_iso_date(item.get("date"), error_code)
            name = item.get("name", "")
            if name is None:
                name = ""
            if not isinstance(name, str):
                raise AppError(400, error_code, f"Invalid holiday name for {d}")
            raw_type = item.get("type", "holiday")
            if raw_type is None or raw_type == "":
                norm_type = "holiday"
            elif isinstance(raw_type, str) and raw_type.strip().lower() in VALID_COMPANY_TYPES:
                norm_type = raw_type.strip().lower()
            else:
                raise AppError(
                    400,
                    error_code,
                    f"Invalid company entry type for {d}: {raw_type!r} (expected 'holiday' or 'workday')",
                )
            by_date[d] = {"date": d, "name": name.strip(), "type": norm_type}
        else:
            raise AppError(400, error_code, f"Invalid company holiday entry: {item!r}")
    return [dict(by_date[d]) for d in sorted(by_date)]


def validate_extra_observances(
    raw: Any, error_code: str = "INVALID_HOLIDAYS", *, field: str = "google_extra_observances"
) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        items: list[Any] = [p for p in re.split(r"[,、\n]+", raw) if p.strip()]
    elif isinstance(raw, list):
        items = raw
    else:
        raise AppError(400, error_code, f"{field} must be a list of strings")
    result: list[str] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, str):
            raise AppError(400, error_code, "Each extra observance entry must be a string")
        cleaned = item.strip()
        if not cleaned:
            continue
        if len(cleaned) > MAX_EXTRA_OBSERVANCE_LEN:
            raise AppError(
                400,
                error_code,
                f"Extra observance keyword exceeds {MAX_EXTRA_OBSERVANCE_LEN} characters",
            )
        if cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    if len(result) > MAX_EXTRA_OBSERVANCES:
        raise AppError(400, error_code, f"At most {MAX_EXTRA_OBSERVANCES} extra observances allowed")
    return result


def validate_sync_config(
    raw: Any,
    *,
    base: dict[str, Any] | None = None,
    error_code: str = "INVALID_HOLIDAYS",
) -> dict[str, Any]:
    src_base = base or DEFAULT_SYNC_CONFIG
    merged = {
        "statutory_source": src_base.get("statutory_source", "google"),
        "ical_preset": src_base.get("ical_preset", DEFAULT_ICAL_PRESET),
        "ical_url": str(src_base.get("ical_url") or ""),
        "public_categories": list(src_base.get("public_categories", DEFAULT_PUBLIC_CATEGORIES)),
        "google_extra_observances": list(src_base.get("google_extra_observances", [])),
        "last_synced_at": str(src_base.get("last_synced_at") or ""),
    }
    if raw is None:
        return merged
    if not isinstance(raw, dict):
        raise AppError(400, error_code, "sync_config must be an object")

    if "statutory_source" in raw and raw["statutory_source"] is not None:
        src = str(raw["statutory_source"]).strip().lower()
        if src not in VALID_STATUTORY_SOURCES:
            raise AppError(400, error_code, f"Invalid statutory_source: {raw['statutory_source']!r}")
        merged["statutory_source"] = src

    if "google_extra_observances" in raw:
        merged["google_extra_observances"] = validate_extra_observances(
            raw.get("google_extra_observances"), error_code
        )

    if "public_categories" in raw and raw["public_categories"] is not None:
        # An empty list is meaningful: every event of the feed counts as a holiday.
        merged["public_categories"] = validate_extra_observances(
            raw["public_categories"], error_code, field="public_categories"
        )

    if "ical_url" in raw and raw["ical_url"] is not None:
        if not isinstance(raw["ical_url"], str) or len(raw["ical_url"]) > MAX_ICAL_URL_LEN:
            raise AppError(400, error_code, "ical_url must be a string of reasonable length")
        merged["ical_url"] = raw["ical_url"].strip()

    if "ical_preset" in raw and raw["ical_preset"] is not None:
        preset = str(raw["ical_preset"]).strip()
        if preset.lower() == CUSTOM_ICAL_PRESET:
            preset = CUSTOM_ICAL_PRESET
        elif preset.upper() in HOLIDAY_FEED_PRESETS:
            preset = preset.upper()
        else:
            raise AppError(400, error_code, f"Unknown holiday feed preset: {raw['ical_preset']!r}")
        merged["ical_preset"] = preset

    # Shape only here (this also runs when holidays.json is read); the outbound guard that blocks
    # internal targets runs at fetch time in sync_ical_holidays().
    if merged["ical_url"]:
        if not is_valid_http_url(merged["ical_url"]):
            raise AppError(400, error_code, "ical_url must be a valid http:// or https:// URL")
    elif merged["ical_preset"] == CUSTOM_ICAL_PRESET:
        raise AppError(400, error_code, "ical_url is required for a custom holiday feed")

    if "last_synced_at" in raw and raw["last_synced_at"] is not None:
        if not isinstance(raw["last_synced_at"], str):
            raise AppError(400, error_code, "last_synced_at must be a string")
        merged["last_synced_at"] = raw["last_synced_at"].strip()

    return merged


def validate_work_week(raw: Any, error_code: str = "INVALID_HOLIDAYS") -> list[int]:
    """Worked weekdays as sorted `date.weekday()` numbers (0 = Monday ... 6 = Sunday).

    `None` means the default Monday-to-Friday week. At least one day must be worked, or no task
    could ever be scheduled.
    """
    if raw is None:
        return sorted(DEFAULT_WORK_WEEK)
    if not isinstance(raw, list) or not raw:
        raise AppError(400, error_code, "work_week must be a non-empty list of weekdays (0 = Monday)")
    days: set[int] = set()
    for item in raw:
        if isinstance(item, bool) or not isinstance(item, int) or not 0 <= item <= 6:
            raise AppError(400, error_code, "work_week entries must be integers from 0 (Mon) to 6 (Sun)")
        days.add(item)
    return sorted(days)


def build_holidays_response(
    statutory: list[dict[str, Any]],
    company: list[dict[str, str]],
    sync_config: dict[str, Any] | None = None,
    work_week: list[int] | None = None,
) -> dict[str, Any]:
    sc = validate_sync_config(sync_config)
    week = validate_work_week(work_week)
    workday_dates: set[str] = set()
    workday_names: dict[str, str] = {}
    for entry in company:
        if entry.get("type") == "workday":
            d = entry["date"]
            workday_dates.add(d)
            if entry.get("name"):
                workday_names[d] = entry["name"]

    names: dict[str, str] = {}
    dates: set[str] = set()
    for entry in statutory:
        d = entry["date"]
        if d in workday_dates:
            continue
        dates.add(d)
        if entry.get("name"):
            names[d] = str(entry["name"])
    for entry in company:
        if entry.get("type") == "workday":
            continue
        d = entry["date"]
        dates.add(d)
        if entry.get("name"):
            names[d] = entry["name"]

    return {
        "holidays": sorted(dates),
        "holiday_names": names,
        "special_workdays": sorted(workday_dates),
        "special_workday_names": workday_names,
        "work_week": week,
        "statutory": [dict(x) for x in statutory],
        "company": [dict(x) for x in company],
        "sync_config": _copy_sync_config(sc),
    }


def parse_raw_holidays_file(raw: Any) -> dict[str, Any]:
    if isinstance(raw, list):
        dates = validate_holidays(raw)
        company = [{"date": d, "name": "", "type": "holiday"} for d in dates]
        return build_holidays_response([], company)
    if isinstance(raw, dict):
        if "statutory" not in raw and "company" not in raw and "sync_config" not in raw:
            raise AppError(
                400,
                "INVALID_HOLIDAYS",
                "Structured holidays object must contain 'statutory', 'company', or 'sync_config'",
            )
        statutory = validate_holiday_entries(raw.get("statutory", []))
        company = validate_company_entries(raw.get("company", []))
        sync_config = validate_sync_config(raw.get("sync_config"))
        return build_holidays_response(
            statutory, company, sync_config, validate_work_week(raw.get("work_week"))
        )
    raise AppError(
        400,
        "INVALID_HOLIDAYS",
        "holidays.json must be a JSON array or {statutory, company} object",
    )


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".holidays-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _clone_payload(payload: dict[str, Any]) -> dict[str, Any]:
    sc = payload["sync_config"]
    return {
        "holidays": list(payload["holidays"]),
        "holiday_names": dict(payload["holiday_names"]),
        "special_workdays": list(payload["special_workdays"]),
        "special_workday_names": dict(payload["special_workday_names"]),
        "work_week": list(payload["work_week"]),
        "statutory": [dict(x) for x in payload["statutory"]],
        "company": [dict(x) for x in payload["company"]],
        "sync_config": _copy_sync_config(sc),
    }


def ensure_holidays_file(path: Path | None = None) -> Path:
    target = path or get_holidays_path()
    with _LOCK:
        if not target.exists():
            _atomic_write_json(target, DEFAULT_HOLIDAYS_STRUCTURED)
            _CACHE.pop(target.resolve(), None)
    return target


def load_holidays_data(path: Path | None = None) -> dict[str, Any]:
    target = path or get_holidays_path()
    if not target.exists():
        ensure_holidays_file(target)

    resolved = target.resolve()
    with _LOCK:
        try:
            st = target.stat()
        except FileNotFoundError:
            _atomic_write_json(target, DEFAULT_HOLIDAYS_STRUCTURED)
            st = target.stat()

        cached = _CACHE.get(resolved)
        now_ns = time.time_ns()
        # Guard against Linux coarse mtime ticks (~4ms) on rapid external edits of identical byte length.
        is_racy = abs(now_ns - st.st_mtime_ns) < 50_000_000
        if (
            cached
            and not is_racy
            and cached[0] == st.st_mtime_ns
            and cached[1] == st.st_size
            and cached[2] == st.st_ino
        ):
            return _clone_payload(cached[3])

        try:
            raw = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AppError(400, "INVALID_HOLIDAYS", f"Failed to parse holidays.json: {exc}") from exc

        parsed = parse_raw_holidays_file(raw)
        _CACHE[resolved] = (st.st_mtime_ns, st.st_size, st.st_ino, parsed)
        return _clone_payload(parsed)


def load_holidays(path: Path | None = None) -> list[str]:
    return load_holidays_data(path)["holidays"]


def load_working_calendar(path: Path | None = None) -> WorkingCalendar:
    data = load_holidays_data(path)
    return WorkingCalendar(
        holidays=frozenset(data["holidays"]),
        workdays=frozenset(data["special_workdays"]),
        work_week=frozenset(data["work_week"]),
    )


def save_holidays(holidays_raw: Any, path: Path | None = None) -> list[str]:
    """Legacy list save: writes a flat YYYY-MM-DD JSON array to holidays.json."""
    holidays = validate_holidays(holidays_raw)
    company = [{"date": d, "name": "", "type": "holiday"} for d in holidays]
    payload = build_holidays_response([], company)
    target = path or get_holidays_path()
    # A flat list cannot hold a working week: when one is configured, keep the structured form
    # so replacing the holiday list does not silently reset it to Monday-Friday.
    raw_existing: Any = None
    with contextlib.suppress(OSError, ValueError):  # no file yet, or not JSON: nothing to keep
        raw_existing = json.loads(target.read_text(encoding="utf-8"))
    if isinstance(raw_existing, dict) and raw_existing.get("work_week") is not None:
        save_holidays_structured([], company, target)
        return list(holidays)
    with _LOCK:
        _atomic_write_json(target, holidays)
        st = target.stat()
        _CACHE[target.resolve()] = (st.st_mtime_ns, st.st_size, st.st_ino, payload)
    return list(holidays)


def save_holidays_structured(
    statutory_raw: Any,
    company_raw: Any,
    path: Path | None = None,
    *,
    sync_config: Any = None,
    work_week: Any = None,
) -> dict[str, Any]:
    """Write the structured holidays file; `sync_config` / `work_week` left out keep their value."""
    statutory = validate_holiday_entries(statutory_raw)
    company = validate_company_entries(company_raw)
    target = path or get_holidays_path()

    existing_sc: dict[str, Any] = dict(DEFAULT_SYNC_CONFIG)
    existing_week: list[int] | None = None
    if target.exists():
        with contextlib.suppress(Exception):
            raw_existing = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(raw_existing, dict) and isinstance(raw_existing.get("sync_config"), dict):
                existing_sc = validate_sync_config(raw_existing["sync_config"])
            if isinstance(raw_existing, dict) and raw_existing.get("work_week") is not None:
                existing_week = validate_work_week(raw_existing["work_week"])

    resolved_sc = (
        validate_sync_config(sync_config, base=existing_sc) if sync_config is not None else existing_sc
    )
    resolved_week = validate_work_week(work_week) if work_week is not None else existing_week
    payload = build_holidays_response(statutory, company, resolved_sc, resolved_week)
    disk_obj: dict[str, Any] = {
        "sync_config": payload["sync_config"],
        "statutory": statutory,
        "company": company,
    }
    if payload["work_week"] != sorted(DEFAULT_WORK_WEEK):
        disk_obj["work_week"] = payload["work_week"]
    with _LOCK:
        _atomic_write_json(target, disk_obj)
        st = target.stat()
        _CACHE[target.resolve()] = (st.st_mtime_ns, st.st_size, st.st_ino, payload)
    return _clone_payload(payload)


def _decode_csv_bytes(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp932"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    raise AppError(400, "INVALID_CSV", "Unable to decode CSV as UTF-8 or Shift_JIS (cp932)")


def _parse_csv_date(cell: str) -> tuple[str | None, str | None]:
    s = cell.strip()
    m_slash = _SLASH_DATE_RE.match(s)
    if m_slash:
        try:
            d = date(int(m_slash.group(1)), int(m_slash.group(2)), int(m_slash.group(3)))
            return d.isoformat(), "slash"
        except ValueError:
            return None, None
    m_iso = _ISO_DATE_RE.match(s)
    if m_iso:
        try:
            d = date(int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3)))
            return d.isoformat(), "iso"
        except ValueError:
            return None, None
    return None, None


def import_holidays_csv(
    raw: bytes | str,
    *,
    target: str = "auto",
    path: Path | None = None,
) -> dict[str, Any]:
    if target not in ("auto", "statutory", "company"):
        raise AppError(400, "INVALID_CSV", f"Invalid CSV import target: {target!r}")

    text = _decode_csv_bytes(raw) if isinstance(raw, (bytes, bytearray)) else str(raw)
    reader = csv.reader(io.StringIO(text))

    entries: list[dict[str, str]] = []
    slash_count = 0
    iso_count = 0
    seen_non_empty = 0

    for row in reader:
        if not row or all(not c.strip() for c in row):
            continue
        seen_non_empty += 1
        first = row[0].strip()
        iso_date, fmt = _parse_csv_date(first)
        if iso_date is None:
            # Allow a single header row at the top (e.g. 国民の祝日・休日月日,国民の祝日・休日名称)
            if seen_non_empty == 1:
                continue
            raise AppError(400, "INVALID_CSV", f"Invalid date in CSV row {seen_non_empty}: {first!r}")
        if fmt == "slash":
            slash_count += 1
        else:
            iso_count += 1
        name = row[1].strip() if len(row) > 1 else ""
        entry: dict[str, str] = {"date": iso_date, "name": name}
        if len(row) > 2 and row[2].strip():
            raw_t = row[2].strip()
            mapped_t = _COMPANY_TYPE_ALIASES.get(raw_t.lower()) or _COMPANY_TYPE_ALIASES.get(raw_t)
            if mapped_t is None:
                raise AppError(
                    400, "INVALID_CSV", f"Invalid holiday type in CSV row {seen_non_empty}: {raw_t!r}"
                )
            entry["type"] = mapped_t
        entries.append(entry)

    if not entries:
        raise AppError(400, "INVALID_CSV", "No valid holiday rows found in CSV")

    resolved_target = target
    if resolved_target == "auto":
        resolved_target = "statutory" if slash_count > 0 and slash_count >= iso_count else "company"

    current = load_holidays_data(path)

    if resolved_target == "statutory":
        # Full replace statutory list (matches Google sync semantics; avoids stale remnants)
        deduped = {e["date"]: e["name"] for e in entries}
        replaced_list = [{"date": d, "name": deduped[d]} for d in sorted(deduped)]
        next_sc = {
            **current["sync_config"],
            "statutory_source": "csv",
            "last_synced_at": now_iso_in_tz(),
        }
        updated = save_holidays_structured(replaced_list, current["company"], path, sync_config=next_sc)
    else:
        merged_map: dict[str, dict[str, str]] = {e["date"]: dict(e) for e in current["company"]}
        for e in entries:
            merged_map[e["date"]] = {
                "date": e["date"],
                "name": e["name"],
                "type": e.get("type", "holiday"),
            }
        merged_list = [merged_map[d] for d in sorted(merged_map)]
        updated = save_holidays_structured(
            current["statutory"],
            merged_list,
            path,
            sync_config=current["sync_config"],
        )

    updated["target"] = resolved_target
    updated["imported_count"] = len(entries)
    return updated


_PUBLIC_HOLIDAY_DESCRIPTIONS: frozenset[str] = frozenset(c.lower() for c in DEFAULT_PUBLIC_CATEGORIES)


def _unescape_ical_text(value: str, *, keep_newlines: bool = False) -> str:
    nl = "\n" if keep_newlines else " "
    return (
        value.replace("\\n", nl)
        .replace("\\N", nl)
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
        .strip()
    )


def _description_category(description: str | None) -> str:
    """Return the first line of an iCal DESCRIPTION (Google Calendar's category line)."""
    if not description:
        return ""
    for line in description.splitlines():
        stripped = line.strip()
        if stripped:
            return stripped
    return ""


def _is_public_holiday(description: str | None, categories: frozenset[str] | None) -> bool:
    """`categories` None = built-in defaults; an empty set = every event counts."""
    category = _description_category(description)
    if not category:
        return True
    if categories is None:
        return category.lower() in _PUBLIC_HOLIDAY_DESCRIPTIONS
    return not categories or category.lower() in categories


def _matches_extra_observance(summary: str, description: str | None, extra_keywords: list[str]) -> bool:
    if not extra_keywords:
        return False
    targets = (summary.lower(), _description_category(description).lower())
    return any(kw in target for kw in extra_keywords for target in targets)


def parse_ical_holidays(
    ics_text: str,
    *,
    extra_observances: list[str] | None = None,
    public_categories: list[str] | None = None,
) -> list[dict[str, Any]]:
    categories = (
        None
        if public_categories is None
        else frozenset(c.strip().lower() for c in public_categories if c and c.strip())
    )
    # RFC 5545 line unfolding
    unfolded = re.sub(r"\r?\n[ \t]", "", ics_text)
    lines = unfolded.splitlines()
    extra_keywords = [kw.strip().lower() for kw in (extra_observances or []) if kw and kw.strip()]

    in_event = False
    dtstart: str | None = None
    summary: str = ""
    description: str | None = None
    by_date: dict[str, dict[str, Any]] = {}

    for line in lines:
        stripped = line.strip()
        if stripped == "BEGIN:VEVENT":
            in_event = True
            dtstart = None
            summary = ""
            description = None
            continue
        if stripped == "END:VEVENT":
            if in_event and dtstart:
                if _is_public_holiday(description, categories):
                    # Genuine statutory holiday always takes precedence on the same date
                    by_date[dtstart] = {"date": dtstart, "name": summary}
                elif _matches_extra_observance(summary, description, extra_keywords):
                    existing = by_date.get(dtstart)
                    if existing is None or existing.get("extra"):
                        by_date[dtstart] = {"date": dtstart, "name": summary, "extra": True}
            in_event = False
            continue
        if not in_event or ":" not in line:
            continue

        key_part, val_part = line.split(":", 1)
        key_upper = key_part.split(";", 1)[0].strip().upper()
        if key_upper == "DTSTART":
            m = re.match(r"^(\d{4})(\d{2})(\d{2})", val_part.strip())
            if m:
                try:
                    dtstart = date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
                except ValueError:
                    dtstart = None
        elif key_upper == "SUMMARY":
            summary = _unescape_ical_text(val_part)
        elif key_upper == "DESCRIPTION":
            description = _unescape_ical_text(val_part, keep_newlines=True)

    return [dict(by_date[d]) for d in sorted(by_date)]


def _read_resp_limited(resp: Any, max_bytes: int) -> bytes:
    try:
        data = resp.read(max_bytes + 1)
    except TypeError:
        data = resp.read()
    if len(data) > max_bytes:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", "Holiday iCal feed exceeds size limit")
    return bytes(data)


def redact_sync_config_for(user: dict[str, Any] | None, payload: dict[str, Any]) -> dict[str, Any]:
    """A custom feed address can carry a private calendar token: only administrators get to see it."""
    if user and user.get("role") == "admin":
        return payload
    sc = payload.get("sync_config")
    if not isinstance(sc, dict) or not sc.get("ical_url"):
        return payload
    return {**payload, "sync_config": {**sc, "ical_url": ""}}


def resolve_holiday_feed_url(sync_config: dict[str, Any]) -> tuple[str, bool]:
    """Return (url, is_custom). The GOOGLE_HOLIDAYS_ICS_URL override applies to the default preset only."""
    preset = sync_config.get("ical_preset", DEFAULT_ICAL_PRESET)
    if preset == CUSTOM_ICAL_PRESET:
        return str(sync_config.get("ical_url") or ""), True
    if preset == DEFAULT_ICAL_PRESET:
        return os.environ.get("GOOGLE_HOLIDAYS_ICS_URL") or DEFAULT_GOOGLE_ICS_URL, False
    return google_holiday_feed_url(HOLIDAY_FEED_PRESETS[preset]), False


_ORIG_URLOPEN = urllib.request.urlopen


def sync_ical_holidays(
    path: Path | None = None,
    *,
    extra_observances: list[str] | None = None,
    source: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Replace the statutory list from the configured iCal feed.

    `source` may override `ical_preset`, `ical_url` and `public_categories`; like
    `extra_observances`, overrides are saved only when the sync succeeds.
    """
    current = load_holidays_data(path)
    overrides: dict[str, Any] = {k: v for k, v in (source or {}).items() if v is not None}
    if extra_observances is not None:
        overrides["google_extra_observances"] = extra_observances
    effective = validate_sync_config(overrides, base=current["sync_config"])
    effective_extras = list(effective["google_extra_observances"])

    url, is_custom = resolve_holiday_feed_url(effective)
    parsed_url = urllib.parse.urlsplit(url)
    if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", "Invalid holiday feed URL")
    # A feed address typed by an administrator gets the same outbound guard as webhooks:
    # blocked internal targets, DNS re-checked, redirects refused. Unit tests patch urlopen.
    is_live_http = urllib.request.urlopen is _ORIG_URLOPEN
    if is_custom:
        ok, reason = check_outbound_url(url, resolve_dns=is_live_http, field="ical_url", kind="holiday feed")
        if not ok:
            raise AppError(400, "INVALID_HOLIDAYS", reason)
    req = urllib.request.Request(url, headers={"User-Agent": "worklog-gantt/1.0"})
    try:
        opener_ctx = (
            NO_REDIRECT_OPENER.open(req, timeout=15)
            if (is_custom and is_live_http)
            else urllib.request.urlopen(req, timeout=15)
        )
        with opener_ctx as resp:
            status = getattr(resp, "status", 200)
            if status and int(status) >= 400:
                raise AppError(502, "HOLIDAY_SYNC_FAILED", f"Holiday feed returned HTTP {status}")
            raw_bytes = _read_resp_limited(resp, MAX_ICAL_BYTES)
    except AppError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise AppError(
            502,
            "HOLIDAY_SYNC_FAILED",
            f"Failed to fetch the holiday feed: {exc}",
        ) from exc

    try:
        ics_text = raw_bytes.decode("utf-8", errors="replace")
    except Exception as exc:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", f"Failed to decode iCal feed: {exc}") from exc

    parsed = parse_ical_holidays(
        ics_text,
        extra_observances=effective_extras,
        public_categories=effective["public_categories"],
    )
    if not parsed:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", "No holidays found in the iCal feed")

    next_sc = {
        **effective,
        "statutory_source": "google",
        "last_synced_at": now_iso_in_tz(),
    }
    updated = save_holidays_structured(parsed, current["company"], path, sync_config=next_sc)
    updated["synced_count"] = len(parsed)
    return updated


# Former name, kept for callers and tests written before feeds became configurable.
sync_google_holidays = sync_ical_holidays
