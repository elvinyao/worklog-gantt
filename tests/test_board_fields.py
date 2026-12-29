"""Custom fields belong to the board: defined once, used by any task, and kept through
restore, undo, backup and the upgrade from per-task fields."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from tests.conftest import _fresh_app, assert_error_code

HIGH = {"id": "o_high", "label": "High", "color": "#fee2e2"}
LOW = {"id": "o_low", "label": "Low", "color": "#dbeafe"}


def _new_board(client: TestClient, name: str = "Fields") -> int:
    resp = client.post("/api/boards", json={"name": name})
    assert resp.status_code == 201, resp.text
    return int(resp.json()["board"]["id"])


def _board(client: TestClient, board: int) -> dict[str, Any]:
    resp = client.get(f"/api/board?board={board}")
    assert resp.status_code == 200, resp.text
    return resp.json()


def _create(
    client: TestClient, board: int, name: str, start: str, fields: list[dict[str, Any]] | None = None
):
    data = _board(client, board)
    resp = client.post(
        f"/api/tasks?board={board}",
        json={
            "kind": "task",
            "name": name,
            "owner_id": data["users"][0]["id"],
            "type_id": data["task_types"][0]["id"],
            "start_date": start,
            "duration_days": 1,
            "custom_fields": fields or [],
        },
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["task"]


def _patch(client: TestClient, board: int, task_id: str, fields: list[dict[str, Any]]):
    return client.patch(f"/api/tasks/{task_id}?board={board}", json={"custom_fields": fields})


def _task(client: TestClient, board: int, task_id: str) -> dict[str, Any]:
    return next(t for t in _board(client, board)["tasks"] if t["id"] == task_id)


def _values(task: dict[str, Any]) -> dict[str, str]:
    return {f["label"]: f["value"] for f in task["custom_fields"]}


def _labels(client: TestClient, board: int) -> list[str]:
    return [f["label"] for f in _board(client, board)["board_fields"]]


def test_a_field_added_on_one_task_is_the_boards_and_another_task_reuses_it(admin_client: TestClient):
    board = _new_board(admin_client)
    a = _create(
        admin_client,
        board,
        "A",
        "2027-03-01",
        [
            {"label": "Jira", "type": "url", "value": "https://jira.example.com/browse/A-1"},
            {"label": "Risk", "type": "select", "value": "High", "options": [HIGH, LOW]},
        ],
    )
    fields = {f["label"]: f for f in _board(admin_client, board)["board_fields"]}
    assert list(fields) == ["Jira", "Risk"]
    assert [f["id"] for f in a["custom_fields"]] == [fields["Jira"]["id"], fields["Risk"]["id"]]
    assert [o["label"] for o in fields["Risk"]["options"]] == ["High", "Low"]

    # picked from the board's list (its id), and typed again by name: both are the same field
    b = _create(
        admin_client,
        board,
        "B",
        "2027-03-02",
        [
            {
                "id": fields["Jira"]["id"],
                "label": "Jira",
                "type": "url",
                "value": "https://jira.example.com/browse/B-1",
            }
        ],
    )
    c = _create(admin_client, board, "C", "2027-03-03", [{"label": "Jira", "type": "url", "value": ""}])
    assert b["custom_fields"][0]["id"] == c["custom_fields"][0]["id"] == fields["Jira"]["id"]
    assert _labels(admin_client, board) == ["Jira", "Risk"]

    # another board has its own fields
    other = _new_board(admin_client, "Other")
    assert _board(admin_client, other)["board_fields"] == []
    d = _create(admin_client, other, "D", "2027-03-01", [{"label": "Jira", "type": "url", "value": ""}])
    assert d["custom_fields"][0]["id"] != fields["Jira"]["id"]
    assert _board(admin_client, 1)["board_fields"] == []


def test_renaming_a_field_or_an_option_on_one_task_shows_on_every_task(admin_client: TestClient):
    board = _new_board(admin_client)
    risk = {"label": "Risk", "type": "select", "value": "High", "options": [HIGH, LOW]}
    a = _create(admin_client, board, "A", "2027-03-01", [risk])
    b = _create(admin_client, board, "B", "2027-03-02", [{**risk, "value": "Low"}])
    field_id = a["custom_fields"][0]["id"]

    renamed = _patch(
        admin_client,
        board,
        a["id"],
        [
            {
                "id": field_id,
                "label": "Severity",
                "type": "select",
                "value": "Critical",
                "options": [{**HIGH, "label": "Critical"}, {**LOW, "label": "Minor", "color": "#dcfce7"}],
            }
        ],
    )
    assert renamed.status_code == 200, renamed.text
    assert _labels(admin_client, board) == ["Severity"]
    assert _values(_task(admin_client, board, a["id"])) == {"Severity": "Critical"}
    other = _task(admin_client, board, b["id"])
    assert _values(other) == {"Severity": "Minor"}
    assert [o["color"] for o in other["custom_fields"][0]["options"]] == ["#fee2e2", "#dcfce7"]

    # an option taken away leaves the tasks that had it without a value
    dropped = _patch(
        admin_client,
        board,
        a["id"],
        [
            {
                "id": field_id,
                "label": "Severity",
                "type": "select",
                "value": "Critical",
                "options": [{**HIGH, "label": "Critical"}],
            }
        ],
    )
    assert dropped.status_code == 200, dropped.text
    assert _values(_task(admin_client, board, b["id"])) == {"Severity": ""}


def test_field_edits_that_would_break_other_tasks_are_refused(admin_client: TestClient):
    board = _new_board(admin_client)
    a = _create(
        admin_client,
        board,
        "A",
        "2027-03-01",
        [{"label": "Jira", "type": "url", "value": ""}, {"label": "Ticket", "type": "text", "value": "T-1"}],
    )
    jira, ticket = a["custom_fields"]

    retyped = _patch(admin_client, board, a["id"], [{**jira, "type": "text"}, ticket])
    assert_error_code(retyped, "INVALID_CUSTOM_FIELD", 400)
    taken = _patch(admin_client, board, a["id"], [{**jira, "label": "Ticket"}, ticket])
    assert_error_code(taken, "CUSTOM_FIELD_NAME_TAKEN", 409)
    same_name_other_type = _patch(
        admin_client, board, a["id"], [jira, ticket, {"label": "Jira", "type": "date", "value": ""}]
    )
    assert_error_code(same_name_other_type, "CUSTOM_FIELD_NAME_TAKEN", 409)
    twice = _patch(
        admin_client, board, a["id"], [jira, ticket, {"label": "Ticket", "type": "text", "value": "x"}]
    )
    assert_error_code(twice, "INVALID_CUSTOM_FIELD", 400)

    assert _labels(admin_client, board) == ["Jira", "Ticket"]
    assert _values(_task(admin_client, board, a["id"])) == {"Jira": "", "Ticket": "T-1"}


def test_taking_a_field_off_a_task_keeps_it_on_the_board_and_deleting_it_clears_every_task(
    admin_client: TestClient, user_client: TestClient
):
    board = _new_board(admin_client)
    a = _create(admin_client, board, "A", "2027-03-01", [{"label": "Ticket", "type": "text", "value": "T-1"}])
    b = _create(admin_client, board, "B", "2027-03-02", [{"label": "Ticket", "type": "text", "value": "T-2"}])
    field_id = a["custom_fields"][0]["id"]

    assert _patch(admin_client, board, a["id"], []).status_code == 200
    assert _labels(admin_client, board) == ["Ticket"]
    assert _values(_task(admin_client, board, b["id"])) == {"Ticket": "T-2"}

    assert admin_client.post(f"/api/tasks/{b['id']}/archive?board={board}").status_code == 200
    rev = _board(admin_client, board)["board_rev"]

    assert_error_code(user_client.delete(f"/api/fields/{field_id}?board={board}"), "FORBIDDEN", 403)
    assert_error_code(admin_client.delete(f"/api/fields/{field_id}"), "NOT_FOUND", 404)  # another board
    stale = admin_client.delete(
        f"/api/fields/{field_id}?board={board}", headers={"X-Board-Rev": str(rev - 1)}
    )
    assert_error_code(stale, "BOARD_CONFLICT", 409)

    gone = admin_client.delete(f"/api/fields/{field_id}?board={board}")
    assert gone.status_code == 200, gone.text
    assert gone.json()["board_fields"] == []
    assert gone.json()["board_rev"] == rev + 1
    archived = admin_client.get(f"/api/tasks/archived?board={board}").json()["tasks"]
    assert next(t for t in archived if t["id"] == b["id"])["custom_fields"] == []
    assert_error_code(admin_client.delete(f"/api/fields/{field_id}?board={board}"), "NOT_FOUND", 404)


def test_snapshot_restore_and_undo_bring_values_back_without_undoing_a_rename(admin_client: TestClient):
    board = _new_board(admin_client)
    a = _create(
        admin_client,
        board,
        "A",
        "2027-03-01",
        [
            {"label": "Ticket", "type": "text", "value": "T-1"},
            {"label": "Risk", "type": "select", "value": "High", "options": [HIGH, LOW]},
            {"label": "Spare", "type": "text", "value": ""},
        ],
    )
    ticket, risk, spare = a["custom_fields"]
    before = _board(admin_client, board)
    snap = admin_client.post(f"/api/snapshots?board={board}", json={"memo": "fields"}).json()["snapshot"]

    # rename the field and an option, change the values, then delete the two other fields
    changed = _patch(
        admin_client,
        board,
        a["id"],
        [
            {**ticket, "label": "Issue", "value": "T-9"},
            {**risk, "value": "Low", "options": [{**HIGH, "label": "Critical"}, LOW]},
            spare,
        ],
    )
    assert changed.status_code == 200, changed.text
    for field in (risk, spare):
        assert admin_client.delete(f"/api/fields/{field['id']}?board={board}").status_code == 200
    assert _values(_task(admin_client, board, a["id"])) == {"Issue": "T-9"}

    restored = admin_client.post(f"/api/snapshots/{snap['id']}/restore?board={board}")
    assert restored.status_code == 200, restored.text
    task = next(t for t in restored.json()["tasks"] if t["id"] == a["id"])
    # the renamed field keeps its new name; the deleted one with a value is back; the empty one is not
    assert _values(task) == {"Issue": "T-1", "Risk": "High"}
    assert [f["label"] for f in restored.json()["board_fields"]] == ["Issue", "Risk"]
    assert task["custom_fields"][0]["id"] == ticket["id"]

    assert (
        _patch(admin_client, board, a["id"], [{**task["custom_fields"][0], "value": "T-5"}]).status_code
        == 200
    )
    now = _board(admin_client, board)
    undone = admin_client.put(
        f"/api/board/state?board={board}",
        json={"tasks": before["tasks"], "expected_rev": now["board_rev"], "direction": "undo"},
    )
    assert undone.status_code == 200, undone.text
    task = next(t for t in undone.json()["tasks"] if t["id"] == a["id"])
    assert _values(task) == {"Issue": "T-1", "Risk": "High"}
    assert [f["label"] for f in undone.json()["board_fields"]] == ["Issue", "Risk"]

    one = admin_client.post(f"/api/snapshots/{snap['id']}/restore-task/{a['id']}?board={board}")
    assert one.status_code == 200, one.text
    assert _values(next(t for t in one.json()["tasks"] if t["id"] == a["id"])) == {
        "Issue": "T-1",
        "Risk": "High",
    }


def test_a_template_brings_its_fields_to_the_board_it_is_applied_on(admin_client: TestClient):
    board = _new_board(admin_client)
    data = _board(admin_client, board)
    group = admin_client.post(
        f"/api/tasks?board={board}",
        json={
            "kind": "group",
            "name": "Release",
            "owner_id": data["users"][0]["id"],
            "start_date": "2027-03-01",
            "duration_days": 3,
            "custom_fields": [{"label": "Wiki", "type": "url", "value": ""}],
        },
    ).json()["task"]
    tpl = admin_client.post(
        f"/api/templates/from-group/{group['id']}?board={board}", json={"name": "Release"}
    ).json()["template"]

    other = _new_board(admin_client, "Other")
    _create(admin_client, other, "X", "2027-03-01", [{"label": "Wiki", "type": "url", "value": ""}])
    existing = _board(admin_client, other)["board_fields"][0]["id"]
    for start in ("2027-04-05", "2027-05-03"):
        applied = admin_client.post(
            f"/api/templates/{tpl['id']}/apply?board={other}",
            json={"start_date": start},
        )
        assert applied.status_code == 200, applied.text
        assert applied.json()["group"]["custom_fields"][0]["id"] == existing
    assert _labels(admin_client, other) == ["Wiki"]


def test_json_backup_round_trip_keeps_fields_and_reads_a_backup_from_before(admin_client: TestClient):
    board = _new_board(admin_client)
    a = _create(
        admin_client,
        board,
        "A",
        "2027-03-01",
        [
            {"label": "Risk", "type": "select", "value": "Low", "options": [HIGH, LOW]},
            {"label": "Unused", "type": "date", "value": ""},
        ],
    )
    assert _patch(admin_client, board, a["id"], a["custom_fields"][:1]).status_code == 200
    fields_before = _board(admin_client, board)["board_fields"]

    backup = admin_client.get("/api/backup/json").json()
    exported = next(t for t in backup["tasks"] if t["id"] == a["id"])
    assert _values(exported) == {"Risk": "Low"} and exported["custom_fields"][0]["options"]
    assert [f["label"] for f in backup["board_fields"] if f["board_id"] == board] == ["Risk", "Unused"]

    assert admin_client.post("/api/backup/restore/json", json=backup).status_code == 200
    assert _board(admin_client, board)["board_fields"] == fields_before
    assert _values(_task(admin_client, board, a["id"])) == {"Risk": "Low"}

    # a backup written before fields were shared: every task carries its own definitions
    old = {k: v for k, v in backup.items() if k != "board_fields"}
    twin = {
        **exported,
        "id": "twin",
        "row_index": 9,
        "custom_fields": [{**exported["custom_fields"][0], "id": "cf_x"}],
    }
    old["tasks"] = [*old["tasks"], twin]
    assert admin_client.post("/api/backup/restore/json", json=old).status_code == 200
    assert _labels(admin_client, board) == ["Risk"]
    ids = {_task(admin_client, board, tid)["custom_fields"][0]["id"] for tid in (a["id"], "twin")}
    assert len(ids) == 1


def test_upgrade_turns_per_task_fields_into_board_fields(admin_client: TestClient, data_dir: Path):
    board = _new_board(admin_client)
    names = ("A", "B", "C")
    tasks = [_create(admin_client, board, n, f"2027-03-0{i + 1}") for i, n in enumerate(names)]
    select = {"type": "select", "label": "Risk"}
    per_task = [
        [
            {"id": "cf_1", "label": "Jira", "type": "url", "value": "https://jira.example.com/browse/A-1"},
            {"id": "cf_2", **select, "value": "High", "options": [HIGH]},
            {"id": "cf_3", "label": "Text", "type": "text", "value": "one"},
            {"id": "cf_4", "label": "Text", "type": "text", "value": "two"},
        ],
        [
            {"id": "cf_9", "label": "Jira", "type": "url", "value": "https://jira.example.com/browse/B-1"},
            {"id": "cf_8", **select, "value": "Low", "options": [{**LOW, "id": "o_other"}]},
            {"id": "cf_7", "label": "Text", "type": "text", "value": "b one"},
            {"id": "cf_6", "label": "Text", "type": "text", "value": "b two"},
        ],
        [
            {"id": "cf_5", "label": "Jira", "type": "text", "value": "same name, another type"},
            {"id": "cf_0", "label": "", "type": "date", "value": ""},
            "not a field",
        ],
    ]
    admin_client.__exit__(None, None, None)

    conn = sqlite3.connect(data_dir / "wbs.db")
    try:
        for task, fields in zip(tasks, per_task, strict=True):
            conn.execute(
                "UPDATE tasks SET custom_fields_json = ? WHERE id = ?",
                (json.dumps(fields, ensure_ascii=False), task["id"]),
            )
        conn.execute("DELETE FROM board_fields")
        conn.execute("UPDATE meta SET value = '6' WHERE key = 'schema_version'")
        conn.commit()
    finally:
        conn.close()

    for _ in range(2):  # the second start finds nothing left to convert
        with TestClient(_fresh_app()) as tc:
            assert (
                tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
                == 200
            )
            data = _board(tc, board)
            got = {t["name"]: t for t in data["tasks"]}
            assert [(f["label"], f["type"]) for f in data["board_fields"]] == [
                ("Jira", "url"),
                ("Risk", "select"),
                ("Text", "text"),
                ("Text (2)", "text"),
                ("Jira (2)", "text"),
                ("date", "date"),
            ]
            assert _values(got["A"]) == {
                "Jira": "https://jira.example.com/browse/A-1",
                "Risk": "High",
                "Text": "one",
                "Text (2)": "two",
            }
            assert _values(got["B"]) == {
                "Jira": "https://jira.example.com/browse/B-1",
                "Risk": "Low",
                "Text": "b one",
                "Text (2)": "b two",
            }
            assert _values(got["C"]) == {"Jira (2)": "same name, another type", "date": ""}
            risk = next(f for f in data["board_fields"] if f["label"] == "Risk")
            assert [o["label"] for o in risk["options"]] == ["High", "Low"]
            assert [f["id"] for f in got["A"]["custom_fields"][:2]] == [
                f["id"] for f in got["B"]["custom_fields"][:2]
            ]
    assert list((data_dir / "backups").glob("pre-upgrade-s6-to-s7-*.db"))


def _write_per_task_fields(db: Path, fields_by_task: dict[str, list[Any]]) -> None:
    """Put a database back to how it stored fields before they were shared (schema 6)."""
    conn = sqlite3.connect(db)
    try:
        for task_id, fields in fields_by_task.items():
            conn.execute(
                "UPDATE tasks SET custom_fields_json = ? WHERE id = ?",
                (json.dumps(fields, ensure_ascii=False), task_id),
            )
        conn.execute("DELETE FROM board_fields")
        conn.execute("UPDATE meta SET value = '6' WHERE key = 'schema_version'")
        conn.commit()
    finally:
        conn.close()


def _restarted(board: int) -> dict[str, Any]:
    with TestClient(_fresh_app()) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        return _board(tc, board)


def test_upgrade_keeps_every_option_and_goes_by_the_label_a_task_shows(
    admin_client: TestClient, data_dir: Path
):
    board = _new_board(admin_client)
    a, b, c = (_create(admin_client, board, n, f"2027-03-0{i + 1}") for i, n in enumerate("ABC"))
    admin_client.__exit__(None, None, None)
    risk = {"label": "Risk", "type": "select"}
    _write_per_task_fields(
        data_dir / "wbs.db",
        {
            a["id"]: [
                {**risk, "value": "High", "options": [{"id": "o1", "label": "High", "color": "#fee2e2"}]}
            ],
            # the same option id under another name, and two options the first task never had
            b["id"]: [
                {
                    **risk,
                    "value": "Critical",
                    "options": [
                        {"id": "o1", "label": "Critical", "color": "#FECACA"},
                        {"id": "o2", "label": "Medium", "color": "not a color"},
                        {"id": "o2", "label": "Low"},
                    ],
                }
            ],
            c["id"]: [{**risk, "value": "Low", "options": [{"id": "o9", "label": "Low"}]}],
        },
    )
    data = _restarted(board)
    got = {t["name"]: t["custom_fields"][0] for t in data["tasks"]}
    assert [got[n]["value"] for n in "ABC"] == ["High", "Critical", "Low"]
    (field,) = data["board_fields"]
    assert [(o["label"], o["color"]) for o in field["options"]] == [
        ("High", "#fee2e2"),
        ("Critical", "#fecaca"),
        ("Medium", "#dbeafe"),
        ("Low", "#dbeafe"),
    ]
    assert len({o["id"] for o in field["options"]}) == 4


def test_upgrade_never_gives_a_dropdown_more_options_than_it_may_have(
    admin_client: TestClient, data_dir: Path
):
    board = _new_board(admin_client)
    tasks = [_create(admin_client, board, f"T{i:02d}", "2027-03-01") for i in range(53)]
    admin_client.__exit__(None, None, None)
    _write_per_task_fields(
        data_dir / "wbs.db",
        {
            t["id"]: [{"label": "Tag", "type": "select", "value": f"v{i}", "options": [{"label": f"v{i}"}]}]
            for i, t in enumerate(tasks)
        },
    )
    with TestClient(_fresh_app()) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        data = _board(tc, board)
        assert [(f["label"], len(f["options"])) for f in data["board_fields"]] == [
            ("Tag", 50),
            ("Tag (2)", 3),
        ]
        by_name = {t["name"]: t for t in data["tasks"]}
        assert all(by_name[f"T{i:02d}"]["custom_fields"][0]["value"] == f"v{i}" for i in range(53))
        # every task can still be saved, and the board can still be put back to a state
        last = by_name["T52"]
        assert _patch(tc, board, last["id"], last["custom_fields"]).status_code == 200
        now = _board(tc, board)
        undone = tc.put(
            f"/api/board/state?board={board}",
            json={"tasks": data["tasks"], "expected_rev": now["board_rev"], "direction": "undo"},
        )
        assert undone.status_code == 200, undone.text


def test_database_file_restore_works_with_fields_of_either_format(admin_client: TestClient, tmp_path: Path):
    board = _new_board(admin_client)
    a = _create(
        admin_client,
        board,
        "A",
        "2027-03-01",
        [{"label": "Risk", "type": "select", "value": "High", "options": [HIGH, LOW]}],
    )
    current = admin_client.get("/api/backup/db").content

    def restore(content: bytes) -> None:
        resp = admin_client.post(
            "/api/backup/restore/db", files={"file": ("backup.db", content, "application/octet-stream")}
        )
        assert resp.status_code == 200, resp.text

    assert _patch(admin_client, board, a["id"], []).status_code == 200
    restore(current)
    assert _values(_task(admin_client, board, a["id"])) == {"Risk": "High"}

    old = tmp_path / "old.db"
    old.write_bytes(current)
    _write_per_task_fields(
        old,
        {a["id"]: [{"id": "cf_1", "label": "Jira", "type": "url", "value": "https://jira.example.com/A-1"}]},
    )
    restore(old.read_bytes())
    assert _values(_task(admin_client, board, a["id"])) == {"Jira": "https://jira.example.com/A-1"}
    assert _labels(admin_client, board) == ["Jira"]


def test_a_field_typed_again_by_name_gains_its_new_options_and_option_ids_stay_distinct(
    admin_client: TestClient,
):
    board = _new_board(admin_client)
    a = _create(
        admin_client, board, "A", "2027-03-01", [{"label": "Risk", "type": "select", "options": [HIGH]}]
    )
    b = _create(
        admin_client,
        board,
        "B",
        "2027-03-02",
        [{"label": "Risk", "type": "select", "value": "Low", "options": [{**LOW, "id": HIGH["id"]}, HIGH]}],
    )
    (field,) = _board(admin_client, board)["board_fields"]
    assert [o["label"] for o in field["options"]] == ["High", "Low"]
    assert len({o["id"] for o in field["options"]}) == 2
    assert _values(b) == {"Risk": "Low"}

    # two options sent under one id: each gets its own, so each task keeps the one it chose
    same_id = [
        {"id": "dup", "label": "One", "color": "#dbeafe"},
        {"id": "dup", "label": "Two", "color": "#dbeafe"},
    ]
    edited = _patch(
        admin_client, board, a["id"], [{**a["custom_fields"][0], "value": "Two", "options": same_id}]
    )
    assert edited.status_code == 200, edited.text
    assert _values(_task(admin_client, board, a["id"])) == {"Risk": "Two"}
