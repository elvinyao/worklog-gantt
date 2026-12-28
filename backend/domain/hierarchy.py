"""Changing what a task is on the board: an ad hoc task, a group, or a task inside a group.

Pure functions over task dicts; the router owns the transaction and the checks that need the
database (archived children, recurring rules).
"""

from __future__ import annotations

import copy
from typing import Any

from backend.core.errors import AppError
from backend.domain.dependencies import _has_cycle, _implied_edges
from backend.domain.scheduler import (
    HolidaySpec,
    _to_calendar,
    compact_board,
    is_working_day,
    next_working_day,
    parse_date,
    place_child,
    ranges_overlap,
    shift_top_rows_down,
    task_span,
    validate_tasks_scoped,
    working_day_diff,
)
from backend.domain.schemas import VALID_KINDS


def hierarchy_role(task: dict[str, Any]) -> str:
    """`group`, `child` or `top` (an ad hoc task)."""
    if task["kind"] == "group":
        return "group"
    return "child" if task.get("parent_id") is not None else "top"


def apply_hierarchy_change(
    tasks: list[dict[str, Any]],
    task_id: str,
    kind: str,
    parent_id: str | None,
    holidays: HolidaySpec,
    *,
    all_tasks: list[dict[str, Any]] | None = None,
    all_deps: list[dict[str, Any]] | None = None,
    default_type_id: int | None = None,
) -> list[dict[str, Any]]:
    """Give `task_id` a new kind and parent on a copy of `tasks`, validate, and compact.

    The task keeps its dates. Moved into a group that does not cover them, it stretches the
    group; a group stretched onto a row-mate gets a row of its own. Moved out of a group, it
    lands on a new row right below that group. A group can only stop being one while it has no
    tasks. `all_tasks` / `all_deps` add archived tasks and their hidden links to the loop check.
    A group has no task type, so one that becomes a task gets `default_type_id`.
    """
    if kind not in VALID_KINDS:
        raise AppError(400, "INVALID_INPUT", f"Invalid task kind: {kind!r}")
    if kind == "group" and parent_id is not None:
        raise AppError(400, "PARENT_IMMUTABLE", "Group cannot have a parent_id")

    cal = _to_calendar(holidays)
    updated = copy.deepcopy(tasks)
    by_id = {t["id"]: t for t in updated}
    target = by_id.get(task_id)
    if target is None:
        raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")
    if parent_id == task_id:
        raise AppError(400, "INVALID_INPUT", "A task cannot be its own parent")
    if target["kind"] == kind and target.get("parent_id") == parent_id:
        raise AppError(400, "INVALID_INPUT", "The task is already there")

    if target["kind"] == "group" and kind != "group" and any(t.get("parent_id") == task_id for t in updated):
        raise AppError(409, "GROUP_NOT_EMPTY", "Move or remove the tasks of this group before changing it")

    old_parent = by_id.get(target.get("parent_id") or "")
    affected = {task_id}

    if parent_id is not None:
        parent = by_id.get(parent_id)
        if parent is None:
            raise AppError(404, "NOT_FOUND", f"Parent group {parent_id} not found")
        if parent["kind"] != "group":
            raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")

        start = parse_date(target["start_date"])
        if not is_working_day(start, cal):
            start = next_working_day(start, cal)
            target["start_date"] = start.isoformat()
        c_start, c_end = task_span(target, cal)
        p_start, p_end = task_span(parent, cal)
        new_start, new_end = min(p_start, c_start), max(p_end, c_end)
        others = [t for t in updated if t is not target]
        if (new_start, new_end) != (p_start, p_end):
            parent["start_date"] = new_start.isoformat()
            parent["duration_days"] = working_day_diff(new_start, new_end, cal) + 1
            affected.add(parent_id)
            row = int(parent["row_index"])
            crowded = any(
                t is not parent
                and t.get("parent_id") is None
                and int(t["row_index"]) == row
                and ranges_overlap(new_start, new_end, *task_span(t, cal))
                for t in others
            )
            if crowded:
                shift_top_rows_down(others, from_row=row, exclude_id=parent_id)

        lane_idx, _ = place_child(
            others,
            parent_id,
            int(target["duration_days"]),
            cal,
            start_date=start,
            placement="pack",
        )
        target["parent_id"] = parent_id
        target["row_index"] = 0
        target["lane_index"] = lane_idx
    else:
        if old_parent is not None:
            row = int(old_parent["row_index"]) + 1
            shift_top_rows_down(updated, from_row=row)
            target["row_index"] = row
        target["parent_id"] = None
        target["lane_index"] = 0

    if target["kind"] == "group" and kind != "group" and target.get("type_id") is None:
        target["type_id"] = default_type_id
    target["kind"] = kind
    target["lanes"] = 1
    if kind == "group":
        target["type_id"] = None
        target["is_milestone"] = False

    if parent_id is not None:
        pool = copy.deepcopy(all_tasks) if all_tasks is not None else updated
        for t in pool:
            if t["id"] == task_id:
                t["parent_id"] = parent_id
        if _has_cycle(_implied_edges(pool, all_deps or [])):
            raise AppError(
                409,
                "HIERARCHY_DEPENDENCY_LOOP",
                "A dependency links this task and the group; remove it before moving the task",
            )

    validate_tasks_scoped(updated, cal, affected)
    return compact_board(updated)
