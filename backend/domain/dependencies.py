"""Finish-to-Start dependencies between tasks (G-01, G-02).

A dependency says: the successor starts on the first working day after the predecessor ends,
plus `lag_days` working days, or later. Nothing here moves a task on its own (decision D-5):
`detect_dependency_conflicts` reports what is late, `shift_successors` is the one-click fix.

`frontend/js/core/dependencies.js` mirrors the conflict rule for the chart.
"""

from __future__ import annotations

import copy
from datetime import date
from typing import Any

from backend.core.errors import AppError
from backend.domain.scheduler import (
    HolidaySpec,
    _to_calendar,
    compact_board,
    parse_date,
    repair_board_conflicts,
    shift_working_days,
    task_span,
    working_day_diff,
)

MAX_LAG_DAYS = 365
MAX_DEPENDENCIES_PER_BOARD = 2000


def validate_lag_days(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_LAG_DAYS:
        raise AppError(400, "INVALID_INPUT", f"lag_days must be a whole number from 0 to {MAX_LAG_DAYS}")
    return value


def _children_of(tasks: list[dict[str, Any]]) -> dict[str, list[str]]:
    children: dict[str, list[str]] = {}
    for t in tasks:
        if t.get("parent_id") is not None:
            children.setdefault(t["parent_id"], []).append(t["id"])
    return children


def _implied_edges(tasks: list[dict[str, Any]], deps: list[dict[str, Any]]) -> dict[str, set[str]]:
    """Every "must end before the other starts" pair a set of dependencies stands for.

    A group ends no earlier than its children and starts no later than them, so `P -> S` also
    binds every child of P to S, and P to every child of S.
    """
    children = _children_of(tasks)
    edges: dict[str, set[str]] = {}
    for dep in deps:
        sources = [dep["predecessor_id"], *children.get(dep["predecessor_id"], [])]
        targets = [dep["successor_id"], *children.get(dep["successor_id"], [])]
        for src in sources:
            edges.setdefault(src, set()).update(targets)
    return edges


def _has_cycle(edges: dict[str, set[str]]) -> bool:
    state: dict[str, int] = {}  # 1 = on the current path, 2 = finished
    for root in edges:
        if state.get(root):
            continue
        stack: list[tuple[str, Any]] = [(root, iter(edges.get(root, ())))]
        state[root] = 1
        while stack:
            node, it = stack[-1]
            nxt = next(it, None)
            if nxt is None:
                state[node] = 2
                stack.pop()
            elif state.get(nxt) == 1:
                return True
            elif not state.get(nxt):
                state[nxt] = 1
                stack.append((nxt, iter(edges.get(nxt, ()))))
    return False


def validate_new_dependency(
    tasks: list[dict[str, Any]],
    deps: list[dict[str, Any]],
    predecessor_id: str,
    successor_id: str,
    *,
    all_tasks: list[dict[str, Any]] | None = None,
    all_deps: list[dict[str, Any]] | None = None,
) -> None:
    """Refuse a link that points nowhere, repeats one, ties a group to its own task, or loops.

    `all_tasks` / `all_deps` add the archived tasks and their hidden links to the loop check:
    they return when a task is unarchived and must not close a loop then.
    """
    by_id = {t["id"]: t for t in tasks}
    pred, succ = by_id.get(predecessor_id), by_id.get(successor_id)
    if pred is None or succ is None:
        raise AppError(404, "NOT_FOUND", "Both tasks of a dependency must be on this board")
    if predecessor_id == successor_id:
        raise AppError(400, "DEPENDENCY_INVALID", "A task cannot depend on itself")
    if pred.get("parent_id") == successor_id or succ.get("parent_id") == predecessor_id:
        raise AppError(
            400, "DEPENDENCY_INVALID", "A group and one of its own tasks cannot depend on each other"
        )
    for dep in deps:
        if dep["predecessor_id"] == predecessor_id and dep["successor_id"] == successor_id:
            raise AppError(409, "DEPENDENCY_EXISTS", "This dependency already exists")
    if len(deps) >= MAX_DEPENDENCIES_PER_BOARD:
        raise AppError(
            400, "DEPENDENCY_LIMIT", f"At most {MAX_DEPENDENCIES_PER_BOARD} dependencies per board"
        )
    candidate = [
        *(all_deps if all_deps is not None else deps),
        {"predecessor_id": predecessor_id, "successor_id": successor_id},
    ]
    if _has_cycle(_implied_edges(all_tasks if all_tasks is not None else tasks, candidate)):
        raise AppError(409, "DEPENDENCY_CYCLE", "This dependency would make the tasks wait for each other")


def required_start(predecessor: dict[str, Any], lag_days: int, holidays: HolidaySpec) -> date:
    """The earliest day a successor may start."""
    cal = _to_calendar(holidays)
    _, pred_end = task_span(predecessor, cal)
    return shift_working_days(pred_end, 1 + int(lag_days), cal)


def detect_dependency_conflicts(
    tasks: list[dict[str, Any]],
    deps: list[dict[str, Any]],
    holidays: HolidaySpec,
) -> list[dict[str, Any]]:
    """Dependencies whose successor starts too early, with the day it would have to start."""
    cal = _to_calendar(holidays)
    by_id = {t["id"]: t for t in tasks}
    late: list[dict[str, Any]] = []
    for dep in deps:
        pred, succ = by_id.get(dep["predecessor_id"]), by_id.get(dep["successor_id"])
        if pred is None or succ is None:
            continue
        needed = required_start(pred, int(dep.get("lag_days") or 0), cal)
        if parse_date(succ["start_date"]) < needed:
            late.append(
                {
                    "id": dep.get("id"),
                    "predecessor_id": pred["id"],
                    "successor_id": succ["id"],
                    "required_start": needed.isoformat(),
                }
            )
    return late


def shift_successors(
    tasks: list[dict[str, Any]],
    deps: list[dict[str, Any]],
    holidays: HolidaySpec,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Move every late successor to its required start, following chains downstream.

    Durations are kept. A group takes its tasks along; a task pushed past the end of its group
    stretches the group. Rows and lanes that now collide are separated the way board repair does.
    Returns the new task list and the ids of tasks whose dates changed.
    """
    cal = _to_calendar(holidays)
    updated = copy.deepcopy(tasks)
    by_id = {t["id"]: t for t in updated}
    before = {t["id"]: (t["start_date"], int(t["duration_days"])) for t in updated}

    # Each pass moves what is late now; a move can make something further down late, so repeat.
    # Without a loop in the dependencies this settles within one pass per task.
    for _ in range(len(updated) + 2):
        late = detect_dependency_conflicts(updated, deps, cal)
        if not late:
            break
        targets: dict[str, date] = {}
        for item in late:
            needed = parse_date(item["required_start"])
            if needed > targets.get(item["successor_id"], date.min):
                targets[item["successor_id"]] = needed
        # Groups first: a group takes its tasks along, and a task that is late itself then
        # only moves further if that is still needed. The result does not depend on link order.
        ordered = sorted(targets.items(), key=lambda item: by_id[item[0]]["kind"] != "group")
        for task_id, new_start in ordered:
            task = by_id[task_id]
            old_start = parse_date(task["start_date"])
            if new_start <= old_start:
                continue
            task["start_date"] = new_start.isoformat()
            if task["kind"] == "group":
                delta = working_day_diff(old_start, new_start, cal)
                for child in updated:
                    if child.get("parent_id") == task_id:
                        child["start_date"] = shift_working_days(
                            parse_date(child["start_date"]), delta, cal
                        ).isoformat()
        # A task pushed out of its group stretches the group rather than being pulled back.
        for task in updated:
            parent = by_id.get(task.get("parent_id") or "")
            if parent is None:
                continue
            p_start, p_end = task_span(parent, cal)
            _, c_end = task_span(task, cal)
            if c_end > p_end:
                parent["duration_days"] = working_day_diff(p_start, c_end, cal) + 1
    else:
        raise AppError(
            409, "DEPENDENCY_CYCLE", "The dependencies cannot all be met; remove one and try again"
        )

    moved = [t["id"] for t in updated if (t["start_date"], int(t["duration_days"])) != before[t["id"]]]
    if not moved:
        return updated, []
    repaired, _ = repair_board_conflicts(updated, cal)
    if detect_dependency_conflicts(repaired, deps, cal):
        # Repair pulled a task back into a group that was already too short before the shift.
        raise AppError(409, "DEPENDENCY_UNRESOLVED", "Repair the board conflicts first, then shift again")
    return compact_board(repaired), moved
