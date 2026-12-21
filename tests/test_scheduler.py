"""Unit tests for backend.domain.scheduler pure scheduling and constraint engine."""

from __future__ import annotations

from datetime import date

import pytest
from backend.core.errors import AppError
from backend.domain.scheduler import (
    apply_move,
    apply_patch_schedule,
    compact_board,
    end_date,
    is_working_day,
    next_working_day,
    norm,
    place_child,
    place_top,
    prev_working_day,
    ranges_overlap,
    shift_working_days,
    task_span,
    validate_board,
    working_day_diff,
)

DEFAULT_HOLIDAYS = {
    "2026-12-29",
    "2026-12-30",
    "2026-12-31",
    "2027-01-01",
    "2027-01-11",
}


def _make_task(
    task_id: str,
    *,
    kind: str = "task",
    parent_id: str | None = None,
    start_date: str = "2026-12-14",
    duration_days: int = 1,
    row_index: int = 0,
    lane_index: int = 0,
    lanes: int = 1,
) -> dict:
    return {
        "id": task_id,
        "kind": kind,
        "parent_id": parent_id,
        "name": task_id,
        "type_id": None if kind == "group" else 1,
        "owner_id": 1,
        "status": "todo",
        "note": "",
        "start_date": start_date,
        "duration_days": duration_days,
        "row_index": row_index,
        "lane_index": lane_index,
        "lanes": lanes,
    }


# ---------------------------------------------------------------------------
# 1. Working days & exact end_date
# ---------------------------------------------------------------------------


def test_working_day_detection_weekends_and_holidays():
    # 2026-12-18 Fri (working), 12-19 Sat (off), 12-20 Sun (off), 12-28 Mon (working), 12-29 Tue (holiday)
    assert is_working_day(date(2026, 12, 18), DEFAULT_HOLIDAYS) is True
    assert is_working_day(date(2026, 12, 19), DEFAULT_HOLIDAYS) is False
    assert is_working_day(date(2026, 12, 20), DEFAULT_HOLIDAYS) is False
    assert is_working_day(date(2026, 12, 28), DEFAULT_HOLIDAYS) is True
    assert is_working_day(date(2026, 12, 29), DEFAULT_HOLIDAYS) is False
    assert is_working_day(date(2027, 1, 1), DEFAULT_HOLIDAYS) is False
    assert is_working_day(date(2027, 1, 4), DEFAULT_HOLIDAYS) is True
    assert is_working_day(date(2027, 1, 11), DEFAULT_HOLIDAYS) is False

    # next_working_day / prev_working_day across year-end holidays + weekend
    assert next_working_day(date(2026, 12, 29), DEFAULT_HOLIDAYS) == date(2027, 1, 4)
    assert prev_working_day(date(2027, 1, 3), DEFAULT_HOLIDAYS) == date(2026, 12, 28)


def test_end_date_exact_single_day_and_spanning_weekends_holidays():
    # duration=1 => exact same day
    assert end_date("2026-12-14", 1, DEFAULT_HOLIDAYS) == date(2026, 12, 14)

    # Mon 12/14, duration=3 => Wed 12/16
    assert end_date("2026-12-14", 3, DEFAULT_HOLIDAYS) == date(2026, 12, 16)

    # Fri 12/18, duration=2 => Mon 12/21 (skips Sat/Sun)
    assert end_date("2026-12-18", 2, DEFAULT_HOLIDAYS) == date(2026, 12, 21)

    # Mon 12/28, duration=2 => Mon 2027-01-04 (skips Tue-Fri holidays + Sat-Sun)
    assert end_date("2026-12-28", 2, DEFAULT_HOLIDAYS) == date(2027, 1, 4)

    # Fri 2027-01-08, duration=2 => Tue 2027-01-12 (skips Sat 1/9, Sun 1/10, Mon 1/11 holiday)
    assert end_date("2027-01-08", 2, DEFAULT_HOLIDAYS) == date(2027, 1, 12)


