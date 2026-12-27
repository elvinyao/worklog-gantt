"""Finish-to-Start dependencies (G-01) and the one-click shift of late successors (G-02)."""

from __future__ import annotations

import json

import pytest
from backend.core.errors import AppError
from backend.domain.dependencies import (
    detect_dependency_conflicts,
    required_start,
    shift_successors,
    validate_new_dependency,
)
from backend.domain.scheduler import WorkingCalendar, detect_board_conflicts
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

CAL = WorkingCalendar(holidays=frozenset({"2026-12-09"}), workdays=frozenset(), work_week=frozenset(range(5)))


def _task(
    tid: str, start: str, days: int, *, row: int = 0, parent: str | None = None, lane: int = 0, kind="task"
):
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


def _dep(pred: str, succ: str, lag: int = 0, dep_id: int = 1):
    return {"id": dep_id, "predecessor_id": pred, "successor_id": succ, "lag_days": lag}


def test_required_start_skips_weekends_holidays_and_lag():
    # Mon 7 .. Tue 8, then Wed 9 is a holiday: the successor may start Thu 10.
    pred = _task("a", "2026-12-07", 2)
    assert required_start(pred, 0, CAL).isoformat() == "2026-12-10"
    # One working day of lag moves it to Fri 11; two go over the weekend to Mon 14.
    assert required_start(pred, 1, CAL).isoformat() == "2026-12-11"
    assert required_start(pred, 2, CAL).isoformat() == "2026-12-14"


def test_conflicts_list_only_successors_that_start_too_early():
    tasks = [
        _task("a", "2026-12-07", 2),
        _task("b", "2026-12-08", 1, row=1),
        _task("c", "2026-12-10", 1, row=2),
    ]
    deps = [_dep("a", "b", dep_id=1), _dep("a", "c", dep_id=2), _dep("a", "gone", dep_id=3)]
    late = detect_dependency_conflicts(tasks, deps, CAL)
    assert late == [{"id": 1, "predecessor_id": "a", "successor_id": "b", "required_start": "2026-12-10"}]


def test_new_dependency_rules():
    tasks = [
        _task("g", "2026-12-07", 5, kind="group"),
        _task("c1", "2026-12-07", 1, parent="g"),
        _task("a", "2026-12-07", 1, row=1),
        _task("b", "2026-12-08", 1, row=2),
    ]
    validate_new_dependency(tasks, [], "a", "b")
    cases = [
        ([], "a", "a", "DEPENDENCY_INVALID"),
        ([], "g", "c1", "DEPENDENCY_INVALID"),
        ([], "c1", "g", "DEPENDENCY_INVALID"),
        ([], "a", "missing", "NOT_FOUND"),
        ([_dep("a", "b")], "a", "b", "DEPENDENCY_EXISTS"),
        ([_dep("a", "b")], "b", "a", "DEPENDENCY_CYCLE"),
        # g -> a and a -> c1: c1 would have to start after a, which starts after g (and so c1) ends.
        ([_dep("g", "a")], "a", "c1", "DEPENDENCY_CYCLE"),
    ]
    for deps, pred, succ, code in cases:
        with pytest.raises(AppError) as err:
            validate_new_dependency(tasks, deps, pred, succ)
        assert err.value.error_code == code, (pred, succ)


def test_shift_follows_chains_keeps_durations_and_separates_rows():
    tasks = [
        _task("a", "2026-12-07", 3, row=0),  # Mon..Thu (Wed is a holiday)
        _task("b", "2026-12-08", 2, row=1),
        _task("c", "2026-12-09", 1, row=2),
        _task("x", "2026-12-14", 2, row=1),  # shares b's row; b lands on it after the shift
    ]
    deps = [_dep("a", "b", dep_id=1), _dep("b", "c", lag=1, dep_id=2)]
    updated, moved = shift_successors(tasks, deps, CAL)
    by_id = {t["id"]: t for t in updated}
    assert sorted(moved) == ["b", "c"]
    assert by_id["b"]["start_date"] == "2026-12-11" and by_id["b"]["duration_days"] == 2  # Fri, Mon
    assert by_id["c"]["start_date"] == "2026-12-16"  # after Mon 14, plus one day of lag
    assert by_id["a"]["start_date"] == "2026-12-07" and by_id["x"]["start_date"] == "2026-12-14"
    assert detect_dependency_conflicts(updated, deps, CAL) == []
    assert detect_board_conflicts(updated, CAL) == {
        "out_of_bounds": [],
        "overflowing_groups": [],
        "overlaps": [],
    }
    assert by_id["b"]["row_index"] != by_id["x"]["row_index"]

    # Nothing late: nothing changes.
    again, moved_again = shift_successors(updated, deps, CAL)
    assert moved_again == [] and again == updated


