from __future__ import annotations

import json
import sqlite3
import uuid
from pathlib import Path

import pytest
from backend.core.config import today_in_tz
from backend.core.db import get_db_path
from backend.core.errors import AppError
from backend.domain.scheduler import (
    allocate_child_slot,
    allocate_top_slot,
    apply_reorder,
    next_working_day,
    place_child,
    place_top,
    shift_child_lanes_down,
    shift_top_rows_down,
)


def _task(
    tid: str,
    *,
    kind: str = "task",
    parent_id: str | None = None,
    start_date: str = "2026-12-14",
    duration_days: int = 3,
    row_index: int = 0,
    lane_index: int = 0,
) -> dict:
    return {
        "id": tid,
        "kind": kind,
        "parent_id": parent_id,
        "name": tid,
        "type_id": None if kind == "group" else 1,
        "owner_id": 1,
        "status": "todo",
        "progress": 0,
        "note": "",
        "start_date": start_date,
        "duration_days": duration_days,
        "row_index": row_index,
        "lane_index": lane_index,
        "lanes": 1,
    }


def test_uuid_ids_progress_persistence_and_group_average(admin_client, user_client, monkeypatch):
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "true")
    board = admin_client.get("/api/board").json()
    # Seeded tasks also use standard UUIDs
    assert len(board["tasks"]) > 0
    for seeded in board["tasks"]:
        assert str(uuid.UUID(seeded["id"])) == seeded["id"]

    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    # Create parent group -> UUID ID, placed at top (row 0), shifting existing rows down
    before_top = {
        t["id"]: t["row_index"]
        for t in admin_client.get("/api/board").json()["tasks"]
        if t["parent_id"] is None
    }
    g_res = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "UUID Group",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 10,
        },
        headers={"X-Forwarded-For": "203.0.113.10, 10.0.0.1"},
    )
    assert g_res.status_code == 200
    group = g_res.json()["task"]
    assert str(uuid.UUID(group["id"])) == group["id"]
    assert group["row_index"] == 0
    after_top = {t["id"]: t["row_index"] for t in g_res.json()["tasks"] if t["parent_id"] is None}
    for tid, old_r in before_top.items():
        assert after_top[tid] == old_r + 1

    # Create two child tasks with progress 20 and 80 -> group progress becomes 50 (in API and in DB!)
    c1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": group["id"],
            "name": "Child 1",
            "type_id": type_id,
            "owner_id": admin_id,
            "progress": 20,
            "start_date": "2026-12-14",
            "duration_days": 3,
        },
    ).json()["task"]
    assert str(uuid.UUID(c1["id"])) == c1["id"]
    assert c1["progress"] == 20
    assert c1["lane_index"] == 0

    c2_res = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": group["id"],
            "name": "Child 2",
            "type_id": type_id,
            "owner_id": admin_id,
            "progress": 80,
            "start_date": "2026-12-14",
            "duration_days": 3,
        },
    )
    c2 = c2_res.json()["task"]
    # New child defaults to top lane (lane 0), shifting c1 down to lane 1
    assert c2["lane_index"] == 0
    c1_after = next(t for t in c2_res.json()["tasks"] if t["id"] == c1["id"])
    assert c1_after["lane_index"] == 1
    parent_after = next(t for t in c2_res.json()["tasks"] if t["id"] == group["id"])
    assert parent_after["progress"] == 50

    # Verify parent progress is persisted directly in SQLite `tasks.progress`
    conn = sqlite3.connect(str(get_db_path()))
    try:
        db_prog = conn.execute("SELECT progress FROM tasks WHERE id = ?", (group["id"],)).fetchone()[0]
    finally:
        conn.close()
    assert db_prog == 50

    # Validation rejects out-of-range and non-integer progress
    for bad in (-1, 101, True, "50"):
        r = admin_client.patch(f"/api/tasks/{c1['id']}", json={"progress": bad})
        assert r.status_code == 400

    # Updating child 1 to 100 updates parent average to 90 in API and DB
    upd = admin_client.patch(f"/api/tasks/{c1['id']}", json={"progress": 100})
    assert upd.status_code == 200
    parent_updated = next(t for t in upd.json()["tasks"] if t["id"] == group["id"])
    assert parent_updated["progress"] == 90

    # Changing child 2 status to "done" automatically sets its progress to 100 and rolls parent up to 100
    done_upd = admin_client.patch(f"/api/tasks/{c2['id']}", json={"status": "done"})
    assert done_upd.status_code == 200
    assert done_upd.json()["task"]["progress"] == 100
    parent_done = next(t for t in done_upd.json()["tasks"] if t["id"] == group["id"])
    assert parent_done["progress"] == 100

    # Creating a task directly with status="done" (omitting progress) defaults progress to 100
    done_new = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Created Done",
            "type_id": type_id,
            "owner_id": admin_id,
            "status": "done",
            "start_date": "2026-12-14",
            "duration_days": 1,
        },
    )
    assert done_new.status_code == 200
    assert done_new.json()["task"]["progress"] == 100

    # Revert c2 back to 80% so subsequent DB progress check keeps verifying persisted rollup
    admin_client.patch(f"/api/tasks/{c2['id']}", json={"status": "in_progress", "progress": 80})

    conn = sqlite3.connect(str(get_db_path()))
    try:
        db_prog2 = conn.execute("SELECT progress FROM tasks WHERE id = ?", (group["id"],)).fetchone()[0]
    finally:
        conn.close()
    assert db_prog2 == 90

    # Audit logs record actor `display_name (username)`, action, target, and X-Forwarded-For IP
    logs_res = admin_client.get("/api/admin/audit-logs?limit=20")
    assert logs_res.status_code == 200
    logs = logs_res.json()["logs"]
    g_log = next(lg for lg in logs if lg["target_id"] == group["id"] and lg["action"] == "create_task")
    assert g_log["ip_address"] == "203.0.113.10"
    assert "admin" in g_log["username"]
    assert g_log["target_name"] == "UUID Group"
    assert g_log["created_at"]

    # Non-admin receives 403 for audit logs
    assert user_client.get("/api/admin/audit-logs").status_code == 403