def test_shift_and_working_day_diff_roundtrip():
    # Shift across year-end holiday block forward and backward
    d0 = date(2026, 12, 25)  # Fri
    d_fwd = shift_working_days(d0, 3, DEFAULT_HOLIDAYS)
    # +1: 12/28 (Mon), +2: 1/4 (Mon), +3: 1/5 (Tue)
    assert d_fwd == date(2027, 1, 5)
    assert working_day_diff(d0, d_fwd, DEFAULT_HOLIDAYS) == 3
    assert working_day_diff(d_fwd, d0, DEFAULT_HOLIDAYS) == -3
    assert shift_working_days(d_fwd, -3, DEFAULT_HOLIDAYS) == d0


# ---------------------------------------------------------------------------
# 2. Overlap boundary & same-row top-level combinations
# ---------------------------------------------------------------------------


def test_overlap_boundary_adjacent_valid_same_day_invalid():
    # Task A: Mon 12/14..Wed 12/16 (duration=3)
    # Task B starting Thu 12/17 => VALID
    t_a = _make_task("a", start_date="2026-12-14", duration_days=3, row_index=0)
    t_b_ok = _make_task("b", start_date="2026-12-17", duration_days=2, row_index=0)
    validate_board([t_a, t_b_ok], set())
    assert (
        ranges_overlap(date(2026, 12, 14), date(2026, 12, 16), date(2026, 12, 17), date(2026, 12, 18))
        is False
    )

    # Task B starting Wed 12/16 (same day A ends) => INVALID (TASK_OVERLAP)
    t_b_bad = _make_task("b", start_date="2026-12-16", duration_days=2, row_index=0)
    assert (
        ranges_overlap(date(2026, 12, 14), date(2026, 12, 16), date(2026, 12, 16), date(2026, 12, 17)) is True
    )
    with pytest.raises(AppError) as exc:
        validate_board([t_a, t_b_bad], set())
    assert exc.value.error_code == "TASK_OVERLAP"
    assert exc.value.status_code == 409


def test_same_row_top_level_group_and_temp_task():
    # Group on row 0: 12/14..12/16; Temp task on row 0: 12/17..12/18 => VALID
    g = _make_task("g1", kind="group", start_date="2026-12-14", duration_days=3, row_index=0)
    t_ok = _make_task("t1", kind="task", start_date="2026-12-17", duration_days=2, row_index=0)
    validate_board([g, t_ok], set())

    # Overlapping group + temp task on row 0 => INVALID (TASK_OVERLAP)
    t_bad = _make_task("t1", kind="task", start_date="2026-12-16", duration_days=2, row_index=0)
    with pytest.raises(AppError) as exc:
        validate_board([g, t_bad], set())
    assert exc.value.error_code == "TASK_OVERLAP"


# ---------------------------------------------------------------------------
# 3. Child containment inside parent & shrinking parent
# ---------------------------------------------------------------------------


def test_child_containment_and_shrinking_parent():
    g = _make_task("g1", kind="group", start_date="2026-12-14", duration_days=5, row_index=0)  # 12/14..12/18
    c = _make_task(
        "c1", parent_id="g1", start_date="2026-12-15", duration_days=2, lane_index=0
    )  # 12/15..12/16
    tasks = [g, c]
    validate_board(tasks, set())

    # Move child before parent start -> OUTSIDE_PARENT
    with pytest.raises(AppError) as exc1:
        apply_move(tasks, "c1", "move", "2026-12-11", 2, set(), lane_index=0)
    assert exc1.value.error_code == "OUTSIDE_PARENT"
    assert exc1.value.status_code == 409

    # Resize child past parent end -> OUTSIDE_PARENT
    with pytest.raises(AppError) as exc2:
        apply_move(tasks, "c1", "resize_right", "2026-12-15", 5, set(), lane_index=0)
    assert exc2.value.error_code == "OUTSIDE_PARENT"

    # Shrink parent right edge past child end (12/14..12/15, child ends 12/16) -> OUTSIDE_PARENT
    with pytest.raises(AppError) as exc3:
        apply_move(tasks, "g1", "resize_right", "2026-12-14", 2, set(), row_index=0)
    assert exc3.value.error_code == "OUTSIDE_PARENT"

    # Shrink parent left edge past child start (12/16..12/18, child starts 12/15) -> OUTSIDE_PARENT
    with pytest.raises(AppError) as exc4:
        apply_move(tasks, "g1", "resize_left", "2026-12-16", 3, set(), row_index=0)
    assert exc4.value.error_code == "OUTSIDE_PARENT"

    # Sibling overlap on same lane -> TASK_OVERLAP
    c2 = _make_task("c2", parent_id="g1", start_date="2026-12-16", duration_days=2, lane_index=0)
    with pytest.raises(AppError) as exc5:
        validate_board([g, c, c2], set())
    assert exc5.value.error_code == "TASK_OVERLAP"

    # Moving c2 to lane 1 -> VALID
    c2_lane1 = _make_task("c2", parent_id="g1", start_date="2026-12-16", duration_days=2, lane_index=1)
    validate_board([g, c, c2_lane1], set())