def test_shift_moves_a_group_with_its_tasks_and_stretches_a_group_for_a_late_child():
    tasks = [
        _task("a", "2026-12-07", 2, row=0),
        _task("g", "2026-12-07", 3, row=1, kind="group"),
        _task("c1", "2026-12-08", 2, parent="g"),
        _task("h", "2026-12-14", 2, row=2, kind="group"),
        _task("c2", "2026-12-14", 1, parent="h"),
        _task("z", "2026-12-14", 3, row=3),
    ]
    deps = [_dep("a", "g", dep_id=1), _dep("z", "c2", dep_id=2)]
    updated, moved = shift_successors(tasks, deps, CAL)
    by_id = {t["id"]: t for t in updated}
    # g starts Thu 10 (after a ends Tue 8 and the holiday); its child keeps its offset of one day.
    assert by_id["g"]["start_date"] == "2026-12-10" and by_id["c1"]["start_date"] == "2026-12-11"
    # c2 waits for z (ends Wed 16) and its group h grows to hold it.
    assert by_id["c2"]["start_date"] == "2026-12-17" and by_id["h"]["duration_days"] == 4
    assert {"g", "c1", "c2", "h"} <= set(moved)
    assert detect_board_conflicts(updated, CAL)["out_of_bounds"] == []


def _ids(client: TestClient, board: int) -> dict[str, str]:
    return {t["name"]: t["id"] for t in client.get(f"/api/board?board={board}").json()["tasks"]}


def _new_board(client: TestClient) -> int:
    board = client.post("/api/boards", json={"name": "Deps"}).json()["board"]["id"]
    owner = client.get("/api/auth/me").json()["user"]["id"]
    for name, start, days in (("A", "2026-12-07", 3), ("B", "2026-12-08", 2), ("C", "2026-12-21", 1)):
        made = client.post(
            f"/api/tasks?board={board}",
            json={
                "kind": "task",
                "name": name,
                "owner_id": owner,
                "start_date": start,
                "duration_days": days,
            },
        )
        assert made.status_code in (200, 201), made.text
    return board


