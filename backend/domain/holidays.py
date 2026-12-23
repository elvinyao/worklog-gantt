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

from backend.core.config import MAX_ICAL_BYTES, get_holidays_path
from backend.core.errors import AppError
from backend.domain.jp_holidays import DEFAULT_COMPANY_HOLIDAYS, JP_STATUTORY_HOLIDAYS

DEFAULT_HOLIDAYS_STRUCTURED: dict[str, list[dict[str, str]]] = {
    "statutory": [dict(x) for x in JP_STATUTORY_HOLIDAYS],
    "company": [dict(x) for x in DEFAULT_COMPANY_HOLIDAYS],
}
DEFAULT_HOLIDAYS: list[str] = sorted(
    {x["date"] for x in JP_STATUTORY_HOLIDAYS} | {x["date"] for x in DEFAULT_COMPANY_HOLIDAYS}
)

DEFAULT_GOOGLE_ICS_URL = (
    "https://calendar.google.com/calendar/ical/"
    "ja.japanese%23holiday%40group.v.calendar.google.com/public/basic.ics"
)

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SLASH_DATE_RE = re.compile(r"^(\d{4})/(\d{1,2})/(\d{1,2})$")
_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})$")
_LOCK = threading.Lock()
# Cache keyed by resolved path -> (mtime_ns, size, ino, structured_payload)
_CACHE: dict[Path, tuple[int, int, int, dict[str, Any]]] = {}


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


def validate_holiday_entries(raw: Any, error_code: str = "INVALID_HOLIDAYS") -> list[dict[str, str]]:
    if not isinstance(raw, list):
        raise AppError(400, error_code, "Holiday entries must be a JSON array")
    by_date: dict[str, str] = {}
    for item in raw:
        if isinstance(item, str):
            d = _validate_iso_date(item, error_code)
            by_date.setdefault(d, "")
        elif isinstance(item, dict):
            d = _validate_iso_date(item.get("date"), error_code)
            name = item.get("name", "")
            if name is None:
                name = ""
            if not isinstance(name, str):
                raise AppError(400, error_code, f"Invalid holiday name for {d}")
            cleaned = name.strip()
            if d not in by_date or cleaned:
                by_date[d] = cleaned
        else:
            raise AppError(400, error_code, f"Invalid holiday entry: {item!r}")
    return [{"date": d, "name": by_date[d]} for d in sorted(by_date)]


def build_holidays_response(
    statutory: list[dict[str, str]],
    company: list[dict[str, str]],
) -> dict[str, Any]:
    names: dict[str, str] = {}
    dates: set[str] = set()
    for entry in statutory:
        d = entry["date"]
        dates.add(d)
        if entry["name"]:
            names[d] = entry["name"]
    for entry in company:
        d = entry["date"]
        dates.add(d)
        if entry["name"]:
            names[d] = entry["name"]
    return {
        "holidays": sorted(dates),
        "holiday_names": names,
        "statutory": [dict(x) for x in statutory],
        "company": [dict(x) for x in company],
    }