def test_reorder_overlapping_rows_and_lanes(admin_client, user_client, monkeypatch):
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "true")
    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    # Create two top-level groups with IDENTICAL overlapping dates (newest lands at row 0)
    g1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Overlap Group A",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 8,
        },
    ).json()["task"]
    g2_res = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Overlap Group B",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 8,
        },
    ).json()
    g2 = g2_res["task"]
    by_id_before = {t["id"]: t for t in g2_res["tasks"]}
    assert g2["row_index"] == 0
    assert by_id_before[g1["id"]]["row_index"] == 1

    # Reorder g1 (row 1) back to row 0 -> succeeds cleanly despite overlapping dates!
    reord_res = admin_client.put(
        "/api/board/tasks/reorder",
        json={"task_id": g1["id"], "target_index": 0},
        headers={"X-Forwarded-For": "198.51.100.42"},
    )
    assert reord_res.status_code == 200
    tasks_after = {t["id"]: t for t in reord_res.json()["tasks"]}
    assert tasks_after[g1["id"]]["row_index"] == 0
    assert tasks_after[g2["id"]]["row_index"] == 1

    # Add two overlapping children inside g2 (newest c2 lands at lane 0, c1 shifts to lane 1)
    c1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g2["id"],
            "name": "Lane Child 1",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 4,
        },
    ).json()["task"]
    c2_res = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g2["id"],
            "name": "Lane Child 2",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 4,
        },
    ).json()
    c2 = c2_res["task"]
    kids_before = {t["id"]: t for t in c2_res["tasks"]}
    assert c2["lane_index"] == 0
    assert kids_before[c1["id"]]["lane_index"] == 1

    # Reorder c1 (lane 1) above c2 (lane 0)
    reord_child = admin_client.put(
        "/api/board/tasks/reorder",
        json={"task_id": c1["id"], "target_index": 0},
    )
    assert reord_child.status_code == 200
    kids_after = {t["id"]: t for t in reord_child.json()["tasks"]}
    assert kids_after[c1["id"]]["lane_index"] == 0
    assert kids_after[c2["id"]]["lane_index"] == 1

    # Audit log recorded reorder_task
    logs = admin_client.get("/api/admin/audit-logs?limit=10").json()["logs"]
    rlog = next(lg for lg in logs if lg["action"] == "reorder_task" and lg["target_id"] == g1["id"])
    assert rlog["ip_address"] == "198.51.100.42"

    # Invalid input and RBAC guards
    assert (
        admin_client.put(
            "/api/board/tasks/reorder", json={"task_id": g2["id"], "target_index": -1}
        ).status_code
        == 400
    )
    assert (
        admin_client.put(
            "/api/board/tasks/reorder", json={"task_id": g2["id"], "target_index": True}
        ).status_code
        == 400
    )
    assert (
        user_client.put("/api/board/tasks/reorder", json={"task_id": g2["id"], "target_index": 0}).status_code
        == 403
    )


