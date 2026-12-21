from __future__ import annotations

import uuid

from backend.domain.scheduler import place_child, place_top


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


def test_uuid_ids_progress_and_group_average(admin_client, user_client):
    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    # Create parent group -> UUID ID, placed at bottom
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
    max_existing_row = max(
        t["row_index"] for t in g_res.json()["tasks"] if t["parent_id"] is None and t["id"] != group["id"]
    )
    assert group["row_index"] == max_existing_row + 1

    # Create two child tasks with progress 20 and 80 -> group progress becomes 50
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
    assert c2["lane_index"] == 1
    board_tasks = c2_res.json()["tasks"]
    parent_after = next(t for t in board_tasks if t["id"] == group["id"])
    assert parent_after["progress"] == 50

    # Validation rejects out-of-range and non-integer progress
    for bad in (-1, 101, True, "50"):
        r = admin_client.patch(f"/api/tasks/{c1['id']}", json={"progress": bad})
        assert r.status_code == 400

    # Updating child 1 to 100 updates parent average to 90
    upd = admin_client.patch(f"/api/tasks/{c1['id']}", json={"progress": 100})
    assert upd.status_code == 200
    parent_updated = next(t for t in upd.json()["tasks"] if t["id"] == group["id"])
    assert parent_updated["progress"] == 90

    # Audit logs record action, user, target, and X-Forwarded-For IP
    logs_res = admin_client.get("/api/admin/audit-logs?limit=20")
    assert logs_res.status_code == 200
    logs = logs_res.json()["logs"]
    g_log = next(lg for lg in logs if lg["target_id"] == group["id"] and lg["action"] == "create_task")
    assert g_log["ip_address"] == "203.0.113.10"
    assert g_log["target_name"] == "UUID Group"
    assert g_log["created_at"]

    # Non-admin receives 403 for audit logs
    assert user_client.get("/api/admin/audit-logs").status_code == 403


def test_place_top_and_place_child_default_to_bottom():
    top_tasks = [
        _task("t1", start_date="2026-12-14", duration_days=3, row_index=0),
        _task("t2", start_date="2026-12-14", duration_days=3, row_index=2),
    ]
    row, _ = place_top(top_tasks, 2, [], start_date="2026-12-21")
    assert row == 3

    group = _task("g1", kind="group", start_date="2026-12-14", duration_days=10, row_index=0)
    kid = _task("k1", parent_id="g1", start_date="2026-12-14", duration_days=2, lane_index=0)
    lane, _ = place_child([group, kid], "g1", 2, [])
    assert lane == 1
