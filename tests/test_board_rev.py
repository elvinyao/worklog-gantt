"""Tests for optimistic concurrency (`board_rev`, `expected_rev`, `X-Board-Rev`, `BOARD_CONFLICT`)."""

from __future__ import annotations

from fastapi.testclient import TestClient

from tests.conftest import assert_error_code


def _ids(admin_client: TestClient) -> tuple[dict[str, int], list[int]]:
    board = admin_client.get("/api/board").json()
    return {u["username"]: u["id"] for u in board["users"]}, [tt["id"] for tt in board["task_types"]]


def test_board_rev_increments_and_rejects_stale_expected_rev(admin_client: TestClient):
    board0 = admin_client.get("/api/board").json()
    assert isinstance(board0["board_rev"], int)
    rev0 = board0["board_rev"]
    users, type_ids = _ids(admin_client)

    # Create with matching expected_rev in body succeeds and increments board_rev
    create_r = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Rev Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "expected_rev": rev0,
        },
    )
    assert create_r.status_code == 200, create_r.text
    rev1 = create_r.json()["board_rev"]
    assert rev1 == rev0 + 1
    task = create_r.json()["task"]

    # Stale expected_rev in body -> 409 BOARD_CONFLICT with fresh board_rev & tasks
    stale_create = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Stale Create",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-12",
            "duration_days": 1,
            "expected_rev": rev0,
        },
    )
    assert_error_code(stale_create, "BOARD_CONFLICT", 409)
    conflict_body = stale_create.json()
    assert conflict_body["board_rev"] == rev1
    assert any(t["id"] == task["id"] for t in conflict_body["tasks"])

    # Stale X-Board-Rev header on PATCH -> 409 BOARD_CONFLICT
    stale_patch = admin_client.patch(
        f"/api/tasks/{task['id']}",
        headers={"X-Board-Rev": str(rev0)},
        json={"name": "Should Fail"},
    )
    assert_error_code(stale_patch, "BOARD_CONFLICT", 409)
    assert stale_patch.json()["board_rev"] == rev1

    # Matching X-Board-Rev header on PATCH -> succeeds and bumps rev
    ok_patch = admin_client.patch(
        f"/api/tasks/{task['id']}",
        headers={"X-Board-Rev": str(rev1)},
        json={"name": "Updated Name"},
    )
    assert ok_patch.status_code == 200, ok_patch.text
    rev2 = ok_patch.json()["board_rev"]
    assert rev2 == rev1 + 1

    # Stale expected_rev on PUT /api/board/tasks/move -> 409 BOARD_CONFLICT
    stale_move = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": task["id"],
            "mode": "move",
            "start_date": "2028-06-06",
            "duration_days": 2,
            "row_index": task["row_index"],
            "expected_rev": rev1,
        },
    )
    assert_error_code(stale_move, "BOARD_CONFLICT", 409)
    assert stale_move.json()["board_rev"] == rev2

    # Stale expected_rev on archive, repair, and delete -> 409 BOARD_CONFLICT
    assert_error_code(
        admin_client.post(f"/api/tasks/{task['id']}/archive", json={"expected_rev": rev1}),
        "BOARD_CONFLICT",
        409,
    )
    assert_error_code(
        admin_client.post("/api/board/repair", json={"expected_rev": rev1}),
        "BOARD_CONFLICT",
        409,
    )
    assert_error_code(
        admin_client.delete(f"/api/tasks/{task['id']}", headers={"X-Board-Rev": str(rev1)}),
        "BOARD_CONFLICT",
        409,
    )

    # Archive with matching rev succeeds and bumps rev; unarchive with stale rev conflicts
    arch_r = admin_client.post(f"/api/tasks/{task['id']}/archive", json={"expected_rev": rev2})
    assert arch_r.status_code == 200, arch_r.text
    rev3 = arch_r.json()["board_rev"]
    assert rev3 == rev2 + 1

    assert_error_code(
        admin_client.post(f"/api/tasks/{task['id']}/unarchive", json={"expected_rev": rev2}),
        "BOARD_CONFLICT",
        409,
    )

    unarch_r = admin_client.post(f"/api/tasks/{task['id']}/unarchive", json={"expected_rev": rev3})
    assert unarch_r.status_code == 200, unarch_r.text
    rev4 = unarch_r.json()["board_rev"]
    assert rev4 == rev3 + 1

    # Invalid X-Board-Rev header -> 400 INVALID_INPUT
    bad_hdr = admin_client.delete(f"/api/tasks/{task['id']}", headers={"X-Board-Rev": "not-an-int"})
    assert_error_code(bad_hdr, "INVALID_INPUT", 400)

    # Delete with matching header succeeds and bumps rev
    del_r = admin_client.delete(f"/api/tasks/{task['id']}", headers={"X-Board-Rev": str(rev4)})
    assert del_r.status_code == 200
    assert del_r.json()["board_rev"] == rev4 + 1