def test_move_with_insert_promotes_temp_and_child_to_first_and_splits_merged_rows(admin_client):
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    users = {u["username"]: u["id"] for u in admin_client.get("/api/users").json()["users"]}
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]
    admin_id = users["admin"]

    # Row 0: Parent group, Row 1: New temp task overlapping Row 0 dates!
    g0 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Existing First Group",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 8,
        },
    ).json()["task"]
    t_new = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "New Temp Task",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-15",
            "duration_days": 3,
            "row_index": 1,
        },
    ).json()["task"]
    assert g0["row_index"] == 0
    assert t_new["row_index"] == 1

    # 1) Insert temp task at row 0 (#1) even though its dates overlap Row 0 group!
    r1 = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t_new["id"],
            "mode": "move",
            "start_date": t_new["start_date"],
            "duration_days": t_new["duration_days"],
            "row_index": 0,
            "insert": True,
        },
    )
    assert r1.status_code == 200, r1.text
    m1 = {t["id"]: t for t in r1.json()["tasks"]}
    assert m1[t_new["id"]]["row_index"] == 0
    assert m1[g0["id"]]["row_index"] == 1

    # 2) Merge a non-overlapping temp task onto Row 0, then split it out into #1 via insert=True!
    t_merged = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Shared Row Temp",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-22",
            "duration_days": 2,
            "row_index": 0,
        },
    ).json()["task"]
    assert t_merged["row_index"] == 0

    r_split = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t_merged["id"],
            "mode": "move",
            "start_date": t_merged["start_date"],
            "duration_days": t_merged["duration_days"],
            "row_index": 0,
            "insert": True,
        },
    )
    assert r_split.status_code == 200, r_split.text
    ms = {t["id"]: t for t in r_split.json()["tasks"]}
    assert ms[t_merged["id"]]["row_index"] == 0
    assert ms[t_new["id"]]["row_index"] == 1
    assert ms[g0["id"]]["row_index"] == 2

    # 3) Dragging #1 (t_merged) down below g0 (insert at row 3) moves it cleanly to bottom!
    r_down = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t_merged["id"],
            "mode": "move",
            "start_date": t_merged["start_date"],
            "duration_days": t_merged["duration_days"],
            "row_index": 3,
            "insert": True,
        },
    )
    assert r_down.status_code == 200, r_down.text
    md = {t["id"]: t for t in r_down.json()["tasks"]}
    assert md[t_new["id"]]["row_index"] == 0
    assert md[g0["id"]]["row_index"] == 1
    assert md[t_merged["id"]]["row_index"] == 2

    # 4) Child tasks inside g0: promote overlapping child2 to lane 0, and split merged child3 to lane 0!
    c1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g0["id"],
            "name": "Child 1",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 3,
            "lane_index": 0,
        },
    ).json()["task"]
    c2 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g0["id"],
            "name": "Child 2 Overlap",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 3,
            "lane_index": 1,
        },
    ).json()["task"]
    rc1 = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": c2["id"],
            "mode": "move",
            "start_date": c2["start_date"],
            "duration_days": c2["duration_days"],
            "lane_index": 0,
            "insert": True,
        },
    )
    assert rc1.status_code == 200, rc1.text
    mc1 = {t["id"]: t for t in rc1.json()["tasks"]}
    assert mc1[c2["id"]]["lane_index"] == 0
    assert mc1[c1["id"]]["lane_index"] == 1

    c3 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g0["id"],
            "name": "Child 3 Merged",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-21",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]
    assert c3["lane_index"] == 0
    rc_split = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": c3["id"],
            "mode": "move",
            "start_date": c3["start_date"],
            "duration_days": c3["duration_days"],
            "lane_index": 0,
            "insert": True,
        },
    )
    assert rc_split.status_code == 200, rc_split.text
    mcs = {t["id"]: t for t in rc_split.json()["tasks"]}
    assert mcs[c3["id"]]["lane_index"] == 0
    assert mcs[c2["id"]]["lane_index"] == 1
    assert mcs[c1["id"]]["lane_index"] == 2


