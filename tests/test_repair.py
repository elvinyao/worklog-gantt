"""Tests for holiday-drift conflict detection and 1-click board repair (`POST /api/board/repair`)."""

from __future__ import annotations

from backend.domain.scheduler import detect_board_conflicts, repair_board_conflicts, validate_board
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def _clear_board(admin_client: TestClient) -> None:
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200


def test_detect_and_repair_conflicts_after_holiday_removal(admin_client: TestClient):
    _clear_board(admin_client)
    board = admin_client.get("/api/board").json()
    users = {u["username"]: u["id"] for u in board["users"]}
    type_id = board["task_types"][0]["id"]

    # Set holidays 2028-06-07..2028-06-08 (Wed-Thu)
    assert (
        admin_client.put("/api/holidays", json={"holidays": ["2028-06-07", "2028-06-08"]}).status_code == 200
    )

    # Group: Mon 2028-06-05, dur=4 -> 6/5, 6/6, 6/9 (Fri), 6/12 (Mon)
    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Holiday Group",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 4,
            "row_index": 0,
        },
    ).json()["task"]

    # Child: Fri 2028-06-09, dur=2 -> 6/9, 6/12 (fits inside group while 6/7-6/8 are holidays)
    c = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Drifting Child",
            "type_id": type_id,
            "owner_id": users["member_a"],
            "start_date": "2028-06-09",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]

    # Initially zero conflicts
    b0 = admin_client.get("/api/board").json()
    assert b0["conflicts"] == {"out_of_bounds": [], "overflowing_groups": [], "overlaps": []}

    # Remove the holidays -> group now ends Thu 2028-06-08, leaving child (6/9..6/12) out of bounds!
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    b1 = admin_client.get("/api/board").json()
    assert c["id"] in b1["conflicts"]["out_of_bounds"]
    assert g["id"] in b1["conflicts"]["overflowing_groups"]
    rev_before = b1["board_rev"]

    # 1-click repair pulls child back inside group preserving duration=2 (ends 6/8 -> starts 6/7)
    rep = admin_client.post("/api/board/repair", json={"expected_rev": rev_before})
    assert rep.status_code == 200, rep.text
    rep_data = rep.json()
    assert rep_data["fixed_count"] >= 1
    assert rep_data["board_rev"] == rev_before + 1
    assert rep_data["conflicts"] == {"out_of_bounds": [], "overflowing_groups": [], "overlaps": []}

    by_id = {t["id"]: t for t in rep_data["tasks"]}
    assert by_id[c["id"]]["duration_days"] == 2
    assert by_id[c["id"]]["start_date"] == "2028-06-07"

    # Calling repair again when clean is a no-op (fixed_count=0, rev unchanged)
    rep2 = admin_client.post("/api/board/repair")
    assert rep2.status_code == 200
    assert rep2.json()["fixed_count"] == 0
    assert rep2.json()["board_rev"] == rep_data["board_rev"]


def test_repair_unit_handles_overlaps_and_oversized_child():
    tasks = [
        {
            "id": "g1",
            "kind": "group",
            "parent_id": None,
            "name": "G1",
            "type_id": None,
            "owner_id": 1,
            "status": "todo",
            "note": "",
            "start_date": "2028-06-05",
            "duration_days": 3,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": "c_big",
            "kind": "task",
            "parent_id": "g1",
            "name": "Oversized Child",
            "type_id": 1,
            "owner_id": 1,
            "status": "todo",
            "note": "",
            "start_date": "2028-06-05",
            "duration_days": 5,  # longer than parent 3
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": "c_sib",
            "kind": "task",
            "parent_id": "g1",
            "name": "Sibling Overlap",
            "type_id": 1,
            "owner_id": 1,
            "status": "todo",
            "note": "",
            "start_date": "2028-06-06",
            "duration_days": 2,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
        },
        {
            "id": "t_clash",
            "kind": "task",
            "parent_id": None,
            "name": "Top Overlap",
            "type_id": 1,
            "owner_id": 1,
            "status": "todo",
            "note": "",
            "start_date": "2028-06-06",
            "duration_days": 2,
            "row_index": 0,  # overlaps g1 on row 0
            "lane_index": 0,
            "lanes": 1,
        },
    ]
    conflicts = detect_board_conflicts(tasks, set())
    assert "c_big" in conflicts["out_of_bounds"]
    assert "g1" in conflicts["overflowing_groups"]
    assert {"g1", "t_clash", "c_big", "c_sib"}.issubset(set(conflicts["overlaps"]))

    repaired, fixed_count = repair_board_conflicts(tasks, set())
    assert fixed_count >= 3
    # Repaired board passes strict full validation cleanly
    validate_board(repaired, set())
    assert detect_board_conflicts(repaired, set()) == {
        "out_of_bounds": [],
        "overflowing_groups": [],
        "overlaps": [],
    }
    by_id = {t["id"]: t for t in repaired}
    assert by_id["c_big"]["duration_days"] == 3
    assert by_id["c_big"]["lane_index"] != by_id["c_sib"]["lane_index"]
    assert by_id["g1"]["row_index"] != by_id["t_clash"]["row_index"]


def test_repair_rbac_forbidden_for_normal_user(user_client: TestClient):
    assert_error_code(user_client.post("/api/board/repair"), "FORBIDDEN", 403)
