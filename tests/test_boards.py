"""Multiple boards (B-01 ~ B-05): management, isolation, migration, backup v3, per-board reminders."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from tests.conftest import _fresh_app, assert_error_code


def _board(client: TestClient, board: int | None = None) -> dict[str, Any]:
    r = client.get("/api/board", params={"board": board} if board else None)
    assert r.status_code == 200, r.text
    return r.json()


def _new_board(client: TestClient, name: str) -> dict[str, Any]:
    r = client.post("/api/boards", json={"name": name})
    assert r.status_code == 201, r.text
    return r.json()["board"]


def _task_payload(client: TestClient, name: str, start: str = "2031-03-03", **extra: Any) -> dict[str, Any]:
    board = _board(client)
    return {
        "kind": "task",
        "name": name,
        "type_id": board["task_types"][0]["id"],
        "owner_id": board["users"][0]["id"],
        "start_date": start,
        "duration_days": 2,
        **extra,
    }


def _add_task(client: TestClient, board: int, name: str, **extra: Any) -> dict[str, Any]:
    r = client.post("/api/tasks", params={"board": board}, json=_task_payload(client, name, **extra))
    assert r.status_code == 200, r.text
    return r.json()["task"]


# ---------------------------------------------------------------------------
# Management
# ---------------------------------------------------------------------------
def test_default_board_exists_and_old_addresses_reach_it(admin_client: TestClient):
    boards = admin_client.get("/api/boards").json()["boards"]
    assert [(b["id"], b["is_default"], b["archived"]) for b in boards] == [(1, True, False)]

    no_param = _board(admin_client)
    explicit = _board(admin_client, 1)
    assert no_param["board"]["id"] == 1
    assert [t["id"] for t in no_param["tasks"]] == [t["id"] for t in explicit["tasks"]]
    assert no_param["tasks"], "the seeded demo tasks live on the default board"
    assert [b["id"] for b in no_param["boards"]] == [1]


def test_create_rename_archive_rules(admin_client: TestClient, user_client: TestClient):
    ops = _new_board(admin_client, "  Ops   Team ")
    assert ops["name"] == "Ops Team", "whitespace is collapsed"
    assert ops["rev"] == 1 and not ops["archived"] and not ops["is_default"]

    assert_error_code(admin_client.post("/api/boards", json={"name": "ops team"}), "BOARD_NAME_TAKEN", 409)
    assert_error_code(admin_client.post("/api/boards", json={"name": "   "}), "INVALID_INPUT", 400)
    assert_error_code(admin_client.post("/api/boards", json={"name": "x" * 61}), "INVALID_INPUT", 400)

    renamed = admin_client.patch(f"/api/boards/{ops['id']}", json={"name": "Operations"})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["board"]["name"] == "Operations"
    # Renaming a board to its own name is not a clash with itself.
    assert admin_client.patch(f"/api/boards/{ops['id']}", json={"name": "operations"}).status_code == 200
    assert_error_code(admin_client.patch("/api/boards/999", json={"name": "Nope"}), "BOARD_NOT_FOUND", 404)

    # Members read the list but cannot manage boards.
    assert [b["id"] for b in user_client.get("/api/boards").json()["boards"]] == [1, ops["id"]]
    assert_error_code(user_client.post("/api/boards", json={"name": "Mine"}), "FORBIDDEN", 403)
    assert_error_code(user_client.patch(f"/api/boards/{ops['id']}", json={"name": "Mine"}), "FORBIDDEN", 403)
    assert_error_code(user_client.post(f"/api/boards/{ops['id']}/archive"), "FORBIDDEN", 403)

    # The default board is what links without ?board= open, so it cannot be archived.
    assert_error_code(admin_client.post("/api/boards/1/archive"), "BOARD_DEFAULT_REQUIRED", 409)

    archived = admin_client.post(f"/api/boards/{ops['id']}/archive")
    assert archived.status_code == 200 and archived.json()["board"]["archived"] is True
    # Members no longer get it offered; administrators still do.
    assert [b["id"] for b in user_client.get("/api/boards").json()["boards"]] == [1]
    assert [b["id"] for b in admin_client.get("/api/boards").json()["boards"]] == [1, ops["id"]]

    actions = [row["action"] for row in admin_client.get("/api/admin/audit-logs?limit=20").json()["logs"]]
    assert {"create_board", "rename_board", "archive_board"} <= set(actions)


def test_board_limit(admin_client: TestClient, data_dir: Path):
    conn = sqlite3.connect(data_dir / "wbs.db")
    for i in range(49):
        conn.execute(
            "INSERT INTO boards (name, created_at, updated_at) VALUES (?, '2030-01-01', '2030-01-01')",
            (f"Filler {i}",),
        )
    conn.commit()
    conn.close()
    assert_error_code(
        admin_client.post("/api/boards", json={"name": "One too many"}), "BOARD_LIMIT_REACHED", 409
    )


@pytest.mark.parametrize("bad", ["0", "-1", "abc", "1.5"])
def test_invalid_board_parameter_is_rejected(admin_client: TestClient, bad: str):
    assert admin_client.get(f"/api/board?board={bad}").status_code == 422


def test_unknown_board_is_404_everywhere(admin_client: TestClient):
    payload = _task_payload(admin_client, "Lost")
    assert_error_code(admin_client.get("/api/board?board=77"), "BOARD_NOT_FOUND", 404)
    assert_error_code(admin_client.post("/api/tasks?board=77", json=payload), "BOARD_NOT_FOUND", 404)
    assert_error_code(
        admin_client.post("/api/snapshots?board=77", json={"memo": "x"}), "BOARD_NOT_FOUND", 404
    )
    assert_error_code(
        admin_client.put("/api/board/state?board=77", json={"tasks": [], "expected_rev": 1}),
        "BOARD_NOT_FOUND",
        404,
    )


# ---------------------------------------------------------------------------
# Isolation
# ---------------------------------------------------------------------------
def test_tasks_and_revisions_are_per_board(admin_client: TestClient):
    main_before = _board(admin_client)
    ops = _new_board(admin_client, "Ops")
    assert _board(admin_client, ops["id"])["tasks"] == [], "a new board starts empty"

    task = _add_task(admin_client, ops["id"], "Ops only")
    ops_board = _board(admin_client, ops["id"])
    main_after = _board(admin_client)

    assert [t["id"] for t in ops_board["tasks"]] == [task["id"]]
    assert task["row_index"] == 0, "placement only looks at the board the task goes to"
    assert ops_board["board_rev"] == 2
    assert main_after["board_rev"] == main_before["board_rev"], (
        "another board's edit does not move this revision"
    )
    assert task["id"] not in {t["id"] for t in main_after["tasks"]}

    # A revision number from one board is not accepted as the other board's.
    stale = admin_client.post(
        "/api/tasks",
        params={"board": ops["id"]},
        json={**_task_payload(admin_client, "Stale"), "expected_rev": main_after["board_rev"] + 40},
    )
    assert_error_code(stale, "BOARD_CONFLICT", 409)


def test_task_ids_do_not_cross_boards(admin_client: TestClient):
    ops = _new_board(admin_client, "Ops")
    task = _add_task(admin_client, ops["id"], "Ops only")
    main_task = next(t for t in _board(admin_client)["tasks"] if t["kind"] != "group")
    main_group = next(t for t in _board(admin_client)["tasks"] if t["kind"] == "group")
    tid = task["id"]

    # Addressed through the default board, the other board's task does not exist.
    assert admin_client.patch(f"/api/tasks/{tid}", json={"name": "Hijacked"}).status_code == 404
    assert admin_client.post(f"/api/tasks/{tid}/archive").status_code == 404
    assert admin_client.delete(f"/api/tasks/{tid}").status_code == 404
    moved = admin_client.put(
        "/api/board/tasks/move",
        json={"task_id": tid, "mode": "move", "start_date": "2031-04-01", "duration_days": 2, "row_index": 0},
    )
    assert moved.status_code == 404, moved.text
    # ...and a task cannot be parented under a group of another board.
    cross_parent = admin_client.post(
        "/api/tasks",
        params={"board": ops["id"]},
        json={**_task_payload(admin_client, "Stray child"), "parent_id": main_group["id"]},
    )
    assert cross_parent.status_code in (400, 404), cross_parent.text

    assert _board(admin_client, ops["id"])["tasks"][0]["name"] == "Ops only"

    # Archive on the right board; the archive list is per board too.
    assert admin_client.post(f"/api/tasks/{tid}/archive", params={"board": ops["id"]}).status_code == 200
    assert _board(admin_client, ops["id"])["archived_count"] == 1
    assert _board(admin_client)["archived_count"] == 0
    assert admin_client.post(f"/api/tasks/{tid}/unarchive").status_code == 404
    assert admin_client.post(f"/api/tasks/{tid}/unarchive", params={"board": ops["id"]}).status_code == 200
    assert main_task["id"] in {t["id"] for t in _board(admin_client)["tasks"]}


def test_snapshots_are_per_board(admin_client: TestClient):
    ops = _new_board(admin_client, "Ops")
    _add_task(admin_client, ops["id"], "Before snapshot")
    snap = admin_client.post("/api/snapshots", params={"board": ops["id"]}, json={"memo": "ops v1"}).json()[
        "snapshot"
    ]
    main_tasks = {t["id"] for t in _board(admin_client)["tasks"]}

    ops_ids = [
        s["id"] for s in admin_client.get("/api/snapshots", params={"board": ops["id"]}).json()["snapshots"]
    ]
    main_ids = [s["id"] for s in admin_client.get("/api/snapshots").json()["snapshots"]]
    assert snap["id"] in ops_ids and snap["id"] not in main_ids

    # The snapshot is not reachable, and cannot be restored, through another board.
    assert admin_client.get(f"/api/snapshots/{snap['id']}").status_code == 404
    assert admin_client.post(f"/api/snapshots/{snap['id']}/restore").status_code == 404

    _add_task(admin_client, ops["id"], "After snapshot")
    restored = admin_client.post(f"/api/snapshots/{snap['id']}/restore", params={"board": ops["id"]})
    assert restored.status_code == 200, restored.text
    assert [t["name"] for t in _board(admin_client, ops["id"])["tasks"]] == ["Before snapshot"]
    assert {t["id"] for t in _board(admin_client)["tasks"]} == main_tasks, (
        "restoring one board leaves the other alone"
    )


def test_undo_template_and_recurring_stay_on_their_board(admin_client: TestClient):
    ops = _new_board(admin_client, "Ops")
    params = {"board": ops["id"]}
    main = _board(admin_client)
    main_ids = {t["id"] for t in main["tasks"]}
    admin_id = main["users"][0]["id"]

    # Template (shared) applied to the Ops board.
    tpl = admin_client.post(
        "/api/templates",
        json={"name": "Shared tpl", "group_name": "Release", "group_duration_days": 5, "children": []},
    ).json()["template"]
    applied = admin_client.post(
        f"/api/templates/{tpl['id']}/apply", params=params, json={"start_date": "2031-06-02"}
    )
    assert applied.status_code == 200, applied.text
    assert [t["name"] for t in _board(admin_client, ops["id"])["tasks"]] == ["Release"]

    # Recurring rule on the Ops board fills only that board.
    rule = admin_client.post(
        "/api/recurring",
        params=params,
        json={
            "name": "Ops weekly",
            "owner_id": admin_id,
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 21,
        },
    )
    assert rule.status_code == 200, rule.text
    rule_id = rule.json()["rule"]["id"]
    assert [r["id"] for r in admin_client.get("/api/recurring", params=params).json()["rules"]] == [rule_id]
    assert admin_client.get("/api/recurring").json()["rules"] == []
    assert admin_client.patch(f"/api/recurring/{rule_id}", json={"name": "x"}).status_code == 404
    assert admin_client.delete(f"/api/recurring/{rule_id}").status_code == 404
    admin_client.post("/api/recurring/materialize")
    ops_board = _board(admin_client, ops["id"])
    assert any(t.get("recurring_rule_id") == rule_id for t in ops_board["tasks"])
    assert {t["id"] for t in _board(admin_client)["tasks"]} == main_ids

    # Undo on the Ops board: put it back to before one more task; the default board is untouched.
    before = ops_board
    _add_task(admin_client, ops["id"], "Undo me")
    after = _board(admin_client, ops["id"])
    main_rev = _board(admin_client)["board_rev"]
    undone = admin_client.put(
        "/api/board/state",
        params=params,
        json={"tasks": before["tasks"], "expected_rev": after["board_rev"], "direction": "undo"},
    )
    assert undone.status_code == 200, undone.text
    assert {t["id"] for t in undone.json()["tasks"]} == {t["id"] for t in before["tasks"]}
    assert _board(admin_client)["board_rev"] == main_rev
    assert {t["id"] for t in _board(admin_client)["tasks"]} == main_ids

    # A state from one board cannot be pushed onto another: its tasks do not exist there.
    cross = admin_client.put(
        "/api/board/state",
        json={"tasks": before["tasks"], "expected_rev": main_rev, "direction": "undo"},
    )
    assert cross.status_code in (400, 409), cross.text
    assert {t["id"] for t in _board(admin_client)["tasks"]} == main_ids


def test_archived_board_is_read_only_and_skipped_by_background_jobs(admin_client: TestClient, data_dir: Path):
    ops = _new_board(admin_client, "Ops")
    params = {"board": ops["id"]}
    admin_id = _board(admin_client)["users"][0]["id"]
    task = _add_task(admin_client, ops["id"], "Frozen")
    rule = admin_client.post(
        "/api/recurring",
        params=params,
        json={
            "name": "Ops weekly",
            "owner_id": admin_id,
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 14,
        },
    ).json()["rule"]
    shelved = _add_task(admin_client, ops["id"], "Shelved")
    assert admin_client.post(f"/api/tasks/{shelved['id']}/archive", params=params).status_code == 200
    snap = admin_client.post("/api/snapshots", params=params, json={"memo": "before freeze"}).json()[
        "snapshot"
    ]
    tpl = admin_client.post(
        "/api/templates",
        json={"name": "Shared tpl", "group_name": "Release", "group_duration_days": 5, "children": []},
    ).json()["template"]
    assert admin_client.post(f"/api/boards/{ops['id']}/archive").status_code == 200

    # Still readable.
    frozen = _board(admin_client, ops["id"])
    assert frozen["board"]["archived"] is True
    assert task["id"] in {t["id"] for t in frozen["tasks"]}

    # Every kind of write is refused.
    payload = _task_payload(admin_client, "Nope")
    refusals = [
        admin_client.post("/api/tasks", params=params, json=payload),
        admin_client.patch(f"/api/tasks/{task['id']}", params=params, json={"name": "Nope"}),
        admin_client.post(f"/api/tasks/{task['id']}/archive", params=params),
        admin_client.delete(f"/api/tasks/{task['id']}", params=params),
        admin_client.post("/api/board/repair", params=params),
        admin_client.put(
            "/api/board/state",
            params=params,
            json={"tasks": frozen["tasks"], "expected_rev": frozen["board_rev"]},
        ),
        admin_client.put(
            "/api/board/tasks/move",
            params=params,
            json={"task_id": task["id"], "mode": "move", "start_date": "2031-04-01", "duration_days": 2},
        ),
        admin_client.put(
            "/api/board/tasks/reorder", params=params, json={"task_id": task["id"], "target_index": 0}
        ),
        admin_client.post(f"/api/tasks/{shelved['id']}/unarchive", params=params),
        admin_client.post("/api/snapshots", params=params, json={"memo": "late"}),
        admin_client.post(f"/api/snapshots/{snap['id']}/restore", params=params),
        admin_client.post(f"/api/snapshots/{snap['id']}/restore-task/{task['id']}", params=params),
        admin_client.post(
            f"/api/templates/{tpl['id']}/apply", params=params, json={"start_date": "2031-06-02"}
        ),
        admin_client.patch(f"/api/recurring/{rule['id']}", params=params, json={"name": "Renamed"}),
        admin_client.delete(f"/api/recurring/{rule['id']}", params=params),
        admin_client.post(
            "/api/recurring",
            params=params,
            json={
                "name": "Late",
                "owner_id": admin_id,
                "duration_days": 1,
                "cron_expr": "0 9 * * 2",
            },
        ),
    ]
    for r in refusals:
        assert_error_code(r, "BOARD_ARCHIVED", 409)

    # Recurring fill and daily snapshots pass an archived board by.
    conn = sqlite3.connect(data_dir / "wbs.db")
    conn.execute("DELETE FROM tasks WHERE recurring_rule_id = ?", (rule["id"],))
    conn.execute("DELETE FROM snapshots WHERE board_id = ?", (ops["id"],))
    conn.commit()
    conn.close()
    admin_client.post("/api/recurring/materialize")
    after = _board(admin_client, ops["id"])
    assert not any(t.get("recurring_rule_id") == rule["id"] for t in after["tasks"])
    assert after["board_rev"] == frozen["board_rev"]
    assert admin_client.get("/api/snapshots", params=params).json()["snapshots"] == []

    # Unarchiving brings it back to work.
    assert admin_client.post(f"/api/boards/{ops['id']}/unarchive").status_code == 200
    assert (
        admin_client.patch(f"/api/tasks/{task['id']}", params=params, json={"name": "Thawed"}).status_code
        == 200
    )


def test_member_can_update_own_task_on_another_board(admin_client: TestClient, user_client: TestClient):
    ops = _new_board(admin_client, "Ops")
    member = next(u for u in _board(admin_client)["users"] if u["username"] == "member_a")
    task = _add_task(admin_client, ops["id"], "Member task", owner_id=member["id"])

    ok = user_client.patch(f"/api/tasks/{task['id']}", params={"board": ops["id"]}, json={"status": "done"})
    assert ok.status_code == 200, ok.text
    # Without the board the task is not found; structure stays admin-only on every board.
    assert user_client.patch(f"/api/tasks/{task['id']}", json={"status": "todo"}).status_code == 404
    assert_error_code(
        user_client.post("/api/tasks", params={"board": ops["id"]}, json=_task_payload(admin_client, "No")),
        "FORBIDDEN",
        403,
    )


# ---------------------------------------------------------------------------
# Upgrade from a single-board database
# ---------------------------------------------------------------------------
def test_schema_1_database_becomes_the_default_board(data_dir: Path):
    with TestClient(_fresh_app()) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        before = _board(tc)
    db_file = data_dir / "wbs.db"

    # Turn the database back into what release 0.2.0 (schema 1) wrote: no boards, no board columns.
    conn = sqlite3.connect(db_file)
    conn.execute("DROP INDEX IF EXISTS idx_tasks_board")
    conn.execute("DROP INDEX IF EXISTS idx_snapshots_board")
    for table in ("tasks", "snapshots", "recurring_rules"):
        conn.execute(f"ALTER TABLE {table} DROP COLUMN board_id")
    conn.execute("DROP TABLE boards")
    # ... and task types named by a fixed Japanese / Chinese pair.
    conn.execute("ALTER TABLE task_types ADD COLUMN name_ja TEXT NOT NULL DEFAULT ''")
    conn.execute("ALTER TABLE task_types ADD COLUMN name_zh TEXT NOT NULL DEFAULT ''")
    conn.execute("UPDATE task_types SET name_ja = name, name_zh = name || '-zh'")
    conn.execute("UPDATE task_types SET name_ja = '調査', name_zh = '调查' WHERE sort_order = 0")
    conn.execute("UPDATE task_types SET name_ja = '同じ', name_zh = '同じ' WHERE sort_order = 1")
    conn.execute("ALTER TABLE task_types DROP COLUMN name")
    conn.execute("ALTER TABLE task_types DROP COLUMN names_json")
    conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('board_rev', '41')")
    conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')")
    conn.commit()
    conn.close()

    with TestClient(_fresh_app()) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        after = _board(tc)
        boards = tc.get("/api/boards").json()["boards"]

    assert [(b["id"], b["is_default"]) for b in boards] == [(1, True)]
    assert after["board_rev"] == 41, "the default board carries on from the old revision counter"
    assert [t["id"] for t in after["tasks"]] == [t["id"] for t in before["tasks"]]

    conn = sqlite3.connect(db_file)
    # Task type names: the Japanese name becomes the name, both old names stay as translations,
    # a built-in type also gains its English name, and an identical pair needs no translations.
    types = {t["sort_order"]: t for t in after["task_types"]}
    assert (types[0]["name"], types[0]["names"]) == ("調査", {"ja": "調査", "zh": "调查", "en": "Research"})
    assert (types[1]["name"], types[1]["names"]) == ("同じ", {})
    assert (types[2]["name"], types[2]["names"]) == ("コード", {"ja": "コード", "zh": "コード-zh"})

    conn = sqlite3.connect(db_file)
    from backend.core.db import SCHEMA_VERSION

    type_cols = {row[1] for row in conn.execute("PRAGMA table_info(task_types)").fetchall()}
    assert "name_ja" not in type_cols and "name_zh" not in type_cols
    assert conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()[0] == str(
        SCHEMA_VERSION
    )
    assert conn.execute("SELECT COUNT(*) FROM tasks WHERE board_id != 1").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM snapshots WHERE board_id != 1").fetchone()[0] == 0
    conn.close()
    assert len(list((data_dir / "backups").glob(f"pre-upgrade-s1-to-s{SCHEMA_VERSION}-*.db"))) == 1


# ---------------------------------------------------------------------------
# JSON backup v3
# ---------------------------------------------------------------------------
def test_json_backup_round_trips_boards(admin_client: TestClient):
    ops = _new_board(admin_client, "Ops")
    old = _new_board(admin_client, "Old")
    params = {"board": ops["id"]}
    admin_id = _board(admin_client)["users"][0]["id"]
    task = _add_task(admin_client, ops["id"], "Ops task")
    admin_client.post("/api/snapshots", params=params, json={"memo": "ops snap"})
    rule = admin_client.post(
        "/api/recurring",
        params=params,
        json={
            "name": "Ops weekly",
            "owner_id": admin_id,
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 14,
        },
    ).json()["rule"]
    assert admin_client.post(f"/api/boards/{old['id']}/archive").status_code == 200

    backup = admin_client.get("/api/backup/json").json()
    assert backup["format_version"] == 3
    assert [(b["id"], b["name"]) for b in backup["boards"]] == [
        (1, "Main"),
        (ops["id"], "Ops"),
        (old["id"], "Old"),
    ]
    assert next(t for t in backup["tasks"] if t["id"] == task["id"])["board_id"] == ops["id"]
    ops_rev_at_backup = _board(admin_client, ops["id"])["board_rev"]
    main_names = sorted(t["name"] for t in _board(admin_client)["tasks"])
    ops_names = sorted(t["name"] for t in _board(admin_client, ops["id"])["tasks"])

    # Change things after the backup, then restore.
    _add_task(admin_client, ops["id"], "Added later")
    extra = _new_board(admin_client, "Created later")
    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(backup).encode(), "application/json")},
    )
    assert restored.status_code == 200, restored.text

    boards = admin_client.get("/api/boards").json()["boards"]
    assert [(b["id"], b["name"], b["archived"]) for b in boards] == [
        (1, "Main", False),
        (ops["id"], "Ops", False),
        (old["id"], "Old", True),
    ]
    assert_error_code(admin_client.get("/api/board", params={"board": extra["id"]}), "BOARD_NOT_FOUND", 404)
    assert sorted(t["name"] for t in _board(admin_client)["tasks"]) == main_names
    ops_after = _board(admin_client, ops["id"])
    assert sorted(t["name"] for t in ops_after["tasks"]) == ops_names
    assert [r["id"] for r in admin_client.get("/api/recurring", params=params).json()["rules"]] == [
        rule["id"]
    ]
    assert any(
        s["memo"] == "ops snap" for s in admin_client.get("/api/snapshots", params=params).json()["snapshots"]
    )
    # A browser still holding the pre-restore board must conflict: no revision is reused.
    assert ops_after["board_rev"] > ops_rev_at_backup + 1


def test_json_backup_v2_restores_into_the_default_board(admin_client: TestClient):
    ops = _new_board(admin_client, "Ops")
    _add_task(admin_client, ops["id"], "Will be dropped")
    v3 = admin_client.get("/api/backup/json").json()

    # What release 0.2.0 exported: no boards list, no board_id anywhere.
    v2 = {k: v for k, v in v3.items() if k != "boards"}
    v2["format_version"] = 2
    v2["tasks"] = [{k: v for k, v in t.items() if k != "board_id"} for t in v3["tasks"] if t["board_id"] == 1]
    v2["snapshots"] = [
        {k: v for k, v in s.items() if k != "board_id"} for s in v3["snapshots"] if s["board_id"] == 1
    ]
    v2["recurring_rules"] = []
    main_ids = sorted(t["id"] for t in _board(admin_client)["tasks"])
    live_rev = _board(admin_client)["board_rev"]

    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(v2).encode(), "application/json")},
    )
    assert restored.status_code == 200, restored.text
    boards = admin_client.get("/api/boards").json()["boards"]
    assert [(b["id"], b["name"]) for b in boards] == [(1, "Main")]
    after = _board(admin_client)
    assert sorted(t["id"] for t in after["tasks"]) == main_ids
    assert after["board_rev"] > live_rev


@pytest.mark.parametrize(
    "mutate, why",
    [
        (lambda b: b.pop("boards"), "v3 without boards"),
        (lambda b: b["boards"].append(dict(b["boards"][0])), "duplicate board id"),
        (lambda b: b["boards"][0].update(id=5), "no default board"),
        (lambda b: b["boards"][0].update(archived_at="2030-01-01T00:00:00"), "archived default board"),
        (lambda b: b["boards"][0].update(name=""), "empty board name"),
        (lambda b: b["tasks"][0].update(board_id=99), "task on an unknown board"),
        (lambda b: b["snapshots"][0].update(board_id="1"), "board id of the wrong type"),
    ],
)
def test_json_backup_v3_with_bad_board_data_is_refused_untouched(admin_client: TestClient, mutate, why: str):
    backup = admin_client.get("/api/backup/json").json()
    before = sorted(t["id"] for t in _board(admin_client)["tasks"])
    mutate(backup)
    r = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(backup).encode(), "application/json")},
    )
    assert_error_code(r, "INVALID_BACKUP", 400)
    assert sorted(t["id"] for t in _board(admin_client)["tasks"]) == before, why


def test_json_backup_refuses_child_on_another_board_than_its_parent(admin_client: TestClient):
    _new_board(admin_client, "Ops")
    backup = admin_client.get("/api/backup/json").json()
    child = next(t for t in backup["tasks"] if t.get("parent_id"))
    child["board_id"] = 2
    r = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(backup).encode(), "application/json")},
    )
    assert_error_code(r, "INVALID_BACKUP", 400)


# ---------------------------------------------------------------------------
# Reminders per board
# ---------------------------------------------------------------------------
class _FakeHttpResp:
    status = 200

    def read(self) -> bytes:
        return b"ok"

    def getcode(self) -> int:
        return 200

    def __enter__(self):
        return self

    def __exit__(self, *exc: object) -> None:
        return None


def _capture_webhooks(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    import backend.services.notifiers.mattermost as mm_mod

    texts: list[str] = []

    def _fake_urlopen(req, timeout=10):
        texts.append(json.loads(req.data.decode("utf-8"))["text"])
        return _FakeHttpResp()

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _fake_urlopen)
    return texts


def _configure_channel(client: TestClient, **config: Any):
    return client.put(
        "/api/notifications/channels/default_mattermost",
        json={
            "enabled": True,
            "config": {
                "webhook_url": "https://mm.example.com/hooks/live",
                "board_url": "https://wbs.example.com/",
                "language": "en",
                **config,
            },
            "schedule_time": "00:00",
            "events": ["overdue"],
        },
    )


def _clear_default_board(client: TestClient) -> None:
    for t in _board(client)["tasks"]:
        if t.get("parent_id") is None:
            client.post(f"/api/tasks/{t['id']}/archive")


def test_digest_is_sectioned_per_board_and_links_carry_the_board(
    admin_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    _clear_default_board(admin_client)
    ops = _new_board(admin_client, "Ops [x]")
    gone = _new_board(admin_client, "Gone")
    overdue = {"start": "2025-01-06", "status": "in_progress"}
    main_task = _add_task(admin_client, 1, "Main overdue", **overdue)
    ops_task = _add_task(admin_client, ops["id"], "Ops overdue", **overdue)
    _add_task(admin_client, gone["id"], "Archived board overdue", **overdue)
    assert admin_client.post(f"/api/boards/{gone['id']}/archive").status_code == 200
    assert _configure_channel(admin_client).status_code == 200
    texts = _capture_webhooks(monkeypatch)

    run = admin_client.post("/api/notifications/run")
    assert run.json() == {"sent": 2, "failed": 0, "skipped": 0}
    assert len(texts) == 1, "one post per channel, however many boards"
    text = texts[0]
    assert text.count("### 📅") == 1
    assert "#### 📋 Main" in text and "#### 📋 Ops \\[x\\]" in text, text
    assert text.index("Main overdue") < text.index("#### 📋 Ops") < text.index("Ops overdue")
    assert "Archived board overdue" not in text and "Gone" not in text
    # Default board links stay as they were; other boards name themselves in the link.
    assert f"https://wbs.example.com/?task={main_task['id']})" in text
    assert f"https://wbs.example.com/?board={ops['id']}&task={ops_task['id']})" in text


def test_channel_can_be_limited_to_some_boards(admin_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    _clear_default_board(admin_client)
    ops = _new_board(admin_client, "Ops")
    overdue = {"start": "2025-01-06", "status": "in_progress"}
    _add_task(admin_client, 1, "Main overdue", **overdue)
    ops_task = _add_task(admin_client, ops["id"], "Ops overdue", **overdue)

    for bad in ([999], ["1"], [True], "1"):
        assert_error_code(_configure_channel(admin_client, board_ids=bad), "INVALID_NOTIFICATION_CONFIG", 400)
    saved = _configure_channel(admin_client, board_ids=[ops["id"]])
    assert saved.status_code == 200, saved.text
    channels = admin_client.get("/api/notifications/channels").json()["channels"]
    assert channels[0]["config"]["board_ids"] == [ops["id"]]

    texts = _capture_webhooks(monkeypatch)
    run = admin_client.post("/api/notifications/run")
    assert run.json() == {"sent": 1, "failed": 0, "skipped": 0}
    text = texts[0]
    assert "Ops overdue" in text and "Main overdue" not in text
    # One board in the post: the usual single-board layout, no board heading.
    assert "#### 📋" not in text
    assert f"?board={ops['id']}&task={ops_task['id']})" in text

    # The preview samples from the channel's boards as well.
    preview = admin_client.post("/api/notifications/channels/default_mattermost/preview", json={})
    assert preview.status_code == 200, preview.text
    assert "Ops overdue" in preview.json()["rendered_text"]


def test_channel_bound_to_removed_or_archived_board(
    admin_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    _clear_default_board(admin_client)
    backup_without_ops = admin_client.get("/api/backup/json").json()
    ops = _new_board(admin_client, "Ops")
    _add_task(admin_client, 1, "Main overdue", start="2025-01-06", status="in_progress")
    assert _configure_channel(admin_client, board_ids=[ops["id"]]).status_code == 200

    # Archived: the channel stays bound (and silent), and saving something else is not refused.
    assert admin_client.post(f"/api/boards/{ops['id']}/archive").status_code == 200
    texts = _capture_webhooks(monkeypatch)
    assert admin_client.post("/api/notifications/run").json()["sent"] == 0
    assert texts == []
    toggled = admin_client.put(
        "/api/notifications/channels/default_mattermost", json={"schedule_time": "08:30"}
    )
    assert toggled.status_code == 200, toggled.text
    assert toggled.json()["channel"]["config"]["board_ids"] == [ops["id"]]

    # A restore that removes the board unbinds the channel instead of leaving it silent for good.
    backup_without_ops.pop("notification_channels", None)  # keep the live channels
    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(backup_without_ops).encode(), "application/json")},
    )
    assert restored.status_code == 200, restored.text
    channel = admin_client.get("/api/notifications/channels").json()["channels"][0]
    assert channel["config"]["board_ids"] == []
    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost", json={"schedule_time": "09:30"}
        ).status_code
        == 200
    )


def test_single_board_digest_is_unchanged(admin_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    _clear_default_board(admin_client)
    task = _add_task(admin_client, 1, "Only board overdue", start="2025-01-06", status="in_progress")
    assert _configure_channel(admin_client).status_code == 200
    texts = _capture_webhooks(monkeypatch)
    assert admin_client.post("/api/notifications/run").json()["sent"] == 1
    assert "#### 📋" not in texts[0]
    assert "[Board](https://wbs.example.com/)" in texts[0] or "(https://wbs.example.com/)" in texts[0]
    assert f"https://wbs.example.com/?task={task['id']})" in texts[0]