def test_place_top_and_place_child_prefer_top_bottom_vs_recurring_pack(admin_client):
    top_tasks = [
        _task("t1", start_date="2026-12-14", duration_days=3, row_index=0),
        _task("t2", start_date="2026-12-14", duration_days=3, row_index=2),
    ]
    # Default packs non-overlapping dates onto row 0 (used by recurring rules)
    row_pack, _ = place_top(top_tasks, 2, [], start_date="2026-12-21")
    assert row_pack == 0
    # Manual creation uses prefer_top=True -> row 0 + shifts existing rows down
    row_top, _ = place_top(top_tasks, 2, [], start_date="2026-12-21", prefer_top=True)
    assert row_top == 0
    shifted_top = [dict(t) for t in top_tasks]
    shift_top_rows_down(shifted_top, from_row=0)
    assert [t["row_index"] for t in shifted_top] == [1, 3]
    # Explicit prefer_bottom still places at max_row + 1
    row_bottom, _ = place_top(top_tasks, 2, [], start_date="2026-12-21", prefer_bottom=True)
    assert row_bottom == 3

    group = _task("g1", kind="group", start_date="2026-12-14", duration_days=10, row_index=0)
    kid = _task("k1", parent_id="g1", start_date="2026-12-14", duration_days=2, lane_index=0)
    lane_pack, _ = place_child([group, kid], "g1", 2, [])
    assert lane_pack == 0
    lane_top, _ = place_child([group, kid], "g1", 2, [], prefer_top=True)
    assert lane_top == 0
    shifted_kids = [dict(group), dict(kid)]
    shift_child_lanes_down(shifted_kids, "g1", from_lane=0)
    assert shifted_kids[1]["lane_index"] == 1
    lane_bottom, _ = place_child([group, kid], "g1", 2, [], prefer_bottom=True)
    assert lane_bottom == 1

    # Unit check on apply_reorder
    reordered, old_i, new_i = apply_reorder(top_tasks, "t2", 0)
    assert (old_i, new_i) == (1, 0)
    by_id = {t["id"]: t for t in reordered}
    assert by_id["t2"]["row_index"] == 0
    assert by_id["t1"]["row_index"] == 1

    # Recurring rule with multiple weekly occurrences packs into 1 row instead of N separate rows
    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]
    rec_res = admin_client.post(
        "/api/recurring",
        json={
            "name": "Weekly Monitor",
            "owner_id": admin_id,
            "type_id": type_id,
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 45,
            "enabled": True,
        },
    )
    assert rec_res.status_code == 200
    created_occ = rec_res.json()["created_tasks"]
    assert len(created_occ) >= 4
    occ_rows = {t["row_index"] for t in created_occ}
    # Packing reuses non-overlapping slots instead of creating one new bottom row per occurrence
    assert len(occ_rows) < len(created_occ)

    # Atomic allocate_top_slot / allocate_child_slot shift peers automatically & reject contradictory flags
    alloc_top = [dict(t) for t in top_tasks]
    r_alloc, _ = allocate_top_slot(alloc_top, 2, [], start_date="2026-12-21", placement="top")
    assert r_alloc == 0
    assert [t["row_index"] for t in alloc_top] == [1, 3]

    alloc_kids = [dict(group), dict(kid)]
    l_alloc, _ = allocate_child_slot(alloc_kids, "g1", 2, [], placement="top")
    assert l_alloc == 0
    assert alloc_kids[1]["lane_index"] == 1

    with pytest.raises(AppError) as bad_flags:
        place_top(top_tasks, 2, [], prefer_top=True, prefer_bottom=True)
    assert bad_flags.value.error_code == "INVALID_INPUT"