# ---------------------------------------------------------------------------
# 4. Group horizontal drag shifts all children by exact working-day delta
# ---------------------------------------------------------------------------


def test_moving_group_horizontally_shifts_children_across_holidays():
    # Group: Thu 2026-12-24, dur 4 => 12/24, 12/25, 12/28, 2027-01-04 (skips Sat/Sun + 12/29..1/1 holidays)
    g = _make_task("g1", kind="group", start_date="2026-12-24", duration_days=4, row_index=0)
    c1 = _make_task(
        "c1", parent_id="g1", start_date="2026-12-25", duration_days=2, lane_index=0
    )  # 12/25..12/28
    c2 = _make_task(
        "c2", parent_id="g1", start_date="2026-12-28", duration_days=2, lane_index=1
    )  # 12/28..2027-01-04
    tasks = [g, c1, c2]
    validate_board(tasks, DEFAULT_HOLIDAYS)

    # Move group forward by +2 working days: 12/24 -> 12/28
    moved = apply_move(tasks, "g1", "move", "2026-12-28", 4, DEFAULT_HOLIDAYS, row_index=0)
    by_id = {t["id"]: t for t in moved}
    assert by_id["g1"]["start_date"] == "2026-12-28"
    # c1: 12/25 + 2 working days = 12/28 (+1), 2027-01-04 (+2)
    assert by_id["c1"]["start_date"] == "2027-01-04"
    # c2: 12/28 + 2 working days = 2027-01-04 (+1), 2027-01-05 (+2)
    assert by_id["c2"]["start_date"] == "2027-01-05"

    # Move group back by -2 working days via apply_patch_schedule(shift_children=True)
    moved_back = apply_patch_schedule(
        moved, "g1", DEFAULT_HOLIDAYS, start_date_str="2026-12-24", shift_children=True
    )
    by_id_back = {t["id"]: t for t in moved_back}
    assert by_id_back["g1"]["start_date"] == "2026-12-24"
    assert by_id_back["c1"]["start_date"] == "2026-12-25"
    assert by_id_back["c2"]["start_date"] == "2026-12-28"


# ---------------------------------------------------------------------------
# 5. Parent/kind immutability & validation
# ---------------------------------------------------------------------------


def test_parent_kind_immutability_in_scheduler():
    g = _make_task("g1", kind="group", start_date="2026-12-14", duration_days=5, row_index=0)
    nested_group = _make_task("g2", kind="group", parent_id="g1", start_date="2026-12-14", duration_days=2)
    with pytest.raises(AppError) as exc1:
        validate_board([g, nested_group], set())
    assert exc1.value.error_code == "PARENT_IMMUTABLE"
    assert exc1.value.status_code == 400

    temp = _make_task("t1", kind="task", start_date="2026-12-14", duration_days=5, row_index=0)
    bad_child = _make_task("c1", kind="task", parent_id="t1", start_date="2026-12-14", duration_days=2)
    with pytest.raises(AppError) as exc2:
        validate_board([temp, bad_child], set())
    assert exc2.value.error_code == "PARENT_IMMUTABLE"

    with pytest.raises(AppError) as exc3:
        place_child([temp], "t1", 2, set())
    assert exc3.value.error_code == "PARENT_IMMUTABLE"


