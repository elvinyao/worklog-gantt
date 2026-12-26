from __future__ import annotations

import sqlite3
import uuid
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from backend.core.config import now_iso_in_tz, today_in_tz
from backend.core.db import (
    bump_board_rev,
    fetch_all_tasks,
    persist_task_layout,
    row_to_recurring_rule,
    sync_parent_progress,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_working_calendar
from backend.domain.scheduler import (
    HolidaySpec,
    WorkingCalendar,
    compact_board,
    end_date,
    is_working_day,
    next_working_day,
    place_child,
    place_top,
    validate_duration,
)

MAX_HORIZON_DAYS = 366
_MAX_MATERIALIZE_PER_RULE = 200


@dataclass(frozen=True)
class ParsedCron:
    expr: str
    minutes: frozenset[int]
    hours: frozenset[int]
    doms: frozenset[int]
    months: frozenset[int]
    dows: frozenset[int]  # 0=Sun..6=Sat
    dom_wildcard: bool
    dow_wildcard: bool

    def matches_date(self, d: date) -> bool:
        if d.month not in self.months:
            return False
        cron_dow = (d.weekday() + 1) % 7
        if self.dom_wildcard and self.dow_wildcard:
            return True
        if self.dom_wildcard:
            return cron_dow in self.dows
        if self.dow_wildcard:
            return d.day in self.doms
        # Standard Vixie cron OR semantics when both dom and dow are restricted
        return d.day in self.doms or cron_dow in self.dows


def _parse_cron_field(
    token: str,
    min_val: int,
    max_val: int,
    field_name: str,
    *,
    is_dow: bool = False,
) -> tuple[frozenset[int], bool]:
    raw = token.strip()
    if not raw:
        raise AppError(400, "INVALID_CRON", f"Empty cron field: {field_name}")

    is_wildcard = raw == "*"
    values: set[int] = set()

    for part in raw.split(","):
        part = part.strip()
        if not part:
            raise AppError(400, "INVALID_CRON", f"Empty list item in cron {field_name}")

        if "/" in part:
            base, step_str = part.split("/", 1)
            if not step_str.isdigit():
                raise AppError(400, "INVALID_CRON", f"Invalid step in cron {field_name}: {part!r}")
            step = int(step_str)
            if step <= 0:
                raise AppError(400, "INVALID_CRON", f"Cron step must be > 0 in {field_name}: {part!r}")
        else:
            base = part
            step = 1

        if base == "*":
            lo, hi = min_val, max_val
        elif "-" in base:
            lo_s, hi_s = base.split("-", 1)
            if not lo_s.isdigit() or not hi_s.isdigit():
                raise AppError(400, "INVALID_CRON", f"Invalid range in cron {field_name}: {part!r}")
            lo, hi = int(lo_s), int(hi_s)
            if lo < min_val or hi > max_val or lo > hi:
                raise AppError(400, "INVALID_CRON", f"Out-of-bounds range in cron {field_name}: {part!r}")
        else:
            if not base.isdigit():
                raise AppError(400, "INVALID_CRON", f"Invalid value in cron {field_name}: {part!r}")
            val = int(base)
            if val < min_val or val > max_val:
                raise AppError(400, "INVALID_CRON", f"Value out of range in cron {field_name}: {part!r}")
            lo = val
            hi = max_val if "/" in part else val

        for v in range(lo, hi + 1, step):
            values.add(0 if (is_dow and v == 7) else v)

    if not values:
        raise AppError(400, "INVALID_CRON", f"Cron field {field_name} matches no values")

    return frozenset(values), is_wildcard


def parse_cron(cron_expr: str) -> ParsedCron:
    if not isinstance(cron_expr, str):
        raise AppError(400, "INVALID_CRON", "Cron expression must be a string")
    parts = cron_expr.strip().split()
    if len(parts) != 5:
        raise AppError(
            400,
            "INVALID_CRON",
            "Cron expression must have exactly 5 fields: minute hour dom month dow",
        )

    minutes, _ = _parse_cron_field(parts[0], 0, 59, "minute")
    hours, _ = _parse_cron_field(parts[1], 0, 23, "hour")
    doms, dom_wild = _parse_cron_field(parts[2], 1, 31, "dom")
    months, _ = _parse_cron_field(parts[3], 1, 12, "month")
    dows, dow_wild = _parse_cron_field(parts[4], 0, 7, "dow", is_dow=True)

    return ParsedCron(
        expr=" ".join(parts),
        minutes=minutes,
        hours=hours,
        doms=doms,
        months=months,
        dows=dows,
        dom_wildcard=dom_wild,
        dow_wildcard=dow_wild,
    )


def validate_horizon_days(horizon_days: Any) -> int:
    if isinstance(horizon_days, bool) or not isinstance(horizon_days, int):
        raise AppError(400, "INVALID_INPUT", "horizon_days must be an integer")
    if horizon_days < 1 or horizon_days > MAX_HORIZON_DAYS:
        raise AppError(400, "INVALID_INPUT", f"horizon_days must be between 1 and {MAX_HORIZON_DAYS}")
    return horizon_days


def preview_occurrences(
    cron_expr: str,
    start_date: date,
    horizon_days: int,
    holidays: HolidaySpec,
    *,
    duration_days: int = 1,
    max_count: int | None = 20,
) -> list[dict[str, str]]:
    parsed = parse_cron(cron_expr)
    validate_duration(duration_days)
    validate_horizon_days(horizon_days)
    hset: HolidaySpec = holidays if isinstance(holidays, WorkingCalendar) else set(holidays)

    results: list[dict[str, str]] = []
    cur = start_date
    limit_date = start_date + timedelta(days=horizon_days)
    while cur <= limit_date:
        if parsed.matches_date(cur):
            sched_start = cur if is_working_day(cur, hset) else next_working_day(cur, hset)
            sched_end = end_date(sched_start, duration_days, hset)
            results.append(
                {
                    "occurrence_date": cur.isoformat(),
                    "scheduled_start_date": sched_start.isoformat(),
                    "end_date": sched_end.isoformat(),
                }
            )
            if max_count is not None and len(results) >= max_count:
                break
        cur += timedelta(days=1)
    return results


def materialize_recurring_rules(
    conn: sqlite3.Connection,
    *,
    rule_id: str | None = None,
) -> list[dict[str, Any]]:
    """Materialize future occurrences for enabled recurring rules inside an active transaction."""
    if rule_id is not None:
        rows = conn.execute(
            "SELECT * FROM recurring_rules WHERE id = ? AND enabled = 1",
            (rule_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM recurring_rules WHERE enabled = 1 ORDER BY created_at ASC, id ASC"
        ).fetchall()

    if not rows:
        return []

    rules = [row_to_recurring_rule(r) for r in rows]
    holidays = load_working_calendar()

    # Include archived tasks when checking existing pairs so dismissed occurrences are never re-spawned
    existing_pairs = {
        (r[0], r[1])
        for r in conn.execute(
            "SELECT recurring_rule_id, occurrence_date FROM tasks WHERE recurring_rule_id IS NOT NULL"
        ).fetchall()
    }

    # Each rule fills its own board; an archived board gets no new occurrences.
    active_board_ids = [int(r[0]) for r in conn.execute("SELECT id FROM boards WHERE archived_at IS NULL")]
    created: list[dict[str, Any]] = []
    for board_id in active_board_ids:
        board_rules = [r for r in rules if r["board_id"] == board_id]
        if board_rules:
            created.extend(_materialize_board(conn, board_id, board_rules, holidays, existing_pairs))
    return created


def _materialize_board(
    conn: sqlite3.Connection,
    board_id: int,
    rules: list[dict[str, Any]],
    holidays: HolidaySpec,
    existing_pairs: set[tuple[Any, Any]],
) -> list[dict[str, Any]]:
    today = today_in_tz()
    now_iso = now_iso_in_tz()
    active_tasks = fetch_all_tasks(conn, board_id)
    active_by_id = {t["id"]: t for t in active_tasks}
    created: list[dict[str, Any]] = []

    for rule in rules:
        pid = rule["parent_id"]
        if pid is not None:
            parent = active_by_id.get(pid)
            if parent is None or parent["kind"] != "group":
                continue

        try:
            occurrences = preview_occurrences(
                rule["cron_expr"],
                today,
                int(rule["horizon_days"]),
                holidays,
                duration_days=int(rule["duration_days"]),
                max_count=_MAX_MATERIALIZE_PER_RULE,
            )
        except AppError:
            continue

        for occ in occurrences:
            key = (rule["id"], occ["occurrence_date"])
            if key in existing_pairs:
                continue

            try:
                if pid is not None:
                    lane_idx, start_d = place_child(
                        active_tasks,
                        pid,
                        int(rule["duration_days"]),
                        holidays,
                        start_date=occ["scheduled_start_date"],
                    )
                    row_idx = 0
                else:
                    row_idx, start_d = place_top(
                        active_tasks,
                        int(rule["duration_days"]),
                        holidays,
                        start_date=occ["scheduled_start_date"],
                    )
                    lane_idx = 0
            except AppError:
                # Skip occurrences that cannot fit inside a parent group's bounds
                continue

            task_id = str(uuid.uuid4())
            new_task = {
                "id": task_id,
                "kind": "task",
                "parent_id": pid,
                "name": rule["name"],
                "type_id": rule["type_id"],
                "owner_id": rule["owner_id"],
                "status": "todo",
                "progress": 0,
                "note": rule["note"],
                "start_date": start_d.isoformat(),
                "duration_days": int(rule["duration_days"]),
                "row_index": row_idx,
                "lane_index": lane_idx,
                "lanes": 1,
                "recurring_rule_id": rule["id"],
                "occurrence_date": occ["occurrence_date"],
                "reminder_enabled": True,
                "reminder_note": "",
                "custom_fields": [],
            }
            conn.execute(
                """
                INSERT INTO tasks (
                    id, kind, parent_id, name, type_id, owner_id, status, note,
                    start_date, duration_days, row_index, lane_index, lanes,
                    recurring_rule_id, occurrence_date, created_at, updated_at, board_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_task["id"],
                    new_task["kind"],
                    new_task["parent_id"],
                    new_task["name"],
                    new_task["type_id"],
                    new_task["owner_id"],
                    new_task["status"],
                    new_task["note"],
                    new_task["start_date"],
                    new_task["duration_days"],
                    new_task["row_index"],
                    new_task["lane_index"],
                    new_task["lanes"],
                    new_task["recurring_rule_id"],
                    new_task["occurrence_date"],
                    now_iso,
                    now_iso,
                    board_id,
                ),
            )
            active_tasks.append(new_task)
            active_by_id[task_id] = new_task
            existing_pairs.add(key)
            created.append(new_task)

    if created:
        compact_board(active_tasks)
        persist_task_layout(conn, active_tasks, now_iso)
        sync_parent_progress(conn)
        bump_board_rev(conn, board_id)

    return created