def test_negative_row_and_lane_indices_rejected_and_default_top_starts_today(admin_client):
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    users = {u["username"]: u["id"] for u in admin_client.get("/api/users").json()["users"]}
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]
    admin_id = users["admin"]

    # Create base group at row 0
    g0 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Base Group",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 8,
        },
    ).json()["task"]
    assert g0["row_index"] == 0

    # Negative row_index / lane_index MUST be rejected with 400 INVALID_INPUT (not bypass overlap!)
    bad_create_row = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Neg Row",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 2,
            "row_index": -1,
        },
    )
    assert bad_create_row.status_code == 400
    assert bad_create_row.json()["error_code"] == "INVALID_INPUT"

    bad_create_lane = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g0["id"],
            "name": "Neg Lane",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 2,
            "lane_index": -2,
        },
    )
    assert bad_create_lane.status_code == 400
    assert bad_create_lane.json()["error_code"] == "INVALID_INPUT"

    bad_move = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": g0["id"],
            "mode": "move",
            "start_date": g0["start_date"],
            "duration_days": g0["duration_days"],
            "row_index": -3,
            "insert": True,
        },
    )
    assert bad_move.status_code == 400
    assert bad_move.json()["error_code"] == "INVALID_INPUT"

    # Explicit non-overlapping row_index=0 merges onto row 0 WITHOUT shifting g0 down
    merged = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Explicit Row 0 Merge",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2027-01-05",
            "duration_days": 2,
            "row_index": 0,
        },
    )
    assert merged.status_code == 200
    by_id = {t["id"]: t for t in merged.json()["tasks"]}
    assert by_id[g0["id"]]["row_index"] == 0
    assert by_id[merged.json()["task"]["id"]]["row_index"] == 0

    # Omitting start_date & row_index places the new temp task at Row 0 on today
    # (next working day) and shifts the previous Row 0 down to Row 1
    expected_today = next_working_day(today_in_tz(), set()).isoformat()
    created_top = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Default Top Today",
            "type_id": type_id,
            "owner_id": admin_id,
            "duration_days": 2,
        },
    )
    assert created_top.status_code == 200
    top_task = created_top.json()["task"]
    assert top_task["row_index"] == 0
    assert top_task["start_date"] == expected_today
    after_top = {t["id"]: t for t in created_top.json()["tasks"]}
    assert after_top[g0["id"]]["row_index"] == 1