# ---------------------------------------------------------------------------
# 6. Row / lane compaction (norm)
# ---------------------------------------------------------------------------


def test_compaction_norm_eliminates_empty_rows_and_lanes():
    tasks = [
        _make_task("g1", kind="group", start_date="2026-12-14", duration_days=5, row_index=2, lanes=5),
        _make_task("c1", parent_id="g1", start_date="2026-12-14", duration_days=2, lane_index=1),
        _make_task("c2", parent_id="g1", start_date="2026-12-14", duration_days=2, lane_index=4),
        _make_task("g_empty", kind="group", start_date="2026-12-14", duration_days=3, row_index=7, lanes=3),
        _make_task("t1", kind="task", start_date="2026-12-14", duration_days=2, row_index=5),
    ]
    compacted = norm(tasks)
    assert compacted is tasks
    by_id = {t["id"]: t for t in compacted}

    # Top-level rows 2, 5, 7 -> 0, 1, 2
    assert by_id["g1"]["row_index"] == 0
    assert by_id["t1"]["row_index"] == 1
    assert by_id["g_empty"]["row_index"] == 2

    # g1 child lanes 1, 4 -> 0, 1 and g1.lanes == 2
    assert by_id["c1"]["lane_index"] == 0
    assert by_id["c2"]["lane_index"] == 1
    assert by_id["g1"]["lanes"] == 2

    # Empty group keeps lanes == 1
    assert by_id["g_empty"]["lanes"] == 1

    # Also verify compact_board alias is identical
    assert compact_board is norm


# ---------------------------------------------------------------------------
# 7. Long date ranges (> 1 year apart, no ±92 day cap)
# ---------------------------------------------------------------------------


def test_long_date_ranges_over_one_year_apart():
    t_past = _make_task("past", start_date="2025-01-06", duration_days=5, row_index=0)
    t_future = _make_task("future", start_date="2028-06-05", duration_days=20, row_index=0)
    validate_board([t_past, t_future], DEFAULT_HOLIDAYS)

    # Auto-placement far in future
    row, start = place_top(
        [t_past, t_future],
        duration_days=5,
        holidays=DEFAULT_HOLIDAYS,
        start_date="2030-03-04",
    )
    assert row == 1
    assert start == date(2030, 3, 4)


# ---------------------------------------------------------------------------
# 8. Graceful handling when external holiday edit lands on existing task date
# ---------------------------------------------------------------------------


def test_graceful_handling_external_holiday_on_existing_task_start():
    # Initially 2026-12-28 (Mon) is a working day; group & child start there
    g = _make_task("g1", kind="group", start_date="2026-12-28", duration_days=5, row_index=0)
    c = _make_task("c1", parent_id="g1", start_date="2026-12-28", duration_days=2, lane_index=0)
    t = _make_task("t1", kind="task", start_date="2026-12-28", duration_days=1, row_index=1)
    tasks = [g, c, t]
    validate_board(tasks, DEFAULT_HOLIDAYS)

    # External edit adds 2026-12-28 as a holiday!
    updated_holidays = DEFAULT_HOLIDAYS | {"2026-12-28"}

    # Computing spans, end_date, shift, diff, validation, and placing new tasks must NOT crash
    s_t, e_t = task_span(t, updated_holidays)
    assert s_t == date(2026, 12, 28)
    assert e_t == date(2027, 1, 4)  # normalized to next working day

    validate_board(tasks, updated_holidays)
    assert working_day_diff(date(2026, 12, 28), date(2027, 1, 5), updated_holidays) == 1

    # Moving the existing group to a valid working day (2027-01-05) works cleanly
    moved = apply_move(tasks, "g1", "move", "2027-01-05", 5, updated_holidays, row_index=0)
    by_id = {x["id"]: x for x in moved}
    assert by_id["g1"]["start_date"] == "2027-01-05"
    assert by_id["c1"]["start_date"] == "2027-01-05"

    # Auto-placing another top-level task succeeds cleanly
    row, placed_date = place_top(
        tasks, duration_days=2, holidays=updated_holidays, anchor_date=date(2026, 12, 28)
    )
    assert is_working_day(placed_date, updated_holidays)
    assert row >= 0
