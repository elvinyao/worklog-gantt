"""Members may update the value fields of tasks they own, and nothing else (BACKLOG M-01 / M-04)."""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def _user_ids(client: TestClient) -> dict[str, int]:
    return {u["username"]: u["id"] for u in client.get("/api/board").json()["users"]}


def _create_task(admin_client: TestClient, owner_id: int, **extra: Any) -> dict[str, Any]:
    board = admin_client.get("/api/board").json()
    payload = {
        "kind": "task",
        "name": "Member task",
        "type_id": board["task_types"][0]["id"],
        "owner_id": owner_id,
        "status": "todo",
        "start_date": "2029-03-05",
        "duration_days": 2,
        **extra,
    }
    resp = admin_client.post("/api/tasks", json=payload)
    assert resp.status_code in (200, 201), resp.text
    return resp.json()["task"]


def test_member_updates_status_progress_note_of_own_task(admin_client: TestClient, user_client: TestClient):
    users = _user_ids(admin_client)
    task = _create_task(admin_client, users["member_a"])

    resp = user_client.patch(
        f"/api/tasks/{task['id']}",
        json={"status": "in_progress", "progress": 40, "note": "half way"},
    )
    assert resp.status_code == 200, resp.text
    updated = resp.json()["task"]
    assert (updated["status"], updated["progress"], updated["note"]) == ("in_progress", 40, "half way")
    # Everything outside the allowed fields is untouched.
    for key in ("name", "owner_id", "type_id", "start_date", "duration_days", "row_index", "is_milestone"):
        assert updated[key] == task[key], key


def test_member_cannot_update_task_owned_by_someone_else(admin_client: TestClient, user_client: TestClient):
    users = _user_ids(admin_client)
    task = _create_task(admin_client, users["member_b"])

    resp = user_client.patch(f"/api/tasks/{task['id']}", json={"status": "done"})
    assert_error_code(resp, "FORBIDDEN", 403)

    after = next(t for t in admin_client.get("/api/board").json()["tasks"] if t["id"] == task["id"])
    assert after["status"] == "todo"
    assert after["progress"] == task["progress"]


def test_member_cannot_change_restricted_fields_even_on_own_task(
    admin_client: TestClient, user_client: TestClient
):
    users = _user_ids(admin_client)
    task = _create_task(admin_client, users["member_a"])
    rev_before = admin_client.get("/api/board").json()["board_rev"]

    restricted: list[dict[str, Any]] = [
        {"name": "Renamed"},
        {"owner_id": users["member_b"]},
        {"type_id": None},
        {"start_date": "2029-04-02"},
        {"duration_days": 9},
        {"is_milestone": True},
        {"reminder_enabled": False},
        {"reminder_note": "x"},
        {"shift_children": True},
        {"kind": "task"},
        {"parent_id": None},
        # A permitted field does not smuggle a restricted one through.
        {"status": "done", "start_date": "2029-04-02"},
    ]
    for payload in restricted:
        resp = user_client.patch(f"/api/tasks/{task['id']}", json=payload)
        assert_error_code(resp, "FORBIDDEN", 403)

    board = admin_client.get("/api/board").json()
    after = next(t for t in board["tasks"] if t["id"] == task["id"])
    assert after == task
    assert board["board_rev"] == rev_before


