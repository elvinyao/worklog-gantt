"""Changing a task's place in the hierarchy: ad hoc task <-> group <-> task of a group."""

from __future__ import annotations

from typing import Any

import pytest
from backend.core.errors import AppError
from backend.domain.hierarchy import apply_hierarchy_change
from backend.domain.scheduler import WorkingCalendar, detect_board_conflicts
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

CAL = WorkingCalendar(holidays=frozenset(), workdays=frozenset(), work_week=frozenset(range(5)))


def _task(tid, start, days, *, row=0, parent=None, lane=0, kind="task", type_id=1, milestone=False):
    return {
        "id": tid,
        "kind": kind,
        "parent_id": parent,
        "name": tid,
        "type_id": None if kind == "group" else type_id,
        "is_milestone": milestone,
        "start_date": start,
        "duration_days": days,
        "row_index": row,
        "lane_index": lane,
        "lanes": 1,
        "status": "todo",
        "progress": 0,
    }


def _by_id(tasks: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {t["id"]: t for t in tasks}


def _clean(tasks: list[dict[str, Any]]) -> None:
    found = detect_board_conflicts(tasks, CAL)
    assert found["out_of_bounds"] == [] and found["overlaps"] == []


# 2027-03-01 is a Monday.
def test_a_task_moves_into_a_group_and_takes_a_free_lane():
    tasks = [
        _task("g", "2027-03-01", 10, kind="group"),
        _task("c1", "2027-03-01", 5, parent="g"),
        _task("t", "2027-03-03", 2, row=1),
        _task("u", "2027-03-08", 2, row=2),
    ]
    after = _by_id(apply_hierarchy_change(tasks, "t", "task", "g", CAL))
    # overlaps c1 on lane 0, so it gets the next lane; its dates are untouched
    assert (after["t"]["parent_id"], after["t"]["lane_index"]) == ("g", 1)
    assert (after["t"]["start_date"], after["t"]["duration_days"]) == ("2027-03-03", 2)
    assert after["g"]["lanes"] == 2
    assert (after["g"]["start_date"], after["g"]["duration_days"]) == ("2027-03-01", 10)
    # the row it left is closed up
    assert after["u"]["row_index"] == 1
    _clean(list(after.values()))

    # a task that fits beside c1 shares lane 0
    after = _by_id(apply_hierarchy_change(tasks, "u", "task", "g", CAL))
    assert (after["u"]["parent_id"], after["u"]["lane_index"]) == ("g", 0)


def test_a_task_outside_the_group_range_stretches_the_group():
    tasks = [
        _task("g", "2027-03-08", 5, kind="group"),
        _task("c1", "2027-03-08", 5, parent="g"),
        _task("early", "2027-03-03", 2, row=1),
        _task("late", "2027-03-15", 3, row=2),
    ]
    after = _by_id(apply_hierarchy_change(tasks, "early", "task", "g", CAL))
    # Wed 3 - Fri 12 is 8 working days
    assert (after["g"]["start_date"], after["g"]["duration_days"]) == ("2027-03-03", 8)
    assert after["early"]["start_date"] == "2027-03-03"
    _clean(list(after.values()))

    after = _by_id(apply_hierarchy_change(tasks, "late", "task", "g", CAL))
    # Mon 8 - Wed 17
    assert (after["g"]["start_date"], after["g"]["duration_days"]) == ("2027-03-08", 8)
    _clean(list(after.values()))


def test_a_stretched_group_leaves_a_row_it_would_now_overlap():
    tasks = [
        _task("g", "2027-03-08", 5, kind="group", row=0),
        _task("mate", "2027-03-01", 3, row=0),  # shares the group's row, before it
        _task("t", "2027-03-02", 2, row=1),
        _task("below", "2027-03-01", 10, row=2),
    ]
    after = _by_id(apply_hierarchy_change(tasks, "t", "task", "g", CAL))
    assert after["g"]["start_date"] == "2027-03-02"
    assert after["g"]["row_index"] == 0
    assert after["mate"]["row_index"] == 1 and after["below"]["row_index"] == 2
    _clean(list(after.values()))


def test_a_child_becomes_an_ad_hoc_task_right_below_its_group():
    tasks = [
        _task("top", "2027-03-01", 3, row=0),
        _task("g", "2027-03-01", 10, kind="group", row=1),
        _task("c1", "2027-03-01", 5, parent="g"),
        _task("c2", "2027-03-01", 5, parent="g", lane=1),
        _task("below", "2027-03-01", 10, row=2),
    ]
    after = _by_id(apply_hierarchy_change(tasks, "c1", "task", None, CAL))
    assert (after["c1"]["parent_id"], after["c1"]["row_index"]) == (None, 2)
    assert after["below"]["row_index"] == 3
    # the lane it left is closed up
    assert after["c2"]["lane_index"] == 0 and after["g"]["lanes"] == 1
    _clean(list(after.values()))


def test_a_child_moves_to_another_group():
    tasks = [
        _task("g", "2027-03-01", 10, kind="group", row=0),
        _task("c1", "2027-03-01", 5, parent="g"),
        _task("h", "2027-03-01", 5, kind="group", row=1),
        _task("d1", "2027-03-01", 5, parent="h"),
    ]
    after = _by_id(apply_hierarchy_change(tasks, "c1", "task", "h", CAL))
    assert (after["c1"]["parent_id"], after["c1"]["lane_index"]) == ("h", 1)
    assert after["h"]["lanes"] == 2
    _clean(list(after.values()))


def test_task_and_group_turn_into_each_other():
    tasks = [
        _task("t", "2027-03-01", 3, row=0, milestone=True),
        _task("g", "2027-03-01", 10, kind="group", row=1),
        _task("c1", "2027-03-01", 5, parent="g"),
        _task("empty", "2027-03-01", 5, kind="group", row=2),
    ]
    after = _by_id(apply_hierarchy_change(tasks, "t", "group", None, CAL))
    assert (after["t"]["kind"], after["t"]["type_id"], after["t"]["is_milestone"]) == ("group", None, False)
    assert after["t"]["row_index"] == 0

    # a child can become a group too
    after = _by_id(apply_hierarchy_change(tasks, "c1", "group", None, CAL))
    assert (after["c1"]["kind"], after["c1"]["parent_id"], after["c1"]["row_index"]) == ("group", None, 2)

    after = _by_id(apply_hierarchy_change(tasks, "empty", "task", None, CAL))
    assert (after["empty"]["kind"], after["empty"]["row_index"]) == ("task", 2)
    # an empty group can also go straight into another group
    after = _by_id(apply_hierarchy_change(tasks, "empty", "task", "g", CAL))
    assert (after["empty"]["kind"], after["empty"]["parent_id"]) == ("task", "g")

    with pytest.raises(AppError) as err:
        apply_hierarchy_change(tasks, "g", "task", None, CAL)
    assert err.value.error_code == "GROUP_NOT_EMPTY"


def test_refused_changes():
    tasks = [
        _task("g", "2027-03-01", 10, kind="group", row=0),
        _task("c1", "2027-03-01", 5, parent="g"),
        _task("t", "2027-03-01", 3, row=1),
        _task("u", "2027-03-01", 3, row=2),
    ]
    cases = [
        (("t", "task", None), "INVALID_INPUT"),  # already an ad hoc task
        (("c1", "task", "g"), "INVALID_INPUT"),  # already in that group
        (("t", "task", "t"), "INVALID_INPUT"),
        (("t", "task", "u"), "PARENT_IMMUTABLE"),  # parent is not a group
        (("t", "group", "g"), "PARENT_IMMUTABLE"),  # a group has no parent
        (("t", "task", "nope"), "NOT_FOUND"),
        (("nope", "task", None), "NOT_FOUND"),
        (("t", "epic", None), "INVALID_INPUT"),
    ]
    for args, code in cases:
        with pytest.raises(AppError) as err:
            apply_hierarchy_change(tasks, *args, CAL)
        assert err.value.error_code == code, args


def test_a_link_between_task_and_group_blocks_the_move():
    tasks = [
        _task("g", "2027-03-08", 5, kind="group", row=0),
        _task("c1", "2027-03-08", 5, parent="g"),
        _task("t", "2027-03-01", 3, row=1),
        _task("u", "2027-03-01", 3, row=2),
    ]
    for deps in (
        [{"predecessor_id": "t", "successor_id": "g"}],
        [{"predecessor_id": "t", "successor_id": "u"}, {"predecessor_id": "u", "successor_id": "g"}],
    ):
        with pytest.raises(AppError) as err:
            apply_hierarchy_change(tasks, "t", "task", "g", CAL, all_tasks=tasks, all_deps=deps)
        assert err.value.error_code == "HIERARCHY_DEPENDENCY_LOOP"
    # a link between two tasks of the group is fine
    ok = apply_hierarchy_change(
        tasks,
        "t",
        "task",
        "g",
        CAL,
        all_tasks=tasks,
        all_deps=[{"predecessor_id": "t", "successor_id": "c1"}],
    )
    assert _by_id(ok)["t"]["parent_id"] == "g"


# --- API -------------------------------------------------------------------------------------


def _new_board(client: TestClient) -> int:
    resp = client.post("/api/boards", json={"name": "Hierarchy"})
    assert resp.status_code == 201, resp.text
    return int(resp.json()["board"]["id"])


def _board(client: TestClient, board: int) -> dict[str, Any]:
    resp = client.get(f"/api/board?board={board}")
    assert resp.status_code == 200, resp.text
    return resp.json()


def _create(client: TestClient, board: int, name: str, start: str, days: int, **extra: Any) -> dict[str, Any]:
    data = _board(client, board)
    payload = {
        "kind": "task",
        "name": name,
        "owner_id": data["users"][0]["id"],
        "type_id": data["task_types"][0]["id"],
        "start_date": start,
        "duration_days": days,
        **extra,
    }
    if payload["kind"] == "group":
        payload.pop("type_id")
    resp = client.post(f"/api/tasks?board={board}", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()["task"]


def _move(client: TestClient, board: int, task_id: str, kind: str, parent_id: str | None, **extra: Any):
    return client.put(
        f"/api/tasks/{task_id}/hierarchy?board={board}",
        json={"kind": kind, "parent_id": parent_id, **extra},
    )


def test_api_round_trip_through_every_role(admin_client: TestClient):
    board = _new_board(admin_client)
    group = _create(admin_client, board, "Group", "2027-03-08", 5, kind="group")
    other = _create(admin_client, board, "Other", "2027-03-08", 5, kind="group")
    task = _create(admin_client, board, "Task", "2027-03-03", 2, progress=40, is_milestone=False)

    # ad hoc task -> task of a group (stretching the group)
    resp = _move(admin_client, board, task["id"], "task", group["id"])
    assert resp.status_code == 200, resp.text
    body = resp.json()
    tasks = _by_id(body["tasks"])
    assert body["task"]["parent_id"] == group["id"]
    assert tasks[group["id"]]["start_date"] == "2027-03-03"
    assert tasks[group["id"]]["progress"] == 40, "the group's progress follows its tasks"
    assert body["board_rev"] == _board(admin_client, board)["board_rev"]

    # -> task of another group
    body = _move(admin_client, board, task["id"], "task", other["id"]).json()
    tasks = _by_id(body["tasks"])
    assert tasks[task["id"]]["parent_id"] == other["id"]
    assert tasks[group["id"]]["progress"] == 0, "an emptied group starts over"
    assert tasks[other["id"]]["progress"] == 40

    # -> ad hoc task, on the row below the group it left
    body = _move(admin_client, board, task["id"], "task", None).json()
    tasks = _by_id(body["tasks"])
    assert tasks[task["id"]]["parent_id"] is None
    assert tasks[task["id"]]["row_index"] == tasks[other["id"]]["row_index"] + 1
    assert tasks[other["id"]]["progress"] == 0

    # -> group -> ad hoc task again
    body = _move(admin_client, board, task["id"], "group", None).json()
    assert (body["task"]["kind"], body["task"]["type_id"]) == ("group", None)
    body = _move(admin_client, board, task["id"], "task", None).json()
    first_type = _board(admin_client, board)["task_types"][0]["id"]
    assert (body["task"]["kind"], body["task"]["type_id"]) == ("task", first_type), "a task has a type again"

    found = _board(admin_client, board)["conflicts"]
    assert found["out_of_bounds"] == [] and found["overlaps"] == []
    log = admin_client.get("/api/admin/audit-logs?limit=1").json()["logs"][0]
    assert log["action"] == "change_task_hierarchy" and log["target_id"] == task["id"]


def test_api_guards(admin_client: TestClient, user_client: TestClient):
    board = _new_board(admin_client)
    group = _create(admin_client, board, "Group", "2027-03-01", 10, kind="group")
    child = _create(admin_client, board, "Child", "2027-03-01", 2, parent_id=group["id"])
    task = _create(admin_client, board, "Task", "2027-03-03", 2)
    rev = _board(admin_client, board)["board_rev"]

    # administrators only
    resp = user_client.put(
        f"/api/tasks/{task['id']}/hierarchy?board={board}", json={"kind": "task", "parent_id": group["id"]}
    )
    assert resp.status_code == 403

    assert_error_code(_move(admin_client, board, task["id"], "task", group["id"], expected_rev=rev - 1),
                      "BOARD_CONFLICT", 409)  # fmt: skip
    # a task of another board is not found on this one
    default_task = admin_client.get("/api/board").json()["tasks"][0]
    assert_error_code(_move(admin_client, board, default_task["id"], "group", None), "NOT_FOUND", 404)
    assert_error_code(_move(admin_client, board, task["id"], "task", default_task["id"]), "NOT_FOUND", 404)

    # a group with tasks stays a group
    assert_error_code(_move(admin_client, board, group["id"], "task", None), "GROUP_NOT_EMPTY", 409)
    # ...also while its only task is archived
    assert admin_client.post(f"/api/tasks/{child['id']}/archive?board={board}").status_code == 200
    assert_error_code(_move(admin_client, board, group["id"], "task", None), "GROUP_NOT_EMPTY", 409)
    assert admin_client.post(f"/api/tasks/{child['id']}/unarchive?board={board}").status_code == 200
    assert admin_client.delete(f"/api/tasks/{child['id']}?board={board}").status_code == 200
    # ...and while a recurring rule creates tasks in it
    rule = admin_client.post(
        f"/api/recurring?board={board}",
        json={
            "name": "Weekly",
            "parent_id": group["id"],
            "owner_id": task["owner_id"],
            "type_id": task["type_id"],
            "duration_days": 1,
            "cron_expr": "0 0 * * 1",
            "horizon_days": 7,
            "enabled": False,
        },
    )
    assert rule.status_code == 200, rule.text
    assert_error_code(_move(admin_client, board, group["id"], "task", None), "GROUP_NOT_EMPTY", 409)

    # PATCH still refuses to change the hierarchy
    resp = admin_client.patch(f"/api/tasks/{task['id']}?board={board}", json={"parent_id": group["id"]})
    assert_error_code(resp, "PARENT_IMMUTABLE", 400)

    # nothing above changed the board
    assert _board(admin_client, board)["board_rev"] == rev + 3  # archive, unarchive, delete


def test_api_refuses_a_move_that_closes_a_dependency_loop(admin_client: TestClient):
    board = _new_board(admin_client)
    group = _create(admin_client, board, "Group", "2027-03-08", 5, kind="group")
    task = _create(admin_client, board, "Task", "2027-03-01", 2)
    dep = admin_client.post(
        f"/api/dependencies?board={board}",
        json={"predecessor_id": task["id"], "successor_id": group["id"]},
    )
    assert dep.status_code == 201, dep.text
    resp = _move(admin_client, board, task["id"], "task", group["id"])
    assert_error_code(resp, "HIERARCHY_DEPENDENCY_LOOP", 409)
    assert _by_id(_board(admin_client, board)["tasks"])[task["id"]]["parent_id"] is None


def test_undo_and_redo_of_a_hierarchy_change(admin_client: TestClient):
    board = _new_board(admin_client)
    group = _create(admin_client, board, "Group", "2027-03-08", 5, kind="group")
    task = _create(admin_client, board, "Task", "2027-03-03", 2)
    before = _board(admin_client, board)

    after = _move(admin_client, board, task["id"], "task", group["id"]).json()
    undone = admin_client.put(
        f"/api/board/state?board={board}",
        json={"tasks": before["tasks"], "expected_rev": after["board_rev"], "direction": "undo"},
    )
    assert undone.status_code == 200, undone.text
    tasks = _by_id(undone.json()["tasks"])
    assert tasks[task["id"]]["parent_id"] is None
    assert (tasks[group["id"]]["start_date"], tasks[group["id"]]["duration_days"]) == ("2027-03-08", 5)

    redone = admin_client.put(
        f"/api/board/state?board={board}",
        json={"tasks": after["tasks"], "expected_rev": undone.json()["board_rev"], "direction": "redo"},
    )
    assert redone.status_code == 200, redone.text
    assert _by_id(redone.json()["tasks"])[task["id"]]["parent_id"] == group["id"]

    # task -> group, then a recurring rule is attached: undo may not turn it back into a task
    solo = _create(admin_client, board, "Solo", "2027-03-01", 2)
    before = _board(admin_client, board)
    after = _move(admin_client, board, solo["id"], "group", None).json()
    rule = admin_client.post(
        f"/api/recurring?board={board}",
        json={
            "name": "Weekly",
            "parent_id": solo["id"],
            "owner_id": solo["owner_id"],
            "type_id": solo["type_id"],
            "duration_days": 1,
            "cron_expr": "0 0 * * 1",
            "horizon_days": 7,
            "enabled": False,
        },
    )
    assert rule.status_code == 200, rule.text
    rev = _board(admin_client, board)["board_rev"]
    resp = admin_client.put(
        f"/api/board/state?board={board}",
        json={"tasks": before["tasks"], "expected_rev": rev, "direction": "undo"},
    )
    assert_error_code(resp, "UNDO_UNAVAILABLE", 409)
    assert after["task"]["kind"] == "group"


def test_restoring_one_task_from_a_snapshot_keeps_the_tasks_of_a_new_group(admin_client: TestClient):
    board = _new_board(admin_client)
    task = _create(admin_client, board, "Task", "2027-03-01", 5)
    snap = admin_client.post(f"/api/snapshots?board={board}", json={"memo": "before"})
    assert snap.status_code == 200, snap.text
    snap_id = snap.json()["snapshot"]["id"]

    assert _move(admin_client, board, task["id"], "group", None).status_code == 200
    child = _create(admin_client, board, "Child", "2027-03-01", 2, parent_id=task["id"])

    resp = admin_client.post(f"/api/snapshots/{snap_id}/restore-task/{task['id']}?board={board}")
    assert_error_code(resp, "GROUP_NOT_EMPTY", 409)
    tasks = _by_id(_board(admin_client, board)["tasks"])
    assert tasks[task["id"]]["kind"] == "group" and child["id"] in tasks


def test_restoring_a_group_from_a_snapshot_keeps_the_tasks_of_a_child_that_became_a_group(
    admin_client: TestClient,
):
    board = _new_board(admin_client)
    group = _create(admin_client, board, "Group", "2027-03-01", 10, kind="group")
    child = _create(admin_client, board, "Child", "2027-03-01", 5, parent_id=group["id"])
    snap_id = admin_client.post(f"/api/snapshots?board={board}", json={"memo": "before"}).json()["snapshot"][
        "id"
    ]

    # the child leaves, becomes a group and gets a task of its own
    assert _move(admin_client, board, child["id"], "group", None).status_code == 200
    grandchild = _create(admin_client, board, "Grandchild", "2027-03-01", 2, parent_id=child["id"])

    # restoring the old group would replace the child's row and take its task along
    resp = admin_client.post(f"/api/snapshots/{snap_id}/restore-task/{group['id']}?board={board}")
    assert_error_code(resp, "GROUP_NOT_EMPTY", 409)
    tasks = _by_id(_board(admin_client, board)["tasks"])
    assert tasks[child["id"]]["kind"] == "group" and grandchild["id"] in tasks


def test_a_task_that_becomes_a_group_starts_its_progress_over(admin_client: TestClient):
    board = _new_board(admin_client)
    task = _create(admin_client, board, "Task", "2027-03-01", 5, progress=60)
    body = _move(admin_client, board, task["id"], "group", None).json()
    assert body["task"]["progress"] == 0
    done = _create(admin_client, board, "Done", "2027-03-01", 5, status="done")
    body = _move(admin_client, board, done["id"], "group", None).json()
    assert body["task"]["progress"] == 100


def test_undo_does_not_put_a_task_back_into_a_group_it_now_depends_on(admin_client: TestClient):
    board = _new_board(admin_client)
    group = _create(admin_client, board, "Group", "2027-03-01", 5, kind="group")
    child = _create(admin_client, board, "Child", "2027-03-01", 2, parent_id=group["id"])
    before = _board(admin_client, board)
    assert _move(admin_client, board, child["id"], "task", None).status_code == 200
    dep = admin_client.post(
        f"/api/dependencies?board={board}",
        json={"predecessor_id": group["id"], "successor_id": child["id"]},
    )
    assert dep.status_code == 201, dep.text

    resp = admin_client.put(
        f"/api/board/state?board={board}",
        json={"tasks": before["tasks"], "expected_rev": dep.json()["board_rev"], "direction": "undo"},
    )
    assert_error_code(resp, "UNDO_UNAVAILABLE", 409)
    assert _by_id(_board(admin_client, board)["tasks"])[child["id"]]["parent_id"] is None


def test_deleting_a_recurring_rule_leaves_an_occurrence_that_became_a_group(admin_client: TestClient):
    board = _new_board(admin_client)
    data = _board(admin_client, board)
    rule = admin_client.post(
        f"/api/recurring?board={board}",
        json={
            "name": "Weekly",
            "owner_id": data["users"][0]["id"],
            "type_id": data["task_types"][0]["id"],
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 21,
        },
    )
    assert rule.status_code == 200, rule.text
    occurrences = [t for t in _board(admin_client, board)["tasks"] if t["recurring_rule_id"]]
    assert len(occurrences) >= 2
    kept, other = occurrences[0], occurrences[1]

    assert _move(admin_client, board, kept["id"], "group", None).status_code == 200
    child = _create(
        admin_client, board, "Child", kept["start_date"], 1, parent_id=kept["id"], status="in_progress"
    )

    rule_id = rule.json()["rule"]["id"]
    gone = admin_client.delete(f"/api/recurring/{rule_id}?board={board}&archive_future=true")
    assert gone.status_code == 200, gone.text
    tasks = _by_id(_board(admin_client, board)["tasks"])
    # the group and its task stay together; the plain occurrence is archived as before
    assert kept["id"] in tasks and child["id"] in tasks
    assert other["id"] not in tasks
