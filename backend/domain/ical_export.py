"""Tasks as an iCalendar feed (RFC 5545) for calendar subscriptions.

Tasks and milestones become all-day events. Only what a share view shows is written: name,
dates, owner name, parent name and status. Notes and custom fields never leave the server here.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from backend.core.errors import AppError
from backend.domain.scheduler import WorkingCalendar, end_date, parse_date

PRODID = "-//WBS Gantt//Task feed//EN"
_STATUS_TEXT = {"todo": "To do", "in_progress": "In progress", "done": "Done"}


def _escape(text: Any) -> str:
    cleaned = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    return cleaned.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def _fold(line: str) -> list[str]:
    """Content lines are at most 75 octets; longer ones continue on lines starting with a space."""
    raw = line.encode("utf-8")
    if len(raw) <= 75:
        return [line]
    out: list[str] = []
    chunk = b""
    limit = 75
    for ch in line:
        encoded = ch.encode("utf-8")
        if len(chunk) + len(encoded) > limit:
            out.append(chunk.decode("utf-8"))
            chunk = b""
            limit = 74  # the leading space of a continuation line counts
        chunk += encoded
    if chunk:
        out.append(chunk.decode("utf-8"))
    return [out[0], *(f" {part}" for part in out[1:])]


def build_tasks_ics(
    tasks: list[dict[str, Any]],
    calendar: WorkingCalendar,
    *,
    calendar_name: str,
    users_by_id: dict[int, dict[str, Any]] | None = None,
    owner_id: int | None = None,
    now: datetime | None = None,
) -> str:
    """`tasks` are one board's active tasks. With `owner_id` only that person's tasks are listed."""
    stamp = (now or datetime.now(UTC)).astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
    by_id = {t["id"]: t for t in tasks}
    users_by_id = users_by_id or {}
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        f"PRODID:{PRODID}",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        f"X-WR-CALNAME:{_escape(calendar_name)}",
    ]
    for task in tasks:
        if task.get("kind") == "group":
            continue  # a group is the frame around its tasks, not something to do on a day
        if owner_id is not None and task.get("owner_id") != owner_id:
            continue
        try:
            start = parse_date(task["start_date"])
            last = end_date(start, int(task["duration_days"]), calendar)
        except (AppError, KeyError, TypeError, ValueError):
            continue  # one unreadable task must not take the whole calendar down
        parent = by_id.get(task.get("parent_id")) if task.get("parent_id") else None
        owner = users_by_id.get(task.get("owner_id")) if task.get("owner_id") is not None else None
        summary = ("🚩 " if task.get("is_milestone") else "") + str(task.get("name") or "")
        description = [_STATUS_TEXT.get(str(task.get("status")), "")]
        if task.get("status") != "done" and int(task.get("progress") or 0) > 0:
            description[0] += f" ({int(task['progress'])}%)"
        if parent is not None:
            description.append(str(parent.get("name") or ""))
        if owner is not None:
            description.append(str(owner.get("display_name") or ""))
        event = [
            "BEGIN:VEVENT",
            f"UID:{_escape(task['id'])}@wbs-gantt",
            f"DTSTAMP:{stamp}",
            f"DTSTART;VALUE=DATE:{start.strftime('%Y%m%d')}",
            # DTEND is exclusive for all-day events.
            f"DTEND;VALUE=DATE:{(last + timedelta(days=1)).strftime('%Y%m%d')}",
            f"SUMMARY:{_escape(summary)}",
            f"DESCRIPTION:{_escape(' / '.join(p for p in description if p))}",
            "TRANSP:TRANSPARENT",
            "END:VEVENT",
        ]
        lines.extend(event)
    lines.append("END:VCALENDAR")
    return "\r\n".join(part for line in lines for part in _fold(line)) + "\r\n"
