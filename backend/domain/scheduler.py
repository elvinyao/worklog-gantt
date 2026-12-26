from __future__ import annotations

import copy
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any, Literal

from backend.core.errors import AppError

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MAX_DURATION_DAYS = 5000
_MAX_STEP_SEARCH = 20000
DEFAULT_WORK_WEEK: frozenset[int] = frozenset(range(5))


@dataclass(frozen=True)
class WorkingCalendar:
    """Immutable working-day calendar combining effective non-working holidays and special workdays."""

    holidays: frozenset[str] = frozenset()
    workdays: frozenset[str] = frozenset()
    # Weekdays that are worked, as `date.weekday()` numbers (0 = Monday ... 6 = Sunday).
    work_week: frozenset[int] = DEFAULT_WORK_WEEK


HolidaySpec = Iterable[str] | WorkingCalendar


def _to_calendar(
    holidays: HolidaySpec,
    workdays: Iterable[str] | None = None,
) -> WorkingCalendar:
    if isinstance(holidays, WorkingCalendar):
        if workdays is None:
            return holidays
        return WorkingCalendar(
            holidays=holidays.holidays,
            workdays=holidays.workdays | frozenset(workdays),
            work_week=holidays.work_week,
        )
    return WorkingCalendar(
        holidays=frozenset(holidays),
        workdays=frozenset(workdays) if workdays else frozenset(),
    )


def _is_working(d: date, cal: WorkingCalendar) -> bool:
    iso = d.isoformat()
    if cal.workdays and iso in cal.workdays:
        return True
    return d.weekday() in cal.work_week and iso not in cal.holidays


def parse_date(value: str) -> date:
    if not isinstance(value, str) or not _DATE_RE.match(value):
        raise AppError(400, "INVALID_DATE", f"Invalid date format: {value!r}")
    try:
        return date.fromisoformat(value)
    except ValueError as exc:
        raise AppError(400, "INVALID_DATE", f"Invalid calendar date: {value!r}") from exc


def validate_duration(duration_days: Any) -> int:
    if isinstance(duration_days, bool) or not isinstance(duration_days, int):
        raise AppError(400, "INVALID_DURATION", "duration_days must be an integer >= 1")
    if duration_days < 1 or duration_days > MAX_DURATION_DAYS:
        raise AppError(400, "INVALID_DURATION", f"duration_days must be between 1 and {MAX_DURATION_DAYS}")
    return duration_days