def test_member_changes_custom_field_values_but_not_definitions(
    admin_client: TestClient, user_client: TestClient
):
    users = _user_ids(admin_client)
    fields = [
        {"id": "cf_ticket", "label": "Ticket", "type": "text", "value": "AUTH-1"},
        {
            "id": "cf_risk",
            "label": "Risk",
            "type": "select",
            "value": "Low",
            "options": [
                {"id": "o1", "label": "Low", "color": "#dbeafe"},
                {"id": "o2", "label": "High", "color": "#fee2e2"},
            ],
        },
    ]
    task = _create_task(admin_client, users["member_a"], custom_fields=fields)
    stored = task["custom_fields"]

    def with_changes(**changes: Any) -> list[dict[str, Any]]:
        out = [dict(f) for f in stored]
        for idx, change in changes.items():
            out[int(idx.removeprefix("f"))].update(change)
        return out

    ok = user_client.patch(
        f"/api/tasks/{task['id']}",
        json={"custom_fields": with_changes(f0={"value": "AUTH-2"}, f1={"value": "High"})},
    )
    assert ok.status_code == 200, ok.text
    assert [f["value"] for f in ok.json()["task"]["custom_fields"]] == ["AUTH-2", "High"]

    redefinitions: list[list[dict[str, Any]]] = [
        with_changes(f0={"label": "Renamed"}),
        with_changes(f0={"type": "url", "value": "https://example.com"}),
        with_changes(f0={"id": "cf_other"}),
        with_changes(f1={"options": [{"id": "o1", "label": "Low", "color": "#dbeafe"}], "value": "Low"}),
        with_changes(
            f1={
                "options": [
                    {"id": "o1", "label": "Low", "color": "#dbeafe"},
                    {"id": "o2", "label": "Critical", "color": "#fee2e2"},
                ],
                "value": "Critical",
            }
        ),
        stored[:1],
        [*stored, {"id": "cf_new", "label": "New", "type": "text", "value": "x"}],
        list(reversed(stored)),
        [],
    ]
    for payload in redefinitions:
        resp = user_client.patch(f"/api/tasks/{task['id']}", json={"custom_fields": payload})
        assert_error_code(resp, "FORBIDDEN", 403)

    after = next(t for t in admin_client.get("/api/board").json()["tasks"] if t["id"] == task["id"])
    assert [(f["label"], f["type"], f["value"]) for f in after["custom_fields"]] == [
        ("Ticket", "text", "AUTH-2"),
        ("Risk", "select", "High"),
    ]


def test_member_adds_fields_the_board_already_has_and_nothing_else(
    admin_client: TestClient, user_client: TestClient
):
    users = _user_ids(admin_client)
    # The board gets its fields from another task; the member's task starts with one of them.
    _create_task(
        admin_client,
        users["admin"],
        name="Source of fields",
        start_date="2029-03-12",
        custom_fields=[
            {"label": "Ticket", "type": "text", "value": "AUTH-1"},
            {"label": "Link", "type": "url", "value": ""},
            {
                "label": "Risk",
                "type": "select",
                "value": "Low",
                "options": [{"label": "Low", "color": "#dbeafe"}, {"label": "High", "color": "#fee2e2"}],
            },
        ],
    )
    board = admin_client.get("/api/board").json()
    ticket, link, risk = board["board_fields"]
    task = _create_task(admin_client, users["member_a"], custom_fields=[{**ticket, "value": "AUTH-2"}])
    own = task["custom_fields"]
    other = _create_task(admin_client, users["member_b"], start_date="2029-03-19")

    refused: list[list[dict[str, Any]]] = [
        # a field the board does not have, under a new or a known name
        [*own, {"id": "cf_new", "label": "New", "type": "text", "value": "x"}],
        [*own, {"label": "Link", "type": "text", "value": "x"}],
        # a board field, redefined on the way in
        [*own, {**link, "label": "Renamed", "value": ""}],
        [*own, {**risk, "options": [*risk["options"], {"label": "Extreme", "color": "#fee2e2"}]}],
        [*own, {**risk, "options": risk["options"][:1], "value": "Low"}],
        # the same field twice, or in front of the task's own fields
        [*own, {**link, "value": ""}, {**link, "value": ""}],
        [*own, {**ticket, "value": "again"}],
        [{**link, "value": ""}, *own],
        # adding does not allow removing
        [{**link, "value": ""}],
    ]
    for payload in refused:
        resp = user_client.patch(f"/api/tasks/{task['id']}", json={"custom_fields": payload})
        assert_error_code(resp, "FORBIDDEN", 403)
    # A value that is not one of the field's options is refused before anything is stored.
    resp = user_client.patch(
        f"/api/tasks/{task['id']}", json={"custom_fields": [*own, {**risk, "value": "Extreme"}]}
    )
    assert_error_code(resp, "INVALID_CUSTOM_FIELD", 400)
    # Still only on tasks the member owns.
    resp = user_client.patch(f"/api/tasks/{other['id']}", json={"custom_fields": [{**link, "value": ""}]})
    assert_error_code(resp, "FORBIDDEN", 403)
    assert admin_client.get("/api/board").json()["board_fields"] == [ticket, link, risk]

    wanted = [{**own[0], "value": "AUTH-3"}, {**risk, "value": "High"}, {**link, "value": ""}]
    ok = user_client.patch(f"/api/tasks/{task['id']}", json={"custom_fields": wanted})
    assert ok.status_code == 200, ok.text
    added = ok.json()["task"]["custom_fields"]
    assert [(f["id"], f["value"]) for f in added] == [
        (ticket["id"], "AUTH-3"),
        (risk["id"], "High"),
        (link["id"], ""),
    ]
    # The board's fields are what they were: nothing renamed, no option added, none created.
    after = admin_client.get("/api/board").json()
    assert after["board_fields"] == [ticket, link, risk]
    assert next(t for t in after["tasks"] if t["id"] == task["id"])["custom_fields"] == added

    # Once added, a field is the task's: its value changes, it cannot be taken off again.
    again = user_client.patch(
        f"/api/tasks/{task['id']}",
        json={"custom_fields": [added[0], added[1], {**added[2], "value": "https://example.com/a"}]},
    )
    assert again.status_code == 200, again.text
    assert again.json()["task"]["custom_fields"][2]["value"] == "https://example.com/a"
    resp = user_client.patch(f"/api/tasks/{task['id']}", json={"custom_fields": added[:2]})
    assert_error_code(resp, "FORBIDDEN", 403)


