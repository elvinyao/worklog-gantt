"""Bulk actions on several selected tasks (G-07): owner, status, shift by working days, archive."""

from __future__ import annotations

from backend.domain.bulk import bulk_shift, expand_selection
from backend.domain.scheduler import WorkingCalendar, detect_board_conflicts
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

CAL = WorkingCalendar(holidays=frozenset(), workdays=frozenset(), work_week=frozenset(range(5)))


def _task(tid, start, days, *, row=0, parent=None, lane=0, kind="task"):
    return {
        "id": tid,
        "kind": kind,
        "parent_id": parent,
        "name": tid,
        "start_date": start,
        "duration_days": days,
        "row_index": row,
        "lane_index": lane,
        "lanes": 1,
        "status": "todo",
        "progress": 0,
    }


def test_a_selected_group_stands_for_its_tasks():
    tasks = [
        _task("g", "2026-12-07", 5, kind="group"),
        _task("c1", "2026-12-07", 2, parent="g"),
        _task("c2", "2026-12-09", 2, parent="g", lane=1),
        _task("t", "2026-12-07", 1, row=1),
    ]
    assert expand_selection(tasks, ["c1", "g", "t"]) == ["g", "c1", "c2", "t"]
    assert expand_selection(tasks, ["c2"]) == ["c2"]


def test_shift_moves_groups_with_their_tasks_and_stretches_a_group_for_a_lone_task():
    tasks = [
        _task("g", "2026-12-07", 5, kind="group"),
        _task("c1", "2026-12-07", 2, parent="g"),
        _task("h", "2026-12-07", 3, row=1, kind="group"),
        _task("d1", "2026-12-08", 2, parent="h"),
        _task("t", "2026-12-11", 1, row=2),
    ]
    moved = {x["id"]: x for x in bulk_shift(tasks, ["g", "d1", "t"], 3, CAL)}
    # Mon 7 + 3 working days = Thu 10; the group's task keeps its place inside the group.
    assert moved["g"]["start_date"] == "2026-12-10" and moved["c1"]["start_date"] == "2026-12-10"
    # d1 moved alone to Fri 11 - Mon 14, past its group (Mon 7 - Wed 9): the group now ends Mon 14.
    assert moved["d1"]["start_date"] == "2026-12-11"
    assert moved["h"]["start_date"] == "2026-12-07" and moved["h"]["duration_days"] == 6
    # Fri 11 + 3 working days skips the weekend.
    assert moved["t"]["start_date"] == "2026-12-16"
    found = detect_board_conflicts(list(moved.values()), CAL)
    assert found["out_of_bounds"] == [] and found["overlaps"] == []

    back = {x["id"]: x for x in bulk_shift(list(moved.values()), ["g", "t"], -3, CAL)}
    assert back["g"]["start_date"] == "2026-12-07" and back["t"]["start_date"] == "2026-12-11"


def _board(client: TestClient) -> tuple[int, dict[str, str], int]:
    board = client.post("/api/boards", json={"name": "Bulk"}).json()["board"]["id"]
    owner = client.get("/api/auth/me").json()["user"]["id"]
    q = f"?board={board}"
    group = client.post(
        f"/api/tasks{q}",
        json={
            "kind": "group",
            "name": "G",
            "owner_id": owner,
            "start_date": "2026-12-07",
            "duration_days": 5,
        },
    )
    assert group.status_code in (200, 201), group.text
    gid = next(t["id"] for t in group.json()["tasks"] if t["name"] == "G")
    for name, start, days, parent in (
        ("K", "2026-12-07", 2, gid),
        ("A", "2026-12-07", 3, None),
        ("B", "2026-12-14", 2, None),
    ):
        made = client.post(
            f"/api/tasks{q}",
            json={
                "kind": "task",
                "name": name,
                "owner_id": owner,
                "start_date": start,
                "duration_days": days,
                "parent_id": parent,
            },
        )
        assert made.status_code in (200, 201), made.text
    ids = {t["name"]: t["id"] for t in client.get(f"/api/board{q}").json()["tasks"]}
    return board, ids, owner


def test_bulk_update_owner_status_and_shift(admin_client: TestClient, user_client: TestClient):
    board, ids, owner = _board(admin_client)
    q = f"?board={board}"
    other = next(u["id"] for u in admin_client.get(f"/api/board{q}").json()["users"] if u["id"] != owner)
    url = f"/api/tasks/bulk/update{q}"

    assert user_client.post(url, json={"task_ids": [ids["A"]], "status": "done"}).status_code == 403
    assert_error_code(admin_client.post(url, json={"task_ids": [], "status": "done"}), "INVALID_INPUT", 400)
    assert_error_code(admin_client.post(url, json={"task_ids": [ids["A"]]}), "INVALID_INPUT", 400)
    assert_error_code(
        admin_client.post(url, json={"task_ids": [ids["A"]], "shift_days": 0}), "INVALID_INPUT", 400
    )
    assert_error_code(
        admin_client.post(url, json={"task_ids": [ids["A"], "nope"], "status": "done"}), "NOT_FOUND", 404
    )
    assert_error_code(
        admin_client.post(url, json={"task_ids": [ids["A"]], "owner_id": 999999}), "NOT_FOUND", 404
    )
    rev = admin_client.get(f"/api/board{q}").json()["board_rev"]
    assert_error_code(
        admin_client.post(url, json={"task_ids": [ids["A"]], "status": "done", "expected_rev": rev - 1}),
        "BOARD_CONFLICT",
        409,
    )

    res = admin_client.post(
        url, json={"task_ids": [ids["A"], ids["G"]], "owner_id": other, "status": "done", "shift_days": 2}
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["board_rev"] == rev + 1 and "dependencies" in body
    by_name = {t["name"]: t for t in body["tasks"]}
    assert by_name["A"]["owner_id"] == other and by_name["G"]["owner_id"] == other
    assert by_name["K"]["owner_id"] == owner  # only what was selected changes owner
    # Done sets progress to 100 on tasks; a group's state follows its tasks.
    assert (by_name["A"]["status"], by_name["A"]["progress"]) == ("done", 100)
    assert by_name["G"]["status"] != "done"
    # Mon 7 + 2 working days; the group takes its task along; B was not selected.
    assert by_name["A"]["start_date"] == "2026-12-09" and by_name["G"]["start_date"] == "2026-12-09"
    assert by_name["K"]["start_date"] == "2026-12-09" and by_name["B"]["start_date"] == "2026-12-14"


def test_bulk_archive_is_one_batch_and_scoped_to_the_board(admin_client: TestClient):
    board, ids, _ = _board(admin_client)
    q = f"?board={board}"
    # An id from this board is unknown on the default board.
    assert_error_code(
        admin_client.post("/api/tasks/bulk/archive", json={"task_ids": [ids["A"]]}), "NOT_FOUND", 404
    )
    res = admin_client.post(f"/api/tasks/bulk/archive{q}", json={"task_ids": [ids["K"], ids["G"], ids["A"]]})
    assert res.status_code == 200, res.text
    body = res.json()
    assert sorted(body["archived_ids"]) == sorted([ids["G"], ids["K"], ids["A"]])
    assert [t["name"] for t in body["tasks"]] == ["B"] and body["archived_count"] == 3
    # One batch: bringing one of them back restores what went with it.
    back = admin_client.post(f"/api/tasks/{ids['G']}/unarchive{q}")
    assert back.status_code == 200
    assert {"G", "K"} <= {t["name"] for t in back.json()["tasks"]}