def test_dependency_api_round_trip(admin_client: TestClient, user_client: TestClient):
    board = _new_board(admin_client)
    ids = _ids(admin_client, board)
    url = f"/api/dependencies?board={board}"

    assert (
        user_client.post(url, json={"predecessor_id": ids["A"], "successor_id": ids["B"]}).status_code == 403
    )
    for bad in ({"lag_days": -1}, {"lag_days": 366}, {"lag_days": True}, {"lag_days": "2"}):
        resp = admin_client.post(url, json={"predecessor_id": ids["A"], "successor_id": ids["B"], **bad})
        assert_error_code(resp, "INVALID_INPUT", 400)
    stale = admin_client.post(
        url, json={"predecessor_id": ids["A"], "successor_id": ids["B"], "expected_rev": 1}
    )
    assert_error_code(stale, "BOARD_CONFLICT", 409)

    rev = admin_client.get(f"/api/board?board={board}").json()["board_rev"]
    made = admin_client.post(
        url, json={"predecessor_id": ids["A"], "successor_id": ids["B"], "expected_rev": rev}
    )
    assert made.status_code == 201, made.text
    body = made.json()
    dep_id = body["dependency_id"]
    assert body["board_rev"] == rev + 1 and len(body["tasks"]) == 3
    assert body["dependencies"] == [
        {"id": dep_id, "predecessor_id": ids["A"], "successor_id": ids["B"], "lag_days": 0}
    ]
    assert_error_code(
        admin_client.post(url, json={"predecessor_id": ids["A"], "successor_id": ids["B"]}),
        "DEPENDENCY_EXISTS",
        409,
    )
    assert_error_code(
        admin_client.post(url, json={"predecessor_id": ids["B"], "successor_id": ids["A"]}),
        "DEPENDENCY_CYCLE",
        409,
    )
    # A task of another board is not a valid end.
    default_task = admin_client.get("/api/board").json()["tasks"][0]["id"]
    assert (
        admin_client.post(url, json={"predecessor_id": ids["A"], "successor_id": default_task}).status_code
        == 404
    )

    # Members see the links; the board answer carries them.
    assert user_client.get(f"/api/board?board={board}").json()["dependencies"][0]["id"] == dep_id
    assert admin_client.get("/api/board").json()["dependencies"] == []

    patched = admin_client.patch(f"/api/dependencies/{dep_id}?board={board}", json={"lag_days": 2})
    assert patched.status_code == 200 and patched.json()["dependencies"][0]["lag_days"] == 2
    assert admin_client.patch(f"/api/dependencies/{dep_id}", json={"lag_days": 2}).status_code == 404

    # Shift: B (Tue 8) must wait for A (Mon 7 .. Wed 9) plus two days: Mon 14.
    shifted = admin_client.post(f"/api/dependencies/shift?board={board}")
    assert shifted.status_code == 200, shifted.text
    out = shifted.json()
    assert out["moved_count"] == 1
    assert {t["name"]: t["start_date"] for t in out["tasks"]}["B"] == "2026-12-14"
    again = admin_client.post(f"/api/dependencies/shift?board={board}").json()
    assert again["moved_count"] == 0 and again["board_rev"] == out["board_rev"]
    assert user_client.post(f"/api/dependencies/shift?board={board}").status_code == 403

    # An archived board takes no new links.
    actions = [lg["action"] for lg in admin_client.get("/api/admin/audit-logs?limit=50").json()["logs"]]
    for action in ("create_dependency", "update_dependency", "shift_dependents"):
        assert action in actions

    deleted = admin_client.delete(f"/api/dependencies/{dep_id}?board={board}")
    assert deleted.status_code == 200 and deleted.json()["dependencies"] == []
    assert admin_client.delete(f"/api/dependencies/{dep_id}?board={board}").status_code == 404


def test_links_follow_archive_snapshot_and_backup(admin_client: TestClient):
    board = _new_board(admin_client)
    ids = _ids(admin_client, board)
    q = f"?board={board}"
    assert (
        admin_client.post(
            f"/api/dependencies{q}", json={"predecessor_id": ids["A"], "successor_id": ids["B"]}
        )
    ).status_code == 201
    snap = admin_client.post(f"/api/snapshots{q}", json={"memo": "with link"}).json()["snapshot"]["id"]
    assert (
        admin_client.post(
            f"/api/dependencies{q}", json={"predecessor_id": ids["B"], "successor_id": ids["C"]}
        )
    ).status_code == 201

    # Archiving an end hides its links; bringing the task back shows them again.
    assert admin_client.post(f"/api/tasks/{ids['B']}/archive{q}").status_code == 200
    assert admin_client.get(f"/api/board{q}").json()["dependencies"] == []
    assert admin_client.post(f"/api/tasks/{ids['B']}/unarchive{q}").status_code == 200
    assert len(admin_client.get(f"/api/board{q}").json()["dependencies"]) == 2

    # The JSON backup carries links and a restore brings them back.
    exported = admin_client.get("/api/backup/json")
    backup = json.loads(exported.content)
    assert len(backup["task_dependencies"]) == 2
    backup["task_dependencies"].append(
        {"board_id": board, "predecessor_id": ids["A"], "successor_id": "no-such-task", "lag_days": 0}
    )
    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(backup).encode(), "application/json")},
    )
    assert restored.status_code == 200, restored.text
    assert len(admin_client.get(f"/api/board{q}").json()["dependencies"]) == 2

    # Restoring the snapshot goes back to the single link it was taken with.
    back = admin_client.post(f"/api/snapshots/{snap}/restore{q}")
    assert back.status_code == 200, back.text
    deps = back.json()["dependencies"]
    assert [(d["predecessor_id"], d["successor_id"]) for d in deps] == [(ids["A"], ids["B"])]

    # A deleted task takes its links with it once links are next written.
    assert admin_client.post(f"/api/tasks/{ids['B']}/archive{q}").status_code == 200
    assert admin_client.delete(f"/api/tasks/{ids['B']}{q}").status_code == 200
    made = admin_client.post(
        f"/api/dependencies{q}", json={"predecessor_id": ids["A"], "successor_id": ids["C"]}
    )
    assert made.status_code == 201 and len(made.json()["dependencies"]) == 1