def test_member_update_respects_board_rev_and_syncs_parent_progress(
    admin_client: TestClient, user_client: TestClient
):
    users = _user_ids(admin_client)
    group = _create_task(admin_client, users["admin"], kind="group", name="Group", type_id=None)
    child = _create_task(
        admin_client, users["member_a"], parent_id=group["id"], start_date=group["start_date"]
    )

    stale = user_client.patch(f"/api/tasks/{child['id']}", json={"progress": 80, "expected_rev": 0})
    assert_error_code(stale, "BOARD_CONFLICT", 409)

    rev = user_client.get("/api/board").json()["board_rev"]
    resp = user_client.patch(f"/api/tasks/{child['id']}", json={"status": "done", "expected_rev": rev})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["task"]["progress"] == 100
    assert body["board_rev"] == rev + 1
    parent = next(t for t in body["tasks"] if t["id"] == group["id"])
    assert parent["progress"] == 100


def test_member_edit_is_recorded_in_audit_log_under_their_name(
    admin_client: TestClient, user_client: TestClient
):
    users = _user_ids(admin_client)
    task = _create_task(admin_client, users["member_a"])
    assert user_client.patch(f"/api/tasks/{task['id']}", json={"note": "logged"}).status_code == 200

    logs = admin_client.get("/api/admin/audit-logs").json()
    entries = logs["logs"] if isinstance(logs, dict) else logs
    entry = next(e for e in entries if e["action"] == "update_task" and e["target_id"] == task["id"])
    assert entry["user_id"] == users["member_a"]
    assert "member_a" in entry["username"]
    assert entry["detail"]["fields"] == ["note"]


def test_other_write_endpoints_stay_admin_only_for_task_owner(
    admin_client: TestClient, user_client: TestClient
):
    users = _user_ids(admin_client)
    task = _create_task(admin_client, users["member_a"])

    attempts = [
        user_client.put(
            "/api/board/tasks/move",
            json={
                "task_id": task["id"],
                "mode": "move",
                "start_date": "2029-03-12",
                "duration_days": task["duration_days"],
                "row_index": task["row_index"],
            },
        ),
        user_client.delete(f"/api/tasks/{task['id']}"),
        user_client.post(f"/api/tasks/{task['id']}/archive", json={}),
        user_client.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Nope",
                "owner_id": users["member_a"],
                "start_date": "2029-03-05",
                "duration_days": 1,
            },
        ),
    ]
    for resp in attempts:
        assert_error_code(resp, "FORBIDDEN", 403)
