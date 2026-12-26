"""Tests for automatic daily snapshots, atomic whole-board snapshot restore, and single-task restore."""

from __future__ import annotations

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def test_daily_snapshot_dedup_and_kind_field(admin_client: TestClient):
    # Fetching board creates today's daily snapshot once
    # (seeded tasks differ from 5-day-old initial snapshot)
    assert admin_client.get("/api/board").status_code == 200
    snaps1 = admin_client.get("/api/snapshots").json()["snapshots"]
    daily_snaps = [s for s in snaps1 if s["kind"] == "daily"]
    assert len(daily_snaps) == 1
    assert daily_snaps[0]["memo"].startswith("daily-")

    # Calling GET /api/board again on the same day does NOT create duplicate daily snapshots
    assert admin_client.get("/api/board").status_code == 200
    snaps2 = admin_client.get("/api/snapshots").json()["snapshots"]
    assert len([s for s in snaps2 if s["kind"] == "daily"]) == 1

    # Manual push has kind == 'manual'
    push = admin_client.post("/api/snapshots", json={"memo": "Manual checkpoint"}).json()["snapshot"]
    assert push["kind"] == "manual"


def test_whole_board_atomic_snapshot_restore_with_pre_restore_and_fk_remap(admin_client: TestClient):
    # Create custom user + custom type + task so we can delete them before restore to test FK remapping
    custom_u = admin_client.post(
        "/api/users",
        json={
            "username": "snap_owner",
            "display_name": "Snap Owner",
            "password": "pw-secret-1",
            "role": "user",
            "color": "#11aa44",
        },
    ).json()["user"]
    custom_tt = admin_client.post(
        "/api/task-types",
        json={"name_ja": "一時種別", "name_zh": "临时类型", "color": "#ff8800", "sort_order": 99},
    ).json()["task_type"]

    custom_t = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Snapshot Remap Task",
            "type_id": custom_tt["id"],
            "owner_id": custom_u["id"],
            "start_date": "2028-07-03",
            "duration_days": 2,
            "note": "Original note",
        },
    ).json()["task"]

    # Take manual snapshot v_target
    snap = admin_client.post("/api/snapshots", json={"memo": "Before deletions"}).json()["snapshot"]
    snap_id = snap["id"]
    before_users_count = len(admin_client.get("/api/users").json()["users"])

    # Delete custom task, custom type, and custom user, and add a new unrelated task
    assert admin_client.delete(f"/api/tasks/{custom_t['id']}").status_code == 200
    assert admin_client.delete(f"/api/task-types/{custom_tt['id']}").status_code == 200
    assert admin_client.delete(f"/api/users/{custom_u['id']}").status_code == 200

    board_mid = admin_client.get("/api/board").json()
    admin_id = next(u["id"] for u in board_mid["users"] if u["username"] == "admin")
    extra_t = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Post-Snapshot Extra",
            "type_id": board_mid["task_types"][0]["id"],
            "owner_id": admin_id,
            "start_date": "2028-07-10",
            "duration_days": 1,
        },
    ).json()["task"]
    rev_before_restore = admin_client.get("/api/board").json()["board_rev"]

    # Restore whole board from snap_id
    res = admin_client.post(f"/api/snapshots/{snap_id}/restore", json={"expected_rev": rev_before_restore})
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["ok"] is True
    assert data["changed_count"] >= 2
    assert data["board_rev"] == rev_before_restore + 1

    # Verify pre_restore snapshot was automatically saved with kind='pre_restore'
    pre_id = data["pre_restore_snapshot_id"]
    pre_snap = admin_client.get(f"/api/snapshots/{pre_id}").json()["snapshot"]
    assert pre_snap["kind"] == "pre_restore"
    assert f"v{snap_id}" in pre_snap["memo"]
    assert any(t["id"] == extra_t["id"] for t in pre_snap["payload"]["tasks"])

    # Verify custom_t is back, extra_t is gone, FKs safely remapped,
    # and users/types preserved (not rolled back)
    restored_by_id = {t["id"]: t for t in data["tasks"]}
    assert custom_t["id"] in restored_by_id
    assert extra_t["id"] not in restored_by_id
    assert restored_by_id[custom_t["id"]]["owner_id"] == admin_id
    assert restored_by_id[custom_t["id"]]["type_id"] in {tt["id"] for tt in board_mid["task_types"]}
    # Users table still has the user deleted (restore touches tasks only)
    assert len(admin_client.get("/api/users").json()["users"]) == before_users_count - 1


def test_single_task_restore_from_snapshot(app):
    with TestClient(app) as admin_c, TestClient(app) as user_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            user_c.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        board = admin_c.get("/api/board").json()
        target = next(t for t in board["tasks"] if t["kind"] == "task" and t["parent_id"] is None)
        orig_name = target["name"]
        orig_note = target["note"]

        snap = admin_c.post("/api/snapshots", json={"memo": "Single restore base"}).json()["snapshot"]

        # Normal user cannot restore snapshots
        assert_error_code(user_c.post(f"/api/snapshots/{snap['id']}/restore"), "FORBIDDEN", 403)
        assert_error_code(
            user_c.post(f"/api/snapshots/{snap['id']}/restore-task/{target['id']}"),
            "FORBIDDEN",
            403,
        )

        # Modify target task AND archive another task
        assert (
            admin_c.patch(
                f"/api/tasks/{target['id']}", json={"name": "Mutated Name", "note": "Mutated Note"}
            ).status_code
            == 200
        )
        other_temp = next(
            t
            for t in board["tasks"]
            if t["kind"] == "task" and t["parent_id"] is None and t["id"] != target["id"]
        )
        assert admin_c.post(f"/api/tasks/{other_temp['id']}/archive").status_code == 200

        # Restore ONLY target task in-place
        res1 = admin_c.post(f"/api/snapshots/{snap['id']}/restore-task/{target['id']}")
        assert res1.status_code == 200, res1.text
        by_id = {t["id"]: t for t in res1.json()["tasks"]}
        assert by_id[target["id"]]["name"] == orig_name
        assert by_id[target["id"]]["note"] == orig_note
        # other_temp remains archived (not affected by single-task restore)
        assert other_temp["id"] not in by_id

        # Restore the archived task individually -> comes back active!
        res2 = admin_c.post(f"/api/snapshots/{snap['id']}/restore-task/{other_temp['id']}")
        assert res2.status_code == 200, res2.text
        assert any(t["id"] == other_temp["id"] for t in res2.json()["tasks"])

        # Missing task in snapshot -> 404 NOT_FOUND
        missing = admin_c.post(f"/api/snapshots/{snap['id']}/restore-task/no_such_task")
        assert_error_code(missing, "NOT_FOUND", 404)
