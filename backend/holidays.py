from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from datetime import date
from pathlib import Path
from typing import Any

from backend.config import get_holidays_path
from backend.errors import AppError

DEFAULT_HOLIDAYS: list[str] = [
    "2026-12-29",
    "2026-12-30",
    "2026-12-31",
    "2027-01-01",
    "2027-01-11",
]

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_LOCK = threading.Lock()
# Cache keyed by resolved path -> (mtime_ns, size, ino, holidays)
_CACHE: dict[Path, tuple[int, int, int, list[str]]] = {}


def validate_holidays(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        raise AppError(400, "INVALID_HOLIDAYS", "Holidays must be a JSON array of YYYY-MM-DD strings")
    result: set[str] = set()
    for item in raw:
        if not isinstance(item, str) or not _DATE_RE.match(item):
            raise AppError(400, "INVALID_HOLIDAYS", f"Invalid holiday date: {item!r}")
        try:
            date.fromisoformat(item)
        except ValueError as exc:
            raise AppError(400, "INVALID_HOLIDAYS", f"Invalid calendar date: {item!r}") from exc
        result.add(item)
    return sorted(result)


def _atomic_write_json(path: Path, data: list[str]) -> None:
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
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def ensure_holidays_file(path: Path | None = None) -> Path:
    target = path or get_holidays_path()
    with _LOCK:
        if not target.exists():
            _atomic_write_json(target, list(DEFAULT_HOLIDAYS))
            _CACHE.pop(target.resolve(), None)
    return target


def load_holidays(path: Path | None = None) -> list[str]:
    target = path or get_holidays_path()
    if not target.exists():
        ensure_holidays_file(target)

    resolved = target.resolve()
    with _LOCK:
        try:
            st = target.stat()
        except FileNotFoundError:
            _atomic_write_json(target, list(DEFAULT_HOLIDAYS))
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
            return list(cached[3])

        try:
            raw = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise AppError(400, "INVALID_HOLIDAYS", f"Failed to parse holidays.json: {exc}") from exc

        holidays = validate_holidays(raw)
        _CACHE[resolved] = (st.st_mtime_ns, st.st_size, st.st_ino, holidays)
        return list(holidays)


def save_holidays(holidays_raw: Any, path: Path | None = None) -> list[str]:
    holidays = validate_holidays(holidays_raw)
    target = path or get_holidays_path()
    with _LOCK:
        _atomic_write_json(target, holidays)
        st = target.stat()
        _CACHE[target.resolve()] = (st.st_mtime_ns, st.st_size, st.st_ino, holidays)
    return list(holidays)