def parse_raw_holidays_file(raw: Any) -> dict[str, Any]:
    if isinstance(raw, list):
        dates = validate_holidays(raw)
        company = [{"date": d, "name": ""} for d in dates]
        return build_holidays_response([], company)
    if isinstance(raw, dict):
        if "statutory" not in raw and "company" not in raw:
            raise AppError(
                400,
                "INVALID_HOLIDAYS",
                "Structured holidays object must contain 'statutory' or 'company'",
            )
        statutory = validate_holiday_entries(raw.get("statutory", []))
        company = validate_holiday_entries(raw.get("company", []))
        return build_holidays_response(statutory, company)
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
    return {
        "holidays": list(payload["holidays"]),
        "holiday_names": dict(payload["holiday_names"]),
        "statutory": [dict(x) for x in payload["statutory"]],
        "company": [dict(x) for x in payload["company"]],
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


def save_holidays(holidays_raw: Any, path: Path | None = None) -> list[str]:
    """Legacy list save: writes a flat YYYY-MM-DD JSON array to holidays.json."""
    holidays = validate_holidays(holidays_raw)
    payload = build_holidays_response([], [{"date": d, "name": ""} for d in holidays])
    target = path or get_holidays_path()
    with _LOCK:
        _atomic_write_json(target, holidays)
        st = target.stat()
        _CACHE[target.resolve()] = (st.st_mtime_ns, st.st_size, st.st_ino, payload)
    return list(holidays)


def save_holidays_structured(
    statutory_raw: Any,
    company_raw: Any,
    path: Path | None = None,
) -> dict[str, Any]:
    statutory = validate_holiday_entries(statutory_raw)
    company = validate_holiday_entries(company_raw)
    payload = build_holidays_response(statutory, company)
    target = path or get_holidays_path()
    disk_obj = {"statutory": statutory, "company": company}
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
        entries.append({"date": iso_date, "name": name})

    if not entries:
        raise AppError(400, "INVALID_CSV", "No valid holiday rows found in CSV")

    resolved_target = target
    if resolved_target == "auto":
        resolved_target = "statutory" if slash_count > 0 and slash_count >= iso_count else "company"

    current = load_holidays_data(path)
    merged_map = {e["date"]: e["name"] for e in current[resolved_target]}
    for e in entries:
        merged_map[e["date"]] = e["name"]
    merged_list = [{"date": d, "name": merged_map[d]} for d in sorted(merged_map)]

    if resolved_target == "statutory":
        updated = save_holidays_structured(merged_list, current["company"], path)
    else:
        updated = save_holidays_structured(current["statutory"], merged_list, path)

    updated["target"] = resolved_target
    updated["imported_count"] = len(entries)
    return updated


def _unescape_ical_text(value: str) -> str:
    return (
        value.replace("\\n", " ")
        .replace("\\N", " ")
        .replace("\\,", ",")
        .replace("\\;", ";")
        .replace("\\\\", "\\")
        .strip()
    )


def parse_ical_holidays(ics_text: str) -> list[dict[str, str]]:
    # RFC 5545 line unfolding
    unfolded = re.sub(r"\r?\n[ \t]", "", ics_text)
    lines = unfolded.splitlines()

    in_event = False
    dtstart: str | None = None
    summary: str = ""
    description: str | None = None
    by_date: dict[str, str] = {}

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
                include = True
                if description is not None and description != "":
                    desc_low = description.lower()
                    if "銀行休業日" in description or "行事" in description or "observance" in desc_low:
                        include = False
                    elif "祝日" in description or "holiday" in desc_low:
                        include = True
                    else:
                        include = False
                if include:
                    by_date[dtstart] = summary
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
            description = _unescape_ical_text(val_part)

    return [{"date": d, "name": by_date[d]} for d in sorted(by_date)]


def _read_resp_limited(resp: Any, max_bytes: int) -> bytes:
    try:
        data = resp.read(max_bytes + 1)
    except TypeError:
        data = resp.read()
    if len(data) > max_bytes:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", "Holiday iCal feed exceeds size limit")
    return bytes(data)


def sync_google_holidays(path: Path | None = None) -> dict[str, Any]:
    url = os.environ.get("GOOGLE_HOLIDAYS_ICS_URL") or DEFAULT_GOOGLE_ICS_URL
    parsed_url = urllib.parse.urlsplit(url)
    if parsed_url.scheme not in ("http", "https") or not parsed_url.netloc:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", "Invalid Google Calendar holiday URL")
    req = urllib.request.Request(url, headers={"User-Agent": "worklog-gantt/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            status = getattr(resp, "status", 200)
            if status and int(status) >= 400:
                raise AppError(502, "HOLIDAY_SYNC_FAILED", f"Google Calendar returned HTTP {status}")
            raw_bytes = _read_resp_limited(resp, MAX_ICAL_BYTES)
    except AppError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        raise AppError(
            502,
            "HOLIDAY_SYNC_FAILED",
            f"Failed to fetch Google Calendar holidays: {exc}",
        ) from exc

    try:
        ics_text = raw_bytes.decode("utf-8", errors="replace")
    except Exception as exc:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", f"Failed to decode iCal feed: {exc}") from exc

    parsed = parse_ical_holidays(ics_text)
    if not parsed:
        raise AppError(502, "HOLIDAY_SYNC_FAILED", "No holidays found in Google Calendar iCal feed")

    current = load_holidays_data(path)
    updated = save_holidays_structured(parsed, current["company"], path)
    updated["synced_count"] = len(parsed)
    return updated