def is_working_day(
    d: date,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> bool:
    return _is_working(d, _to_calendar(holidays, workdays))


def require_working_day(
    d: date,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> date:
    if not is_working_day(d, holidays, workdays=workdays):
        raise AppError(400, "NON_WORKING_DAY", f"{d.isoformat()} is not a working day")
    return d


def next_working_day(
    d: date,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> date:
    cal = _to_calendar(holidays, workdays)
    cur = d
    for _ in range(_MAX_STEP_SEARCH):
        if _is_working(cur, cal):
            return cur
        cur += timedelta(days=1)
    raise AppError(400, "NON_WORKING_DAY", "No working day found")


def prev_working_day(
    d: date,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> date:
    cal = _to_calendar(holidays, workdays)
    cur = d
    for _ in range(_MAX_STEP_SEARCH):
        if _is_working(cur, cal):
            return cur
        cur -= timedelta(days=1)
    raise AppError(400, "NON_WORKING_DAY", "No working day found")


def shift_working_days(
    d: date,
    delta: int,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> date:
    """Shift date by `delta` working days. Non-working inputs normalize to next_working_day first."""
    cal = _to_calendar(holidays, workdays)
    cur = d if _is_working(d, cal) else next_working_day(d, cal)
    if delta == 0:
        return cur
    step = timedelta(days=1 if delta > 0 else -1)
    remaining = abs(delta)
    steps = 0
    while remaining > 0:
        cur += step
        steps += 1
        if steps > _MAX_STEP_SEARCH * 10:
            raise AppError(400, "INVALID_DATE", "Working day calculation exceeded bounds")
        if _is_working(cur, cal):
            remaining -= 1
    return cur


def working_day_diff(
    start: date,
    target: date,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> int:
    """Exact working-day delta from start to target (inverse of shift_working_days)."""
    cal = _to_calendar(holidays, workdays)
    a = start if _is_working(start, cal) else next_working_day(start, cal)
    b = target if _is_working(target, cal) else next_working_day(target, cal)
    if a == b:
        return 0
    sign = 1 if b > a else -1
    lo, hi = (a, b) if b > a else (b, a)
    count = 0
    cur = lo + timedelta(days=1)
    while cur <= hi:
        if _is_working(cur, cal):
            count += 1
        cur += timedelta(days=1)
    return sign * count


def end_date(
    start: date | str,
    duration_days: int,
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> date:
    """End date of a task starting on `start` lasting `duration_days` working days (inclusive)."""
    validate_duration(duration_days)
    d = parse_date(start) if isinstance(start, str) else start
    return shift_working_days(d, duration_days - 1, _to_calendar(holidays, workdays))


def ranges_overlap(a_start: date, a_end: date, b_start: date, b_end: date) -> bool:
    return a_start <= b_end and b_start <= a_end


def task_span(
    task: dict[str, Any],
    holidays: HolidaySpec,
    *,
    workdays: Iterable[str] | None = None,
) -> tuple[date, date]:
    s = parse_date(task["start_date"])
    e = end_date(s, int(task["duration_days"]), _to_calendar(holidays, workdays))
    return s, e


def compact_board(tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Compact top-level row_index to 0..N-1 and each group's child lane_index to 0..M-1."""
    top_level = [t for t in tasks if t.get("parent_id") is None]
    unique_rows = sorted({int(t["row_index"]) for t in top_level})
    row_map = {old: idx for idx, old in enumerate(unique_rows)}
    for t in top_level:
        t["row_index"] = row_map[int(t["row_index"])]
        t["lane_index"] = 0
        if t["kind"] != "group":
            t["lanes"] = 1

    children_by_parent: dict[str, list[dict[str, Any]]] = {}
    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None:
            children_by_parent.setdefault(pid, []).append(t)

    for t in top_level:
        if t["kind"] == "group":
            kids = children_by_parent.get(t["id"], [])
            if not kids:
                t["lanes"] = 1
            else:
                unique_lanes = sorted({int(c["lane_index"]) for c in kids})
                lane_map = {old: idx for idx, old in enumerate(unique_lanes)}
                for c in kids:
                    c["lane_index"] = lane_map[int(c["lane_index"])]
                    c["row_index"] = 0
                    c["lanes"] = 1
                t["lanes"] = max(1, len(unique_lanes))

    return tasks


# Alias matching the prototype naming
norm = compact_board


def validate_board(tasks: list[dict[str, Any]], holidays: HolidaySpec) -> None:
    """Validate all scheduling constraints across the board, raising AppError on any violation."""
    hset = _to_calendar(holidays)
    by_id = {t["id"]: t for t in tasks}
    spans: dict[str, tuple[date, date]] = {}

    for t in tasks:
        validate_duration(int(t["duration_days"]))
        spans[t["id"]] = task_span(t, hset)
        pid = t.get("parent_id")
        if t["kind"] == "group" and pid is not None:
            raise AppError(400, "PARENT_IMMUTABLE", "Group cannot have a parent_id")
        if pid is not None:
            parent = by_id.get(pid)
            if parent is None:
                raise AppError(404, "NOT_FOUND", f"Parent group {pid} not found")
            if parent["kind"] != "group":
                raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")

    # Check child containment inside parent frame
    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None:
            c_start, c_end = spans[t["id"]]
            p_start, p_end = spans[pid]
            if c_start < p_start or c_end > p_end:
                raise AppError(
                    409,
                    "OUTSIDE_PARENT",
                    "Child task must stay within its parent group's date range",
                )

    # Check top-level overlap per row_index
    top_by_row: dict[int, list[dict[str, Any]]] = {}
    for t in tasks:
        if t.get("parent_id") is None:
            top_by_row.setdefault(int(t["row_index"]), []).append(t)

    for row_tasks in top_by_row.values():
        row_tasks.sort(key=lambda x: spans[x["id"]][0])
        for i in range(len(row_tasks) - 1):
            a_s, a_e = spans[row_tasks[i]["id"]]
            b_s, b_e = spans[row_tasks[i + 1]["id"]]
            if ranges_overlap(a_s, a_e, b_s, b_e):
                raise AppError(409, "TASK_OVERLAP", "Tasks on the same row cannot overlap")

    # Check child overlap per (parent_id, lane_index)
    child_by_lane: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None:
            child_by_lane.setdefault((pid, int(t["lane_index"])), []).append(t)

    for lane_tasks in child_by_lane.values():
        lane_tasks.sort(key=lambda x: spans[x["id"]][0])
        for i in range(len(lane_tasks) - 1):
            a_s, a_e = spans[lane_tasks[i]["id"]]
            b_s, b_e = spans[lane_tasks[i + 1]["id"]]
            if ranges_overlap(a_s, a_e, b_s, b_e):
                raise AppError(409, "TASK_OVERLAP", "Sibling tasks on the same lane cannot overlap")


def validate_tasks_scoped(
    tasks: list[dict[str, Any]],
    holidays: HolidaySpec,
    affected_ids: Iterable[str],
) -> None:
    """Validate constraints strictly for `affected_ids` (and children of affected groups),
    preventing unrelated pre-existing drift from holiday edits from deadlocking the board."""
    affected = set(affected_ids)
    if not affected:
        return
    hset = _to_calendar(holidays)
    by_id = {t["id"]: t for t in tasks}
    spans: dict[str, tuple[date, date]] = {}

    def get_span(t: dict[str, Any]) -> tuple[date, date]:
        tid = t["id"]
        if tid not in spans:
            validate_duration(int(t["duration_days"]))
            spans[tid] = task_span(t, hset)
        return spans[tid]

    affected_group_ids: set[str] = set()
    for tid in affected:
        t = by_id.get(tid)
        if t is None:
            continue
        c_start, c_end = get_span(t)
        pid = t.get("parent_id")
        if t["kind"] == "group":
            if pid is not None:
                raise AppError(400, "PARENT_IMMUTABLE", "Group cannot have a parent_id")
            affected_group_ids.add(tid)
        elif pid is not None:
            parent = by_id.get(pid)
            if parent is None:
                raise AppError(404, "NOT_FOUND", f"Parent group {pid} not found")
            if parent["kind"] != "group":
                raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")
            p_start, p_end = get_span(parent)
            if c_start < p_start or c_end > p_end:
                raise AppError(
                    409,
                    "OUTSIDE_PARENT",
                    "Child task must stay within its parent group's date range",
                )

    if affected_group_ids:
        for t in tasks:
            pid = t.get("parent_id")
            if pid in affected_group_ids:
                c_start, c_end = get_span(t)
                p_start, p_end = get_span(by_id[pid])
                if c_start < p_start or c_end > p_end:
                    raise AppError(
                        409,
                        "OUTSIDE_PARENT",
                        "Child task must stay within its parent group's date range",
                    )

    for tid in affected:
        t = by_id.get(tid)
        if t is None:
            continue
        a_s, a_e = get_span(t)
        pid = t.get("parent_id")
        if pid is None:
            row = int(t["row_index"])
            for other in tasks:
                if other["id"] == tid or other.get("parent_id") is not None:
                    continue
                if int(other["row_index"]) == row:
                    b_s, b_e = get_span(other)
                    if ranges_overlap(a_s, a_e, b_s, b_e):
                        raise AppError(409, "TASK_OVERLAP", "Tasks on the same row cannot overlap")
        else:
            lane = int(t["lane_index"])
            for other in tasks:
                if other["id"] == tid or other.get("parent_id") != pid:
                    continue
                if int(other["lane_index"]) == lane:
                    b_s, b_e = get_span(other)
                    if ranges_overlap(a_s, a_e, b_s, b_e):
                        raise AppError(409, "TASK_OVERLAP", "Sibling tasks on the same lane cannot overlap")


def _fits_in_bucket(
    cand_start: date,
    cand_end: date,
    bucket: list[tuple[date, date]],
) -> bool:
    return all(not ranges_overlap(cand_start, cand_end, s, e) for s, e in bucket)


def _validate_non_negative_index(value: Any, field_name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise AppError(400, "INVALID_INPUT", f"Invalid {field_name}: {value!r}")
    return value


def _resolve_placement_mode(
    placement: Literal["pack", "top", "bottom"] | None,
    prefer_top: bool,
    prefer_bottom: bool,
) -> Literal["pack", "top", "bottom"]:
    if placement is not None:
        if placement not in ("pack", "top", "bottom"):
            raise AppError(400, "INVALID_INPUT", f"Invalid placement mode: {placement!r}")
        return placement
    if prefer_top and prefer_bottom:
        raise AppError(400, "INVALID_INPUT", "prefer_top and prefer_bottom cannot both be True")
    if prefer_top:
        return "top"
    if prefer_bottom:
        return "bottom"
    return "pack"


def shift_top_rows_down(
    tasks: list[dict[str, Any]],
    *,
    from_row: int = 0,
    exclude_id: str | None = None,
) -> None:
    """Shift existing top-level tasks at or below `from_row` down by 1 row."""
    for t in tasks:
        if t.get("parent_id") is None and t.get("id") != exclude_id and int(t["row_index"]) >= from_row:
            t["row_index"] = int(t["row_index"]) + 1


def shift_child_lanes_down(
    tasks: list[dict[str, Any]],
    parent_id: str,
    *,
    from_lane: int = 0,
    exclude_id: str | None = None,
) -> None:
    """Shift existing children of `parent_id` at or below `from_lane` down by 1 lane."""
    for t in tasks:
        if (
            t.get("parent_id") == parent_id
            and t.get("id") != exclude_id
            and int(t["lane_index"]) >= from_lane
        ):
            t["lane_index"] = int(t["lane_index"]) + 1


def place_top(
    tasks: list[dict[str, Any]],
    duration_days: int,
    holidays: HolidaySpec,
    *,
    start_date: date | str | None = None,
    row_index: int | None = None,
    anchor_date: date | None = None,
    placement: Literal["pack", "top", "bottom"] | None = None,
    prefer_bottom: bool = False,
    prefer_top: bool = False,
) -> tuple[int, date]:
    """Find a valid (row_index, start_date) for a new top-level item."""
    validate_duration(duration_days)
    mode = _resolve_placement_mode(placement, prefer_top, prefer_bottom)
    req_row = _validate_non_negative_index(row_index, "row_index") if row_index is not None else None
    hset = _to_calendar(holidays)

    top_by_row: dict[int, list[tuple[date, date]]] = {}
    max_row = -1
    for t in tasks:
        if t.get("parent_id") is None:
            r = int(t["row_index"])
            max_row = max(max_row, r)
            top_by_row.setdefault(r, []).append(task_span(t, hset))

    if start_date is not None:
        s = parse_date(start_date) if isinstance(start_date, str) else start_date
        require_working_day(s, hset)
        e = end_date(s, duration_days, hset)
        if req_row is not None:
            if not _fits_in_bucket(s, e, top_by_row.get(req_row, [])):
                raise AppError(409, "TASK_OVERLAP", "Task overlaps an existing task on that row")
            return req_row, s
        if mode == "top":
            return 0, s
        if mode == "bottom":
            return max_row + 1, s
        for r in range(0, max_row + 2):
            if _fits_in_bucket(s, e, top_by_row.get(r, [])):
                return r, s
        return max_row + 1, s

    base = next_working_day(anchor_date or date.today(), hset)
    if req_row is not None:
        cur = base
        bucket = top_by_row.get(req_row, [])
        for _ in range(366):
            e = end_date(cur, duration_days, hset)
            if _fits_in_bucket(cur, e, bucket):
                return req_row, cur
            cur = shift_working_days(cur, 1, hset)
        raise AppError(409, "TASK_OVERLAP", "No free slot available on that row within 365 working days")

    if mode == "top":
        return 0, base
    if mode == "bottom":
        return max_row + 1, base

    cur = base
    for _ in range(366):
        e = end_date(cur, duration_days, hset)
        for r in range(0, max_row + 2):
            if _fits_in_bucket(cur, e, top_by_row.get(r, [])):
                return r, cur
        cur = shift_working_days(cur, 1, hset)
    return max_row + 1, base


def allocate_top_slot(
    tasks: list[dict[str, Any]],
    duration_days: int,
    holidays: HolidaySpec,
    *,
    start_date: date | str | None = None,
    row_index: int | None = None,
    anchor_date: date | None = None,
    placement: Literal["pack", "top", "bottom"] = "top",
) -> tuple[int, date]:
    """Compute `(row_index, start_date)` and atomically shift existing top rows when inserting at top."""
    row_idx, start_d = place_top(
        tasks,
        duration_days,
        holidays,
        start_date=start_date,
        row_index=row_index,
        anchor_date=anchor_date,
        placement=placement,
    )
    if row_index is None and placement == "top":
        shift_top_rows_down(tasks, from_row=row_idx)
    return row_idx, start_d


def place_child(
    tasks: list[dict[str, Any]],
    parent_id: str,
    duration_days: int,
    holidays: HolidaySpec,
    *,
    start_date: date | str | None = None,
    lane_index: int | None = None,
    anchor_date: date | None = None,
    placement: Literal["pack", "top", "bottom"] | None = None,
    prefer_bottom: bool = False,
    prefer_top: bool = False,
) -> tuple[int, date]:
    """Find a valid (lane_index, start_date) for a new child task inside `parent_id`."""
    validate_duration(duration_days)
    mode = _resolve_placement_mode(placement, prefer_top, prefer_bottom)
    req_lane = _validate_non_negative_index(lane_index, "lane_index") if lane_index is not None else None
    hset = _to_calendar(holidays)

    parent = next((t for t in tasks if t["id"] == parent_id), None)
    if parent is None:
        raise AppError(404, "NOT_FOUND", f"Parent group {parent_id} not found")
    if parent["kind"] != "group":
        raise AppError(400, "PARENT_IMMUTABLE", "Parent must be a group")

    p_start, p_end = task_span(parent, hset)
    kids_by_lane: dict[int, list[tuple[date, date]]] = {}
    max_lane = -1
    for t in tasks:
        if t.get("parent_id") == parent_id:
            ln = int(t["lane_index"])
            max_lane = max(max_lane, ln)
            kids_by_lane.setdefault(ln, []).append(task_span(t, hset))
    num_lanes = max(int(parent.get("lanes", 1)), max_lane + 1, 1)

    if start_date is not None:
        s = parse_date(start_date) if isinstance(start_date, str) else start_date
        require_working_day(s, hset)
        e = end_date(s, duration_days, hset)
        if s < p_start or e > p_end:
            raise AppError(409, "OUTSIDE_PARENT", "Child task must stay within its parent group's date range")
        if req_lane is not None:
            if not _fits_in_bucket(s, e, kids_by_lane.get(req_lane, [])):
                raise AppError(409, "TASK_OVERLAP", "Child task overlaps an existing task on that lane")
            return req_lane, s
        if mode == "top":
            return 0, s
        if mode == "bottom":
            return max_lane + 1, s
        for ln in range(0, num_lanes + 1):
            if _fits_in_bucket(s, e, kids_by_lane.get(ln, [])):
                return ln, s
        return num_lanes, s

    # Collect valid candidate working-day starts inside parent frame
    candidates: list[tuple[date, date]] = []
    cur = p_start if is_working_day(p_start, hset) else next_working_day(p_start, hset)
    while cur <= p_end:
        e = end_date(cur, duration_days, hset)
        if e <= p_end:
            candidates.append((cur, e))
        else:
            break
        cur = shift_working_days(cur, 1, hset)

    if not candidates:
        raise AppError(409, "OUTSIDE_PARENT", "No space inside parent group for this duration")

    # Prioritize candidates anchored at `anchor_date` (e.g. today), clamped within parent bounds
    ordered_candidates = candidates
    if anchor_date is not None:
        anchor = next_working_day(anchor_date, hset)
        if anchor <= candidates[0][0]:
            ordered_candidates = candidates
        elif anchor >= candidates[-1][0]:
            ordered_candidates = list(reversed(candidates))
        else:
            split_idx = next(
                (i for i, (s, _) in enumerate(candidates) if s >= anchor),
                len(candidates) - 1,
            )
            ordered_candidates = candidates[split_idx:] + list(reversed(candidates[:split_idx]))

    if req_lane is not None:
        bucket = kids_by_lane.get(req_lane, [])
        for s, e in ordered_candidates:
            if _fits_in_bucket(s, e, bucket):
                return req_lane, s
        raise AppError(409, "OUTSIDE_PARENT", "No free space on that lane inside parent group")

    if mode == "top":
        return 0, ordered_candidates[0][0]
    if mode == "bottom":
        return max_lane + 1, ordered_candidates[0][0]

    for ln in range(0, num_lanes + 1):
        bucket = kids_by_lane.get(ln, [])
        for s, e in ordered_candidates:
            if _fits_in_bucket(s, e, bucket):
                return ln, s

    raise AppError(409, "OUTSIDE_PARENT", "No space inside parent group")


def allocate_child_slot(
    tasks: list[dict[str, Any]],
    parent_id: str,
    duration_days: int,
    holidays: HolidaySpec,
    *,
    start_date: date | str | None = None,
    lane_index: int | None = None,
    anchor_date: date | None = None,
    placement: Literal["pack", "top", "bottom"] = "top",
) -> tuple[int, date]:
    """Compute `(lane_index, start_date)` and atomically shift existing child lanes when inserting at top."""
    lane_idx, start_d = place_child(
        tasks,
        parent_id,
        duration_days,
        holidays,
        start_date=start_date,
        lane_index=lane_index,
        anchor_date=anchor_date,
        placement=placement,
    )
    if lane_index is None and placement == "top":
        shift_child_lanes_down(tasks, parent_id, from_lane=lane_idx)
    return lane_idx, start_d


def apply_reorder(
    tasks: list[dict[str, Any]],
    task_id: str,
    target_index: Any,
) -> tuple[list[dict[str, Any]], int, int]:
    """Reorder an entire top-level row or child lane to `target_index` without date-overlap conflicts."""
    target_idx = _validate_non_negative_index(target_index, "target_index")

    updated = copy.deepcopy(tasks)
    target = next((t for t in updated if t["id"] == task_id), None)
    if target is None:
        raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")

    if target.get("parent_id") is None:
        top_rows = sorted({int(t["row_index"]) for t in updated if t.get("parent_id") is None})
        old_row = int(target["row_index"])
        old_pos = top_rows.index(old_row)
        clamped = max(0, min(len(top_rows) - 1, target_idx))
        top_rows.pop(old_pos)
        top_rows.insert(clamped, old_row)
        row_map = {orig_r: new_r for new_r, orig_r in enumerate(top_rows)}
        for t in updated:
            if t.get("parent_id") is None:
                t["row_index"] = row_map[int(t["row_index"])]
        return compact_board(updated), old_pos, clamped

    pid = target["parent_id"]
    lanes = sorted({int(t["lane_index"]) for t in updated if t.get("parent_id") == pid})
    old_lane = int(target["lane_index"])
    old_pos = lanes.index(old_lane)
    clamped = max(0, min(len(lanes) - 1, target_idx))
    lanes.pop(old_pos)
    lanes.insert(clamped, old_lane)
    lane_map = {orig_l: new_l for new_l, orig_l in enumerate(lanes)}
    for t in updated:
        if t.get("parent_id") == pid:
            t["lane_index"] = lane_map[int(t["lane_index"])]
    return compact_board(updated), old_pos, clamped


def apply_move(
    tasks: list[dict[str, Any]],
    task_id: str,
    mode: str,
    start_date_str: str,
    duration_days: int,
    holidays: HolidaySpec,
    *,
    row_index: int | None = None,
    lane_index: int | None = None,
    insert: bool = False,
) -> list[dict[str, Any]]:
    """Apply an atomic move/resize to a copy of `tasks`, validate constraints, and compact."""
    if mode not in ("move", "resize_left", "resize_right"):
        raise AppError(400, "INVALID_INPUT", f"Invalid move mode: {mode!r}")

    req_row = _validate_non_negative_index(row_index, "row_index") if row_index is not None else None
    req_lane = _validate_non_negative_index(lane_index, "lane_index") if lane_index is not None else None

    hset = _to_calendar(holidays)
    new_start = require_working_day(parse_date(start_date_str), hset)
    validate_duration(duration_days)

    updated = copy.deepcopy(tasks)
    target = next((t for t in updated if t["id"] == task_id), None)
    if target is None:
        raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")

    old_start = parse_date(target["start_date"])
    target["start_date"] = new_start.isoformat()
    target["duration_days"] = duration_days

    affected_ids = {task_id}
    if target.get("parent_id") is None:
        if req_row is not None:
            if insert and mode == "move":
                shift_top_rows_down(updated, from_row=req_row, exclude_id=task_id)
            target["row_index"] = req_row
        if target["kind"] == "group" and mode == "move":
            delta = working_day_diff(old_start, new_start, hset)
            if delta != 0:
                for t in updated:
                    if t.get("parent_id") == task_id:
                        c_start = parse_date(t["start_date"])
                        t["start_date"] = shift_working_days(c_start, delta, hset).isoformat()
                        affected_ids.add(t["id"])
    else:
        if req_lane is not None:
            if insert and mode == "move":
                shift_child_lanes_down(updated, target["parent_id"], from_lane=req_lane, exclude_id=task_id)
            target["lane_index"] = req_lane

    validate_tasks_scoped(updated, hset, affected_ids)
    return compact_board(updated)


def apply_patch_schedule(
    tasks: list[dict[str, Any]],
    task_id: str,
    holidays: HolidaySpec,
    *,
    start_date_str: str | None = None,
    duration_days: int | None = None,
    shift_children: bool = False,
) -> list[dict[str, Any]]:
    """Apply schedule edits from PATCH to a copy of `tasks`, validate, and compact."""
    hset = _to_calendar(holidays)
    updated = copy.deepcopy(tasks)
    target = next((t for t in updated if t["id"] == task_id), None)
    if target is None:
        raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")

    affected_ids = {task_id}
    old_start = parse_date(target["start_date"])
    if start_date_str is not None:
        new_start = require_working_day(parse_date(start_date_str), hset)
        target["start_date"] = new_start.isoformat()
        if target["kind"] == "group" and shift_children:
            delta = working_day_diff(old_start, new_start, hset)
            if delta != 0:
                for t in updated:
                    if t.get("parent_id") == task_id:
                        c_start = parse_date(t["start_date"])
                        t["start_date"] = shift_working_days(c_start, delta, hset).isoformat()
                        affected_ids.add(t["id"])

    if duration_days is not None:
        validate_duration(duration_days)
        target["duration_days"] = duration_days

    validate_tasks_scoped(updated, hset, affected_ids)
    return compact_board(updated)


def detect_board_conflicts(
    tasks: list[dict[str, Any]],
    holidays: HolidaySpec,
) -> dict[str, list[str]]:
    """Detect out-of-bounds child tasks, overflowing groups, and same-row/lane overlaps."""
    hset = _to_calendar(holidays)
    by_id = {t["id"]: t for t in tasks}
    spans = {t["id"]: task_span(t, hset) for t in tasks}

    out_of_bounds: set[str] = set()
    overflowing_groups: set[str] = set()
    overlaps: set[str] = set()

    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None and pid in by_id:
            c_start, c_end = spans[t["id"]]
            p_start, p_end = spans[pid]
            if c_start < p_start or c_end > p_end:
                out_of_bounds.add(t["id"])
                overflowing_groups.add(pid)

    top_by_row: dict[int, list[dict[str, Any]]] = {}
    for t in tasks:
        if t.get("parent_id") is None:
            top_by_row.setdefault(int(t["row_index"]), []).append(t)

    for row_tasks in top_by_row.values():
        row_tasks.sort(key=lambda x: (spans[x["id"]][0], x["id"]))
        for i in range(len(row_tasks)):
            a_id = row_tasks[i]["id"]
            a_s, a_e = spans[a_id]
            for j in range(i + 1, len(row_tasks)):
                b_id = row_tasks[j]["id"]
                b_s, b_e = spans[b_id]
                if b_s > a_e:
                    break
                if ranges_overlap(a_s, a_e, b_s, b_e):
                    overlaps.add(a_id)
                    overlaps.add(b_id)

    child_by_lane: dict[tuple[str, int], list[dict[str, Any]]] = {}
    for t in tasks:
        pid = t.get("parent_id")
        if pid is not None:
            child_by_lane.setdefault((pid, int(t["lane_index"])), []).append(t)

    for lane_tasks in child_by_lane.values():
        lane_tasks.sort(key=lambda x: (spans[x["id"]][0], x["id"]))
        for i in range(len(lane_tasks)):
            a_id = lane_tasks[i]["id"]
            a_s, a_e = spans[a_id]
            for j in range(i + 1, len(lane_tasks)):
                b_id = lane_tasks[j]["id"]
                b_s, b_e = spans[b_id]
                if b_s > a_e:
                    break
                if ranges_overlap(a_s, a_e, b_s, b_e):
                    overlaps.add(a_id)
                    overlaps.add(b_id)

    return {
        "out_of_bounds": sorted(out_of_bounds),
        "overflowing_groups": sorted(overflowing_groups),
        "overlaps": sorted(overlaps),
    }


def repair_board_conflicts(
    tasks: list[dict[str, Any]],
    holidays: HolidaySpec,
) -> tuple[list[dict[str, Any]], int]:
    """Pull out-of-bounds children inside their parents, separate overlapping rows/lanes, and compact."""
    hset = _to_calendar(holidays)
    repaired = copy.deepcopy(tasks)
    by_id = {t["id"]: t for t in repaired}
    fixed_ids: set[str] = set()

    # 1. Pull back out-of-bounds children inside their parent frame (preserving duration when possible)
    for t in repaired:
        pid = t.get("parent_id")
        if pid is None or pid not in by_id:
            continue
        parent = by_id[pid]
        p_start, p_end = task_span(parent, hset)
        c_start, c_end = task_span(t, hset)
        if c_start >= p_start and c_end <= p_end:
            continue

        p_start_w = p_start if is_working_day(p_start, hset) else next_working_day(p_start, hset)
        parent_work_days = max(1, working_day_diff(p_start_w, p_end, hset) + 1)
        dur = int(t["duration_days"])

        if dur <= parent_work_days:
            latest_start = shift_working_days(p_end, -(dur - 1), hset)
            if c_start < p_start_w:
                new_start = p_start_w
            elif c_end > p_end:
                new_start = latest_start
            else:
                new_start = c_start if is_working_day(c_start, hset) else next_working_day(c_start, hset)
            if new_start < p_start_w:
                new_start = p_start_w
            if new_start > latest_start:
                new_start = latest_start
            t["start_date"] = new_start.isoformat()
        else:
            t["start_date"] = p_start_w.isoformat()
            t["duration_days"] = parent_work_days
        fixed_ids.add(t["id"])

    # 2. Separate overlapping sibling children by moving colliding children to the next open lane
    children_by_parent: dict[str, list[dict[str, Any]]] = {}
    for t in repaired:
        pid = t.get("parent_id")
        if pid is not None:
            children_by_parent.setdefault(pid, []).append(t)

    for kids in children_by_parent.values():
        kids.sort(key=lambda x: (int(x["lane_index"]), x["start_date"], x["id"]))
        lane_occ: dict[int, list[tuple[date, date]]] = {}
        for c in kids:
            s, e = task_span(c, hset)
            orig_lane = int(c["lane_index"])
            if _fits_in_bucket(s, e, lane_occ.get(orig_lane, [])):
                lane_occ.setdefault(orig_lane, []).append((s, e))
            else:
                ln = 0
                while not _fits_in_bucket(s, e, lane_occ.get(ln, [])):
                    ln += 1
                c["lane_index"] = ln
                lane_occ.setdefault(ln, []).append((s, e))
                fixed_ids.add(c["id"])

    # 3. Separate overlapping top-level tasks by moving colliding items to the next open row
    top_level = [t for t in repaired if t.get("parent_id") is None]
    top_level.sort(key=lambda x: (int(x["row_index"]), x["start_date"], x["id"]))
    row_occ: dict[int, list[tuple[date, date]]] = {}
    for t in top_level:
        s, e = task_span(t, hset)
        orig_row = int(t["row_index"])
        if _fits_in_bucket(s, e, row_occ.get(orig_row, [])):
            row_occ.setdefault(orig_row, []).append((s, e))
        else:
            r = 0
            while not _fits_in_bucket(s, e, row_occ.get(r, [])):
                r += 1
            t["row_index"] = r
            row_occ.setdefault(r, []).append((s, e))
            fixed_ids.add(t["id"])

    compact_board(repaired)
    return repaired, len(fixed_ids)
