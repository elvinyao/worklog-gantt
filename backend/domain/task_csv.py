"""Task CSV import: turn a spreadsheet export into task rows ready to be placed on a board.

The column set is the one `buildTasksCsv()` writes (frontend/js/core/csv.js), so a board
exported to CSV can be edited and imported again. Only `name` and `start_date` are required.
This module only reads and checks the file; `backend/api/board.py` places and stores the rows.
"""

from __future__ import annotations

import csv
import io
from datetime import date, timedelta
from typing import Any

from backend.core.errors import AppError
from backend.domain.scheduler import (
    MAX_DURATION_DAYS,
    WorkingCalendar,
    end_date,
    is_working_day,
    next_working_day,
    working_day_diff,
)

MAX_IMPORT_ROWS = 1000
MAX_IMPORT_NAME_LEN = 200
MAX_IMPORT_NOTE_LEN = 4000
MAX_REPORTED_ERRORS = 50

REQUIRED_COLUMNS = ("name", "start_date")
KNOWN_COLUMNS = (
    "kind",
    "parent",
    "name",
    "type",
    "owner",
    "status",
    "progress",
    "start_date",
    "end_date",
    "duration_days",
    "milestone",
    "note",
)
_TRUE_WORDS = {"1", "true", "yes", "y", "x", "✓"}
_FALSE_WORDS = {"", "0", "false", "no", "n"}
_STATUSES = {"todo", "in_progress", "done"}
_FORMULA_LEAD = ("=", "+", "-", "@")


def _decode(data: bytes | str) -> str:
    text: str | None = data.lstrip("\ufeff") if isinstance(data, str) else None
    if text is None:
        assert isinstance(data, bytes)
        for enc in ("utf-8-sig", "cp932"):
            try:
                text = data.decode(enc)
                break
            except UnicodeDecodeError:
                continue
    if text is None:
        raise AppError(400, "INVALID_CSV", "Unable to decode CSV as UTF-8 or Shift_JIS (cp932)")
    # A NUL means a binary file (a spreadsheet saved as .xlsx, a UTF-16 export), not a CSV.
    if "\x00" in text:
        raise AppError(400, "INVALID_CSV", "The file is not a text CSV (save it as CSV UTF-8)")
    return text


def _cell(raw: Any) -> str:
    text = str(raw or "").strip()
    # The export puts an apostrophe in front of cells a spreadsheet would run as a formula.
    if len(text) > 1 and text[0] == "'" and text[1] in _FORMULA_LEAD:
        text = text[1:]
    return text


def _parse_day(text: str) -> date | None:
    parts = text.replace("/", "-").split("-")
    if len(parts) != 3:
        return None
    try:
        return date(int(parts[0]), int(parts[1]), int(parts[2]))
    except ValueError:
        return None