def test_legacy_db_and_json_backup_compat_and_snapshot_backfill(admin_client, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "true")
    # 1. Build a legacy SQLite DB (WITHOUT `progress` column and WITHOUT `audit_logs` table)
    legacy_db = tmp_path / "legacy.db"
    conn = sqlite3.connect(str(legacy_db))
    try:
        conn.executescript(
            """
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL,
                color TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE task_types (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name_ja TEXT NOT NULL,
                name_zh TEXT NOT NULL,
                color TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                parent_id TEXT NULL,
                name TEXT NOT NULL,
                type_id INTEGER NULL,
                owner_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'todo',
                note TEXT NOT NULL DEFAULT '',
                start_date TEXT NOT NULL,
                duration_days INTEGER NOT NULL,
                row_index INTEGER NOT NULL DEFAULT 0,
                lane_index INTEGER NOT NULL DEFAULT 0,
                lanes INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL,
                snapshot_date TEXT NOT NULL,
                created_by INTEGER NULL,
                created_by_name TEXT NOT NULL,
                memo TEXT NOT NULL DEFAULT '',
                payload_json TEXT NOT NULL
            );
            """
        )
        from backend.core.auth import hash_password

        conn.execute(
            """
            INSERT INTO users (id, username, display_name, password_hash, role, color, created_at)
            VALUES (1, 'admin', 'Kang', ?, 'admin', '#e5484d', '2026-01-01T00:00:00+09:00')
            """,
            (hash_password("admin123"),),
        )
        conn.execute(
            """
            INSERT INTO task_types (id, name_ja, name_zh, color, sort_order)
            VALUES (1, '調査', '调查', '#8ab4f8', 0)
            """
        )
        conn.execute(
            """
            INSERT INTO tasks VALUES (
                'g_old', 'group', NULL, 'Old Group', NULL, 1, 'in_progress', '',
                '2026-12-14', 10, 0, 0, 1, '2026-01-01', '2026-01-01'
            )
            """
        )
        conn.execute(
            """
            INSERT INTO tasks VALUES (
                't_old_done', 'task', 'g_old', 'Old Done', 1, 1, 'done', '',
                '2026-12-14', 3, 0, 0, 1, '2026-01-01', '2026-01-01'
            )
            """
        )
        conn.execute(
            """
            INSERT INTO tasks VALUES (
                't_old_todo', 'task', 'g_old', 'Old Todo', 1, 1, 'todo', '',
                '2026-12-17', 3, 0, 0, 1, '2026-01-01', '2026-01-01'
            )
            """
        )
        old_snap_payload = {
            "tasks": [
                {
                    "id": "g_old",
                    "kind": "group",
                    "parent_id": None,
                    "name": "Old Group",
                    "type_id": None,
                    "owner_id": 1,
                    "status": "in_progress",
                    "note": "",
                    "start_date": "2026-12-14",
                    "duration_days": 10,
                    "row_index": 0,
                    "lane_index": 0,
                    "lanes": 1,
                },
                {
                    "id": "t_old_done",
                    "kind": "task",
                    "parent_id": "g_old",
                    "name": "Old Done",
                    "type_id": 1,
                    "owner_id": 1,
                    "status": "done",
                    "note": "",
                    "start_date": "2026-12-14",
                    "duration_days": 3,
                    "row_index": 0,
                    "lane_index": 0,
                    "lanes": 1,
                },
            ],
            "users": [],
            "task_types": [],
            "holidays": [],
        }
        conn.execute(
            """
            INSERT INTO snapshots (
                id, created_at, snapshot_date, created_by, created_by_name, memo, payload_json
            ) VALUES (1, '2026-12-14T09:00:00+09:00', '2026-12-14', 1, 'Kang', 'old', ?)
            """,
            (json.dumps(old_snap_payload),),
        )
        conn.commit()
    finally:
        conn.close()

    # Upload legacy DB via restore endpoint -> migrates progress & audit_logs cleanly!
    res = admin_client.post(
        "/api/backup/restore/db",
        files={"file": ("legacy.db", legacy_db.read_bytes(), "application/octet-stream")},
        headers={"X-Forwarded-For": "192.0.2.55"},
    )
    assert res.status_code == 200

    board_tasks = {t["id"]: t for t in admin_client.get("/api/board").json()["tasks"]}
    assert board_tasks["t_old_done"]["progress"] == 100
    assert board_tasks["t_old_todo"]["progress"] == 0
    assert board_tasks["g_old"]["progress"] == 50

    # Snapshot read backfills progress cleanly on old snapshot payloads
    snap = admin_client.get("/api/snapshots/1").json()["snapshot"]
    snap_by_id = {t["id"]: t for t in snap["payload"]["tasks"]}
    assert snap_by_id["t_old_done"]["progress"] == 100
    assert snap_by_id["g_old"]["progress"] == 100

    # Restore audit log recorded with IP
    logs = admin_client.get("/api/admin/audit-logs?limit=10").json()["logs"]
    assert any(lg["action"] == "restore_db_backup" and lg["ip_address"] == "192.0.2.55" for lg in logs)

    # 2. Export JSON backup -> includes progress + audit_logs; strip them to simulate legacy JSON restore
    exported = admin_client.get("/api/backup/json").json()
    assert "audit_logs" in exported
    legacy_json = json.loads(json.dumps(exported))
    legacy_json.pop("audit_logs", None)
    for t in legacy_json["tasks"]:
        t.pop("progress", None)

    rj = admin_client.post("/api/backup/restore/json", json=legacy_json)
    assert rj.status_code == 200
    after_json = {t["id"]: t for t in admin_client.get("/api/board").json()["tasks"]}
    assert after_json["t_old_done"]["progress"] == 100
    assert after_json["g_old"]["progress"] == 50
    # Audit log only has the new restore_json_backup entry (stale pre-restore logs were cleared)
    logs_after_json = admin_client.get("/api/admin/audit-logs?limit=10").json()["logs"]
    assert len(logs_after_json) == 1
    assert logs_after_json[0]["action"] == "restore_json_backup"
