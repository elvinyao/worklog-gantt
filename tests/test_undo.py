"""Session undo / redo endpoint (PUT /api/board/state)."""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def _board(client: TestClient) -> dict[str, Any]:
    resp = client.get("/api/board")
    assert resp.status_code == 200
    return resp.json()


def _layout(tasks: list[dict[str, Any]]) -> dict[str, tuple[Any, ...]]:
    return {
        t["id"]: (
            t["name"],
            t["parent_id"],
            t["status"],
            t["progress"],
            t["start_date"],
            t["duration_days"],
            t["row_index"],
            t["lane_index"],
            t["note"],
        )
        for t in tasks
    }


def _put_state(client: TestClient, tasks: list[Any], rev: int | None, direction: str = "undo"):
    return client.put("/api/board/state", json={"tasks": tasks, "expected_rev": rev, "direction": direction})


def test_undo_and_redo_of_an_edit(admin_client: TestClient):
    before = _board(admin_client)
    leaf = next(t for t in before["tasks"] if t["kind"] != "group")
    created_at = _created_at(admin_client, leaf["id"])

    patched = admin_client.patch(
        f"/api/tasks/{leaf['id']}",
        json={"name": "Renamed", "note": "changed", "status": "done"},
        headers={"X-Board-Rev": str(before["board_rev"])},
    )
    assert patched.status_code == 200, patched.text
    after = patched.json()

    undone = _put_state(admin_client, before["tasks"], after["board_rev"])
    assert undone.status_code == 200, undone.text
    body = undone.json()
    assert body["board_rev"] == after["board_rev"] + 1
    assert body["changed_count"] >= 1
    assert _layout(body["tasks"]) == _layout(before["tasks"])
    assert _created_at(admin_client, leaf["id"]) == created_at, "undo must not re-create the task"

    redone = _put_state(admin_client, after["tasks"], body["board_rev"], "redo")
    assert redone.status_code == 200, redone.text
    assert _layout(redone.json()["tasks"]) == _layout(after["tasks"])

    actions = [e["action"] for e in admin_client.get("/api/admin/audit-logs?limit=5").json()["logs"]]
    assert actions[:2] == ["redo", "undo"]


def _created_at(client: TestClient, task_id: str) -> str:
    exported = client.get("/api/backup/json").json()
    return next(t["created_at"] for t in exported["tasks"] if t["id"] == task_id)


def test_undo_restores_a_deleted_group_with_children_and_removes_a_created_task(admin_client: TestClient):
    before = _board(admin_client)
    group = next(t for t in before["tasks"] if t["kind"] == "group")
    child_ids = {t["id"] for t in before["tasks"] if t["parent_id"] == group["id"]}
    assert child_ids

    rev_header = {"X-Board-Rev": str(before["board_rev"])}
    deleted = admin_client.delete(f"/api/tasks/{group['id']}", headers=rev_header)
    assert deleted.status_code == 200
    after_delete = deleted.json()
    assert group["id"] not in {t["id"] for t in after_delete["tasks"]}

    undone = _put_state(admin_client, before["tasks"], after_delete["board_rev"]).json()
    assert _layout(undone["tasks"]) == _layout(before["tasks"])
    assert child_ids <= {t["id"] for t in undone["tasks"]}

    # Undo of a creation removes the new task again.
    owner_id = before["users"][0]["id"]
    created = admin_client.post(
        "/api/tasks",
        json={"kind": "task", "name": "Scratch", "owner_id": owner_id, "duration_days": 2},
        headers={"X-Board-Rev": str(undone["board_rev"])},
    )
    assert created.status_code in (200, 201), created.text
    after_create = created.json()
    removed = _put_state(admin_client, undone["tasks"], after_create["board_rev"]).json()
    assert after_create["task"]["id"] not in {t["id"] for t in removed["tasks"]}
    assert _layout(removed["tasks"]) == _layout(before["tasks"])


def test_undo_is_refused_when_someone_else_changed_the_board(admin_client: TestClient):
    before = _board(admin_client)
    leaf = next(t for t in before["tasks"] if t["kind"] != "group")
    mine = admin_client.patch(
        f"/api/tasks/{leaf['id']}", json={"note": "mine"}, headers={"X-Board-Rev": str(before["board_rev"])}
    ).json()
    # another session edits afterwards
    other = admin_client.patch(f"/api/tasks/{leaf['id']}", json={"note": "theirs"}).json()

    resp = _put_state(admin_client, before["tasks"], mine["board_rev"])
    assert_error_code(resp, "BOARD_CONFLICT", 409)
    now = _board(admin_client)
    assert now["board_rev"] == other["board_rev"]
    assert next(t for t in now["tasks"] if t["id"] == leaf["id"])["note"] == "theirs"


