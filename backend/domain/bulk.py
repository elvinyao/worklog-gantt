"""Bulk edits on several selected tasks: which tasks a selection really means, and shifting them.

Pure functions over task dicts; the router owns the transaction.
"""

from __future__ import annotations

import copy
from typing import Any

from backend.core.errors import AppError
from backend.domain.scheduler import (
    HolidaySpec,
    _to_calendar,
    compact_board,
    detect_board_conflicts,
    parse_date,
    shift_working_days,
    task_span,
    working_day_diff,
)

MAX_BULK_TASKS = 500
MAX_BULK_SHIFT_DAYS = 365


def validate_bulk_ids(task_ids: Any) -> list[str]:
    """The selection as a list of distinct ids, in the order given."""
    if not isinstance(task_ids, list) or not task_ids:
        raise AppError(400, "INVALID_INPUT", "task_ids must be a non-empty list")
    seen: dict[str, None] = {}
    for raw in task_ids:
        if not isinstance(raw, str) or not raw:
            raise AppError(400, "INVALID_INPUT", "task_ids must be task id strings")
        seen.setdefault(raw, None)
    if len(seen) > MAX_BULK_TASKS:
        raise AppError(400, "INVALID_INPUT", f"At most {MAX_BULK_TASKS} tasks can be changed at once")
    return list(seen)


def validate_shift_days(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value == 0:
        raise AppError(400, "INVALID_INPUT", "shift_days must be a non-zero whole number of working days")
    if abs(value) > MAX_BULK_SHIFT_DAYS:
        raise AppError(400, "INVALID_INPUT", f"shift_days must be within ±{MAX_BULK_SHIFT_DAYS}")
    return value


def expand_selection(tasks: list[dict[str, Any]], task_ids: list[str]) -> list[str]:
    """The tasks an action on the selection touches as units.

    A selected group stands for itself and all its tasks, so a task whose group is selected too
    is not handled a second time. Returns the top units followed by the children of selected groups.
    """
    chosen = set(task_ids)
    by_id = {t["id"]: t for t in tasks}
    result: dict[str, None] = {}
    for tid in task_ids:
        task = by_id[tid]
        if task.get("parent_id") in chosen:
            continue
        result.setdefault(tid, None)
        if task["kind"] == "group":
            for child in tasks:
                if child.get("parent_id") == tid:
                    result.setdefault(child["id"], None)
    return list(result)


def bulk_shift(
    tasks: list[dict[str, Any]],
    task_ids: list[str],
    delta_days: int,
    holidays: HolidaySpec,
) -> list[dict[str, Any]]:
    """Move the selection by `delta_days` working days, keeping every duration.

    A group moves with its tasks. A task moved on its own stretches its group when it leaves the
    group's range. A move that would land on a task outside the selection (same row or lane) is
    refused: making room would send that task to a row nobody chose.
    """
    cal = _to_calendar(holidays)
    updated = copy.deepcopy(tasks)
    by_id = {t["id"]: t for t in updated}
    moving = set(expand_selection(updated, task_ids))
    for tid in moving:
        task = by_id[tid]
        task["start_date"] = shift_working_days(parse_date(task["start_date"]), delta_days, cal).isoformat()
    for tid in moving:
        task = by_id[tid]
        parent = by_id.get(task.get("parent_id") or "")
        if parent is None or parent["id"] in moving:
            continue
        p_start, p_end = task_span(parent, cal)
        c_start, c_end = task_span(task, cal)
        new_start, new_end = min(p_start, c_start), max(p_end, c_end)
        if (new_start, new_end) != (p_start, p_end):
            parent["start_date"] = new_start.isoformat()
            parent["duration_days"] = working_day_diff(new_start, new_end, cal) + 1
    found = detect_board_conflicts(updated, cal)
    if found.get("overlaps") or found.get("out_of_bounds"):
        raise AppError(
            409,
            "BULK_SHIFT_OVERLAP",
            "The move would overlap a task that is not selected; select it too or move it first",
        )
    return compact_board(updated)