def parse_task_csv(
    data: bytes | str,
    *,
    users: list[dict[str, Any]],
    task_types: list[dict[str, Any]],
    calendar: WorkingCalendar,
    default_owner_id: int,
) -> dict[str, Any]:
    """Return `{"rows": [...], "errors": [{"row", "message"}], "adjusted": n}`.

    `rows` is only meaningful when `errors` is empty. `row` numbers are 1-based file lines
    (the header is line 1). `adjusted` counts start dates moved to the next working day.
    """
    try:
        reader = csv.reader(io.StringIO(_decode(data), newline=""))
        table = [r for r in reader if any(str(c).strip() for c in r)]
    except csv.Error as exc:
        raise AppError(400, "INVALID_CSV", f"Unreadable CSV: {exc}") from exc
    if not table:
        raise AppError(400, "INVALID_CSV", "The CSV file is empty")

    header = [str(h).strip().lower().replace(" ", "_") for h in table[0]]
    missing = [c for c in REQUIRED_COLUMNS if c not in header]
    if missing:
        raise AppError(400, "INVALID_CSV", f"Missing column(s): {', '.join(missing)}")
    if len(table) - 1 > MAX_IMPORT_ROWS:
        raise AppError(400, "INVALID_CSV", f"At most {MAX_IMPORT_ROWS} rows can be imported at once")
    col = {name: header.index(name) for name in KNOWN_COLUMNS if name in header}

    user_by_key: dict[str, int] = {}
    for u in users:
        for key in (u.get("display_name"), u.get("username")):  # username wins on a clash
            if key:
                user_by_key[str(key).strip().lower()] = int(u["id"])
    type_by_key: dict[str, int] = {}
    for tp in task_types:
        for key in (*(tp.get("names") or {}).values(), tp.get("name")):
            if key:
                type_by_key.setdefault(str(key).strip().lower(), int(tp["id"]))

    rows: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    adjusted = 0

    for line_no, raw in enumerate(table[1:], start=2):
        problems: list[str] = []

        def get(name: str, raw: list[str] = raw) -> str:
            idx = col.get(name)
            return _cell(raw[idx]) if idx is not None and idx < len(raw) else ""

        name = get("name")
        if not name:
            problems.append("name is empty")
        elif len(name) > MAX_IMPORT_NAME_LEN:
            problems.append(f"name is longer than {MAX_IMPORT_NAME_LEN} characters")

        parent = get("parent")
        kind = get("kind").lower() or "task"
        if kind not in ("group", "task"):
            problems.append(f"kind must be 'group' or 'task', not {kind!r}")
        elif kind == "group" and parent:
            problems.append("a group cannot have a parent")

        type_id = None
        type_text = get("type")
        if type_text and kind != "group":
            type_id = type_by_key.get(type_text.lower())
            if type_id is None:
                problems.append(f"unknown task type {type_text!r}")

        owner_id = default_owner_id
        owner_text = get("owner")
        if owner_text:
            found = user_by_key.get(owner_text.lower())
            if found is None:
                problems.append(f"unknown owner {owner_text!r}")
            else:
                owner_id = found

        status = get("status").lower().replace(" ", "_") or "todo"
        if status not in _STATUSES:
            problems.append(f"status must be todo, in_progress or done, not {status!r}")

        progress = 100 if status == "done" else 0
        progress_text = get("progress").rstrip("%").strip()
        if progress_text:
            try:
                progress = int(float(progress_text))
            except ValueError:
                progress = -1
            if not 0 <= progress <= 100:
                problems.append("progress must be a number from 0 to 100")

        milestone_text = get("milestone").lower()
        if milestone_text not in _TRUE_WORDS | _FALSE_WORDS:
            problems.append(f"milestone must be 1 or 0, not {milestone_text!r}")
        is_milestone = milestone_text in _TRUE_WORDS and kind != "group"

        note = get("note")
        if len(note) > MAX_IMPORT_NOTE_LEN:
            problems.append(f"note is longer than {MAX_IMPORT_NOTE_LEN} characters")

        start = _parse_day(get("start_date"))
        duration = 1
        if start is None:
            problems.append("start_date must be a date like 2027-01-31")
        else:
            if not is_working_day(start, calendar):
                start = next_working_day(start, calendar)
                adjusted += 1
            duration_text = get("duration_days")
            end_text = get("end_date")
            if duration_text:
                try:
                    duration = int(float(duration_text))
                except ValueError:
                    duration = 0
                if not 1 <= duration <= MAX_DURATION_DAYS:
                    problems.append(f"duration_days must be a whole number from 1 to {MAX_DURATION_DAYS}")
            elif end_text:
                end = _parse_day(end_text)
                if end is None or end < start:
                    problems.append("end_date must be a date on or after start_date")
                else:
                    # An end on a day off counts up to the last working day before it.
                    while end > start and not is_working_day(end, calendar):
                        end -= timedelta(days=1)
                    duration = max(1, working_day_diff(start, end, calendar) + 1)
                    if duration > MAX_DURATION_DAYS:
                        problems.append(f"the task is longer than {MAX_DURATION_DAYS} working days")

        if problems:
            errors.append({"row": line_no, "message": "; ".join(problems)})
            continue
        assert start is not None
        rows.append(
            {
                "line": line_no,
                "kind": kind,
                "parent": parent,
                "name": name,
                "type_id": type_id,
                "owner_id": owner_id,
                "status": status,
                "progress": progress,
                "is_milestone": is_milestone,
                "note": note,
                "start": start,
                "duration_days": duration,
            }
        )

    # A group defined in the file must be unique by name, or its children would be ambiguous.
    seen_groups: dict[str, int] = {}
    for r in rows:
        if r["kind"] == "group":
            if r["name"] in seen_groups:
                errors.append(
                    {
                        "row": r["line"],
                        "message": f"group {r['name']!r} is already on row {seen_groups[r['name']]}",
                    }
                )
            else:
                seen_groups[r["name"]] = r["line"]

    if not errors:
        _stretch_groups_over_children(rows, calendar)
    errors.sort(key=lambda e: e["row"])
    return {"rows": rows, "errors": errors, "adjusted": adjusted}


def _stretch_groups_over_children(rows: list[dict[str, Any]], calendar: WorkingCalendar) -> None:
    """A group in the file is widened to contain its children, which a board requires.

    Spreadsheets rarely keep a parent's dates in step with its children, and refusing the
    whole file for that would make a cold-start import needlessly fiddly.
    """
    groups = {r["name"]: r for r in rows if r["kind"] == "group"}
    for r in rows:
        group = groups.get(r["parent"]) if r["parent"] else None
        if group is None or r is group:
            continue
        child_end = end_date(r["start"], r["duration_days"], calendar)
        group_end = end_date(group["start"], group["duration_days"], calendar)
        new_start = min(group["start"], r["start"])
        new_end = max(group_end, child_end)
        group["start"] = new_start
        group["duration_days"] = max(1, working_day_diff(new_start, new_end, calendar) + 1)