def test_state_requires_revision_admin_and_a_legal_board(admin_client: TestClient, user_client: TestClient):
    board = _board(admin_client)
    rev = board["board_rev"]
    tasks = board["tasks"]

    assert_error_code(_put_state(admin_client, tasks, None), "INVALID_INPUT", 400)
    assert_error_code(_put_state(user_client, tasks, rev), "FORBIDDEN", 403)

    def variant(**changes: Any) -> list[dict[str, Any]]:
        leaf_id = next(t["id"] for t in tasks if t["kind"] != "group")
        return [{**t, **changes} if t["id"] == leaf_id else t for t in tasks]

    for bad in (
        variant(row_index=-1),
        variant(lane_index=True),
        variant(duration_days=0),
        variant(status="bogus"),
        variant(progress=150),
        variant(name="   "),
        variant(start_date="2026-13-40"),
        variant(kind="epic"),
        variant(owner_id="1"),
        [*tasks, tasks[0]],  # duplicate id
        ["not a task"],
    ):
        resp = _put_state(admin_client, bad, rev)
        assert resp.status_code == 400, resp.text
        assert resp.json()["error_code"].startswith("INVALID_")

    assert_error_code(_put_state(admin_client, variant(owner_id=987654), rev), "UNDO_UNAVAILABLE", 409)

    # two top-level tasks forced onto the same row and dates
    tops = [t for t in tasks if t["parent_id"] is None]
    same_slot = {"row_index": tops[0]["row_index"], "start_date": tops[0]["start_date"]}
    clash = [{**t, **same_slot} if t["id"] == tops[1]["id"] else t for t in tasks]
    assert _put_state(admin_client, clash, rev).status_code == 409

    # a child whose parent is not part of the state
    group = next(t for t in tasks if t["kind"] == "group")
    orphaned = [t for t in tasks if t["id"] != group["id"]]
    assert _put_state(admin_client, orphaned, rev).status_code in (400, 404, 409)

    # nothing above was applied
    untouched = _board(admin_client)
    assert untouched["board_rev"] == rev
    assert _layout(untouched["tasks"]) == _layout(tasks)


def test_undo_never_touches_archived_tasks(admin_client: TestClient):
    before = _board(admin_client)
    leaf = next(t for t in before["tasks"] if t["kind"] != "group" and t["parent_id"] is None)
    archived = admin_client.post(f"/api/tasks/{leaf['id']}/archive").json()
    assert archived["archived_count"] == before["archived_count"] + 1

    # putting the pre-archive list back would resurrect an archived task: refused
    resp = _put_state(admin_client, before["tasks"], archived["board_rev"])
    assert_error_code(resp, "UNDO_UNAVAILABLE", 409)

    # a state without it leaves the archived copy alone
    ok = _put_state(admin_client, archived["tasks"], archived["board_rev"])
    assert ok.status_code == 200
    assert ok.json()["archived_count"] == before["archived_count"] + 1


def test_undo_refuses_to_remove_a_group_that_has_archived_children(admin_client: TestClient):
    board = _board(admin_client)
    child = next(t for t in board["tasks"] if t["parent_id"] is not None)
    archived = admin_client.post(f"/api/tasks/{child['id']}/archive").json()

    # dropping the parent would cascade to the archived child: refused, nothing deleted
    without_group = [
        t for t in archived["tasks"] if t["id"] != child["parent_id"] and t["parent_id"] != child["parent_id"]
    ]
    resp = _put_state(admin_client, without_group, archived["board_rev"])
    assert_error_code(resp, "UNDO_UNAVAILABLE", 409)
    after = _board(admin_client)
    assert after["archived_count"] == archived["archived_count"]
    assert any(t["id"] == child["parent_id"] for t in after["tasks"])


def test_undo_of_a_deleted_recurring_occurrence_keeps_its_series_link(admin_client: TestClient):
    board = _board(admin_client)
    admin_id = next(u["id"] for u in board["users"] if u["username"] == "admin")
    created = admin_client.post(
        "/api/recurring",
        json={
            "name": "Weekly prep",
            "owner_id": admin_id,
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 21,
            "enabled": True,
        },
    )
    assert created.status_code == 200, created.text
    rule_id = created.json()["rule"]["id"]
    victim = created.json()["created_tasks"][0]

    before = _board(admin_client)
    deleted = admin_client.delete(f"/api/tasks/{victim['id']}", params={"expected_rev": before["board_rev"]})
    assert deleted.status_code == 200, deleted.text
    rev = _board(admin_client)["board_rev"]

    undone = _put_state(admin_client, before["tasks"], rev)
    assert undone.status_code == 200, undone.text
    restored = next(t for t in undone.json()["tasks"] if t["id"] == victim["id"])
    assert restored["recurring_rule_id"] == rule_id
    assert restored["occurrence_date"] == victim["occurrence_date"]

    # the series recognises its occurrence again: materializing adds no second copy
    assert admin_client.post("/api/recurring/materialize").status_code == 200
    same_day = [
        t
        for t in _board(admin_client)["tasks"]
        if t.get("recurring_rule_id") == rule_id and t.get("occurrence_date") == victim["occurrence_date"]
    ]
    assert [t["id"] for t in same_day] == [victim["id"]]


def test_json_restore_never_reuses_a_board_revision(admin_client: TestClient):
    backup = admin_client.get("/api/backup/json").json()
    leaf = next(t for t in _board(admin_client)["tasks"] if t["kind"] != "group")
    patched = admin_client.patch(f"/api/tasks/{leaf['id']}", json={"note": "after the backup"})
    assert patched.status_code == 200, patched.text
    stale_rev = patched.json()["board_rev"]
    stale_tasks = patched.json()["tasks"]

    assert admin_client.post("/api/backup/restore/json", json=backup).status_code == 200
    assert _board(admin_client)["board_rev"] > stale_rev

    # a browser that still holds the pre-restore board cannot push it back with undo
    assert_error_code(_put_state(admin_client, stale_tasks, stale_rev), "BOARD_CONFLICT", 409)