def test_archived_board_refuses_dependency_writes(admin_client: TestClient):
    board = _new_board(admin_client)
    ids = _ids(admin_client, board)
    assert admin_client.post(f"/api/boards/{board}/archive").status_code == 200
    resp = admin_client.post(
        f"/api/dependencies?board={board}", json={"predecessor_id": ids["A"], "successor_id": ids["B"]}
    )
    assert_error_code(resp, "BOARD_ARCHIVED", 409)
    assert_error_code(admin_client.post(f"/api/dependencies/shift?board={board}"), "BOARD_ARCHIVED", 409)


@pytest.mark.parametrize("child_link_first", [True, False])
def test_shift_result_does_not_depend_on_link_order_when_group_and_child_are_both_late(child_link_first):
    tasks = [
        _task("x", "2026-12-14", 5, row=0),  # ends Fri 18: the group may start Mon 21
        _task("y", "2026-12-07", 2, row=1),  # ends Tue 8: the child may start Thu 10
        _task("g", "2026-12-07", 3, row=2, kind="group"),
        _task("c", "2026-12-07", 2, parent="g"),
    ]
    child, group = _dep("y", "c", dep_id=1), _dep("x", "g", dep_id=2)
    deps = [child, group] if child_link_first else [group, child]
    updated, _ = shift_successors(tasks, deps, CAL)
    by_id = {t["id"]: t for t in updated}
    # The child rides along with its group and needs no further push of its own.
    assert by_id["g"]["start_date"] == "2026-12-21"
    assert by_id["c"]["start_date"] == "2026-12-21"
    assert by_id["g"]["duration_days"] == 3


def test_hidden_links_of_archived_tasks_count_for_loops_and_deleted_tasks_lose_theirs(
    admin_client: TestClient,
):
    board = _new_board(admin_client)
    ids = _ids(admin_client, board)
    q = f"?board={board}"

    def link(pred: str, succ: str):
        return admin_client.post(
            f"/api/dependencies{q}", json={"predecessor_id": ids[pred], "successor_id": ids[succ]}
        )

    assert link("A", "B").status_code == 201 and link("B", "C").status_code == 201
    archived = admin_client.post(f"/api/tasks/{ids['B']}/archive{q}")
    assert archived.status_code == 200 and archived.json()["dependencies"] == []
    # C -> A would close A -> B -> C -> A as soon as B comes back.
    assert_error_code(link("C", "A"), "DEPENDENCY_CYCLE", 409)
    back = admin_client.post(f"/api/tasks/{ids['B']}/unarchive{q}")
    assert back.status_code == 200 and len(back.json()["dependencies"]) == 2

    # Deleting a task for good removes its links at once.
    assert admin_client.post(f"/api/tasks/{ids['B']}/archive{q}").status_code == 200
    assert admin_client.delete(f"/api/tasks/{ids['B']}{q}").status_code == 200
    from backend.core.db import get_connection

    with get_connection() as conn:
        assert (
            conn.execute("SELECT COUNT(*) FROM task_dependencies WHERE board_id = ?", (board,)).fetchone()[0]
            == 0
        )


def test_shift_is_refused_while_the_board_has_other_conflicts(admin_client: TestClient):
    from backend.core.db import get_connection

    board = _new_board(admin_client)
    ids = _ids(admin_client, board)
    q = f"?board={board}"
    made = admin_client.post(
        f"/api/dependencies{q}", json={"predecessor_id": ids["A"], "successor_id": ids["B"]}
    )
    assert made.status_code == 201
    # Put B on A's row by hand: the two now overlap, which is what board repair is for.
    with get_connection() as conn:
        row = conn.execute("SELECT row_index FROM tasks WHERE id = ?", (ids["A"],)).fetchone()[0]
        conn.execute("UPDATE tasks SET row_index = ? WHERE id = ?", (row, ids["B"]))
        conn.commit()
    before = admin_client.get(f"/api/board{q}").json()
    assert before["conflicts"]["overlaps"]
    assert_error_code(admin_client.post(f"/api/dependencies/shift{q}"), "DEPENDENCY_UNRESOLVED", 409)
    after = admin_client.get(f"/api/board{q}").json()
    assert after["board_rev"] == before["board_rev"] and after["tasks"] == before["tasks"]
