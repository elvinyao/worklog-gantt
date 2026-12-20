"""Tests for soft-archive, batch group archive/unarchive, auto-placement on conflict, and RBAC."""

from __future__ import annotations

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def _clear_board(admin_client: TestClient) -> None:
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200


def _ids(admin_client: TestClient) -> tuple[dict[str, int], list[int]]:
    board = admin_client.get("/api/board").json()
    return {u["username"]: u["id"] for u in board["users"]}, [tt["id"] for tt in board["task_types"]]


def test_group_archive_and_atomic_batch_unarchive_with_row_conflict(admin_client: TestClient):
    _clear_board(admin_client)
    users, type_ids = _ids(admin_client)

    # Create parent group with 2 children on row 0
    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Archive Group",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 5,
            "row_index": 0,
        },
    ).json()["task"]
    c1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Child 1",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]
    c2 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Child 2",
            "type_id": type_ids[1],
            "owner_id": users["member_b"],
            "start_date": "2028-06-07",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]

    # Another task on row 1 so we verify compaction after archive
    other = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Row 1 Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 3,
            "row_index": 1,
        },
    ).json()["task"]

    # Archive group -> archives group + both children with same batch_id, compacts remaining row to 0
    arch_r = admin_client.post(f"/api/tasks/{g['id']}/archive")
    assert arch_r.status_code == 200, arch_r.text
    arch_data = arch_r.json()
    assert set(arch_data["archived_ids"]) == {g["id"], c1["id"], c2["id"]}
    assert arch_data["archive_batch_id"]
    active_ids = {t["id"] for t in arch_data["tasks"]}
    assert active_ids == {other["id"]}
    assert arch_data["tasks"][0]["row_index"] == 0

    # Archived list shows all 3 tasks
    archived = admin_client.get("/api/tasks/archived").json()["tasks"]
    assert {t["id"] for t in archived} == {g["id"], c1["id"], c2["id"]}
    assert all(t["archived_at"] for t in archived)
    assert len({t["archive_batch_id"] for t in archived}) == 1

    # Trying to unarchive a child while parent is still archived -> 409 OUTSIDE_PARENT
    child_first = admin_client.post(f"/api/tasks/{c1['id']}/unarchive")
    assert_error_code(child_first, "OUTSIDE_PARENT", 409)

    # Row 0 is now occupied by `other` on overlapping dates 2028-06-05..2028-06-07!
    # Unarchiving group MUST auto-place it onto a non-overlapping row (row 1) and restore both children!
    unarch_r = admin_client.post(f"/api/tasks/{g['id']}/unarchive")
    assert unarch_r.status_code == 200, unarch_r.text
    unarch_data = unarch_r.json()
    assert set(unarch_data["restored_ids"]) == {g["id"], c1["id"], c2["id"]}
    by_id = {t["id"]: t for t in unarch_data["tasks"]}
    assert {g["id"], c1["id"], c2["id"], other["id"]}.issubset(by_id.keys())
    assert by_id[g["id"]]["row_index"] != by_id[other["id"]]["row_index"]

    # Archived list is now empty
    assert admin_client.get("/api/tasks/archived").json()["tasks"] == []


def test_unarchive_child_repositions_on_lane_conflict_or_parent_shrink(admin_client: TestClient):
    _clear_board(admin_client)
    users, type_ids = _ids(admin_client)

    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Parent",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 5,
            "row_index": 0,
        },
    ).json()["task"]
    c1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Archived Child",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]

    # Archive child alone
    assert admin_client.post(f"/api/tasks/{c1['id']}/archive").status_code == 200

    # Place another child on the exact same slot (lane 0, 2028-06-05, dur 2)
    c_blocker = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Blocker Child",
            "type_id": type_ids[1],
            "owner_id": users["member_b"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]

    # Unarchive c1 -> must succeed without overlap by moving to lane 1
    unarch = admin_client.post(f"/api/tasks/{c1['id']}/unarchive")
    assert unarch.status_code == 200, unarch.text
    by_id = {t["id"]: t for t in unarch.json()["tasks"]}
    assert by_id[c1["id"]]["lane_index"] != by_id[c_blocker["id"]]["lane_index"]
    assert by_id[g["id"]]["lanes"] == 2


def test_archive_rbac_normal_user_can_list_but_cannot_mutate(app):
    with TestClient(app) as admin_c, TestClient(app) as user_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            user_c.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        task = admin_c.get("/api/board").json()["tasks"][0]
        assert user_c.get("/api/tasks/archived").status_code == 200
        assert_error_code(user_c.post(f"/api/tasks/{task['id']}/archive"), "FORBIDDEN", 403)
        assert_error_code(user_c.post(f"/api/tasks/{task['id']}/unarchive"), "FORBIDDEN", 403)


def test_board_archived_count_and_include_archived_query_param(admin_client: TestClient):
    _clear_board(admin_client)
    users, type_ids = _ids(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    t1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Active Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "row_index": 0,
        },
    ).json()["task"]
    t2 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Soon Archived Task",
            "type_id": type_ids[1],
            "owner_id": users["member_a"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "row_index": 1,
        },
    ).json()["task"]

    # Initially archived_count == 0 and no archived_tasks key unless requested
    b0 = admin_client.get("/api/board").json()
    assert b0["archived_count"] == 0
    assert "archived_tasks" not in b0

    # Archive t2 -> archive response includes archived_count == 1
    arch = admin_client.post(f"/api/tasks/{t2['id']}/archive").json()
    assert arch["archived_count"] == 1

    # Default GET /api/board has archived_count == 1, active tasks only, no archived_tasks
    b1 = admin_client.get("/api/board").json()
    assert b1["archived_count"] == 1
    assert "archived_tasks" not in b1
    assert [t["id"] for t in b1["tasks"]] == [t1["id"]]

    # GET /api/board?include_archived=true returns archived_tasks separately
    # while keeping active tasks & conflicts clean
    b2 = admin_client.get("/api/board?include_archived=true").json()
    assert b2["archived_count"] == 1
    assert [t["id"] for t in b2["tasks"]] == [t1["id"]]
    assert [t["id"] for t in b2["archived_tasks"]] == [t2["id"]]
    assert b2["archived_tasks"][0]["archived_at"]
    assert b2["conflicts"] == {"out_of_bounds": [], "overflowing_groups": [], "overlaps": []}

    # Permanent delete of archived task decrements archived_count back to 0
    del_r = admin_client.delete(f"/api/tasks/{t2['id']}").json()
    assert del_r["archived_count"] == 0
    assert admin_client.get("/api/board").json()["archived_count"] == 0
