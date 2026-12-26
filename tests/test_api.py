"""Comprehensive API, auth, RBAC, task, snapshot, and admin CRUD tests."""

from __future__ import annotations

import json
import re
from datetime import date
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _clear_all_tasks(admin_client: TestClient) -> None:
    """Delete all top-level tasks/groups to provide a blank board for deterministic tests."""
    board = admin_client.get("/api/board").json()
    top_level = [t for t in board["tasks"] if t["parent_id"] is None]
    for task in top_level:
        resp = admin_client.delete(f"/api/tasks/{task['id']}")
        assert resp.status_code == 200, resp.text


def _get_ids(admin_client: TestClient) -> tuple[dict[str, int], list[int]]:
    """Return ({username: user_id}, [type_ids])."""
    board = admin_client.get("/api/board").json()
    users = {u["username"]: u["id"] for u in board["users"]}
    type_ids = [tt["id"] for tt in board["task_types"]]
    return users, type_ids


# ---------------------------------------------------------------------------
# Health & static assets
# ---------------------------------------------------------------------------


def test_health_and_static_assets(client: TestClient):
    resp = client.get("/api/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert body["database"] == "ok"
    assert body["loops"] == {"maintenance": "running", "reminders": "running"}
    assert "no-store" in resp.headers.get("cache-control", "")

    index_resp = client.get("/")
    assert index_resp.status_code == 200
    assert "text/html" in index_resp.headers.get("content-type", "")
    assert "/static/styles/main.css" in index_resp.text
    assert "/static/js/app.js" in index_resp.text

    for asset in [
        "/static/styles/main.css",
        "/static/js/app.js",
        "/static/js/core/i18n.js",
        "/static/js/core/i18n_en.js",
        "/static/js/core/api.js",
        "/static/js/core/calendar.js",
        "/static/js/ui/gantt.js",
        "/static/js/ui/modals.js",
        "/static/js/ui/modals/shared.js",
        "/static/js/ui/modals/task_modal.js",
        "/static/js/ui/modals/templates_modal.js",
        "/static/js/ui/modals/recurring_modal.js",
        "/static/js/ui/modals/report_modal.js",
        "/static/js/ui/modals/admin_modal.js",
    ]:
        r = client.get(asset)
        assert r.status_code == 200, f"Static asset {asset} failed: {r.status_code}"
        assert len(r.text.strip()) > 0, f"Static asset {asset} is empty"


def test_app_version_endpoint_and_precedence(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    import backend.core.config as cfg

    # 1. Default label: v<semver> (<build time>) with Cache-Control: no-cache
    monkeypatch.setattr(cfg, "_BUILD_VERSION_FILE", tmp_path / "missing")
    resp = client.get("/api/version")
    assert resp.status_code == 200
    assert "no-cache" in resp.headers.get("cache-control", "").lower()
    body = resp.json()
    assert re.match(r"^\d+\.\d+\.\d+$", body["semver"]), body
    assert re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$", body["build_time"]), body
    assert body["version"] == f"v{body['semver']} ({body['build_time']})"
    assert isinstance(body["schema_version"], int) and body["schema_version"] >= 1

    # 2. `.build_version` file takes precedence over the process-start fallback; images built
    #    before 0.2.0 wrote the stamp with a leading `v`, which is stripped
    fake_ver_file = tmp_path / ".build_version"
    fake_ver_file.write_text("v2026-12-24 10:15\n", encoding="utf-8")
    monkeypatch.setattr(cfg, "_BUILD_VERSION_FILE", fake_ver_file)
    assert client.get("/api/version").json()["build_time"] == "2026-12-24 10:15"

    # 3. `APP_VERSION` env var overrides `.build_version`
    monkeypatch.setenv("APP_VERSION", "2026-12-24 10:30")
    body = client.get("/api/version").json()
    assert body["build_time"] == "2026-12-24 10:30"
    assert body["version"] == f"v{body['semver']} (2026-12-24 10:30)"


# ---------------------------------------------------------------------------
# Authentication
# ---------------------------------------------------------------------------


def test_unauthenticated_requests_return_401(client: TestClient):
    for path in [
        "/api/auth/me",
        "/api/board",
        "/api/snapshots",
        "/api/users",
        "/api/task-types",
        "/api/holidays",
    ]:
        resp = client.get(path)
        assert_error_code(resp, "AUTH_REQUIRED", 401)


def test_login_logout_and_me(client: TestClient):
    # Invalid password
    bad_pw = client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
    assert_error_code(bad_pw, "INVALID_CREDENTIALS", 401)

    # Unknown user
    bad_user = client.post("/api/auth/login", json={"username": "nobody", "password": "admin123"})
    assert_error_code(bad_user, "INVALID_CREDENTIALS", 401)

    # Valid login
    ok = client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
    assert ok.status_code == 200
    user = ok.json()["user"]
    assert user["username"] == "admin"
    assert user["role"] == "admin"
    assert "password_hash" not in user
    set_cookie = ok.headers.get("set-cookie", "")
    assert "wbs_session=" in set_cookie
    assert "httponly" in set_cookie.lower()

    # /api/auth/me reflects logged-in user
    me = client.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json()["user"]["username"] == "admin"
    assert "password_hash" not in me.json()["user"]

    # Logout invalidates session
    logout = client.post("/api/auth/logout")
    assert logout.status_code == 200
    assert logout.json() == {"ok": True}

    after = client.get("/api/auth/me")
    assert_error_code(after, "AUTH_REQUIRED", 401)


# ---------------------------------------------------------------------------
# RBAC (Normal User vs Admin)
# ---------------------------------------------------------------------------


def test_rbac_normal_user_allowed_and_forbidden_actions(app):
    with TestClient(app) as admin_c, TestClient(app) as user_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            user_c.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        # Normal user CAN read board, snapshots, users, task types, holidays
        board_r = user_c.get("/api/board")
        assert board_r.status_code == 200
        board = board_r.json()
        assert len(board["tasks"]) > 0
        assert all("password_hash" not in u for u in board["users"])

        snaps_r = user_c.get("/api/snapshots")
        assert snaps_r.status_code == 200
        snaps = snaps_r.json()["snapshots"]
        assert len(snaps) >= 1
        assert user_c.get(f"/api/snapshots/{snaps[0]['id']}").status_code == 200
        assert user_c.get(f"/api/snapshots/by-date?date={snaps[0]['snapshot_date']}").status_code == 200
        assert user_c.get("/api/users").status_code == 200
        assert user_c.get("/api/task-types").status_code == 200
        assert user_c.get("/api/holidays").status_code == 200

        # Normal user CAN update OWN color
        color_r = user_c.patch("/api/users/me/color", json={"color": "#123456"})
        assert color_r.status_code == 200
        assert color_r.json()["user"]["color"] == "#123456"
        assert user_c.get("/api/auth/me").json()["user"]["color"] == "#123456"

        # Normal user CAN update OWN password (rejects wrong current password first)
        bad_pw = user_c.patch(
            "/api/users/me/password",
            json={"current_password": "wrong", "new_password": "newpass123"},
        )
        assert bad_pw.status_code in (400, 401)
        assert bad_pw.json().get("error_code") == "INVALID_CREDENTIALS"

        good_pw = user_c.patch(
            "/api/users/me/password",
            json={"current_password": "user123", "new_password": "newpass123"},
        )
        assert good_pw.status_code == 200
        assert good_pw.json() == {"ok": True}

        # Verify new password works on fresh login
        with TestClient(app) as relogin_c:
            assert (
                relogin_c.post(
                    "/api/auth/login", json={"username": "member_a", "password": "user123"}
                ).status_code
                == 401
            )
            assert (
                relogin_c.post(
                    "/api/auth/login", json={"username": "member_a", "password": "newpass123"}
                ).status_code
                == 200
            )

        # Normal user gets 403 FORBIDDEN on all admin/mutation endpoints
        sample_task = board["tasks"][0]
        users_by_name = {u["username"]: u["id"] for u in board["users"]}
        type_id = board["task_types"][0]["id"]

        forbidden_calls = [
            user_c.post(
                "/api/tasks",
                json={
                    "kind": "task",
                    "name": "Unauthorized",
                    "type_id": type_id,
                    "owner_id": users_by_name["member_a"],
                    "start_date": "2028-06-05",
                    "duration_days": 2,
                },
            ),
            user_c.patch(f"/api/tasks/{sample_task['id']}", json={"name": "Hack"}),
            user_c.put(
                "/api/board/tasks/move",
                json={
                    "task_id": sample_task["id"],
                    "mode": "move",
                    "start_date": sample_task["start_date"],
                    "duration_days": sample_task["duration_days"],
                    "row_index": sample_task["row_index"],
                },
            ),
            user_c.delete(f"/api/tasks/{sample_task['id']}"),
            user_c.post("/api/snapshots", json={"memo": "Nope"}),
            user_c.post(
                "/api/users",
                json={
                    "username": "newu",
                    "display_name": "New",
                    "password": "pw",
                    "role": "user",
                    "color": "#111111",
                },
            ),
            user_c.patch(f"/api/users/{users_by_name['member_b']}", json={"color": "#abcdef"}),
            user_c.delete(f"/api/users/{users_by_name['member_b']}"),
            user_c.post(
                "/api/task-types",
                json={"name_ja": "X", "name_zh": "X", "color": "#abcdef"},
            ),
            user_c.patch(f"/api/task-types/{type_id}", json={"color": "#abcdef"}),
            user_c.delete(f"/api/task-types/{type_id}"),
            user_c.put("/api/holidays", json={"holidays": ["2028-01-01"]}),
            user_c.get("/api/backup/list"),
            user_c.post("/api/backup/run"),
            user_c.get("/api/backup/db"),
            user_c.get("/api/backup/json"),
            user_c.post("/api/backup/restore/json", json={"format_version": 1}),
            user_c.post(
                "/api/backup/restore/db", files={"file": ("x.db", b"notadb", "application/octet-stream")}
            ),
        ]
        for resp in forbidden_calls:
            assert_error_code(resp, "FORBIDDEN", 403)


# ---------------------------------------------------------------------------
# Seeded data & Task CRUD + Move / Resize / Rollback / Compaction
# ---------------------------------------------------------------------------


def test_seeded_board_structure(admin_client: TestClient):
    board = admin_client.get("/api/board").json()
    assert set(board.keys()) >= {"tasks", "users", "task_types", "holidays", "timezone"}
    assert board["timezone"] == "Asia/Tokyo"

    usernames = {u["username"] for u in board["users"]}
    assert {"admin", "member_a", "member_b", "member_c"}.issubset(usernames)
    assert len(board["task_types"]) == 4

    groups = [t for t in board["tasks"] if t["kind"] == "group"]
    children = [t for t in board["tasks"] if t["parent_id"] is not None]
    temps = [t for t in board["tasks"] if t["kind"] == "task" and t["parent_id"] is None]
    assert len(groups) >= 2
    assert len(children) >= 2
    assert len(temps) >= 2


def test_task_crud_status_note_and_immutability(admin_client: TestClient):
    _clear_all_tasks(admin_client)
    users, type_ids = _get_ids(admin_client)

    # Create a group starting 2028-06-05 (Monday), 10 working days (ends 2028-06-16 Fri)
    assert date.fromisoformat("2028-06-05").weekday() == 0
    g_resp = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Phase 1",
            "owner_id": users["admin"],
            "status": "in_progress",
            "note": "Initial group note",
            "start_date": "2028-06-05",
            "duration_days": 10,
            "row_index": 0,
        },
    )
    assert g_resp.status_code in (200, 201), g_resp.text
    group = g_resp.json()["task"]
    assert group["kind"] == "group"
    assert group["parent_id"] is None
    assert group["status"] == "in_progress"
    assert group["note"] == "Initial group note"

    # Create a child task inside the group
    c_resp = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": group["id"],
            "name": "Subtask A",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "status": "todo",
            "note": "Child note",
            "start_date": "2028-06-06",
            "duration_days": 3,
            "lane_index": 0,
        },
    )
    assert c_resp.status_code in (200, 201), c_resp.text
    child = c_resp.json()["task"]
    assert child["parent_id"] == group["id"]

    # Create a temporary task
    t_resp = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Temp Task",
            "type_id": type_ids[1],
            "owner_id": users["member_b"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "row_index": 1,
        },
    )
    assert t_resp.status_code in (200, 201), t_resp.text
    temp = t_resp.json()["task"]
    assert temp["parent_id"] is None

    # Update status and note via PATCH
    patch_r = admin_client.patch(
        f"/api/tasks/{child['id']}",
        json={"status": "done", "note": "Completed review", "name": "Subtask A (Done)"},
    )
    assert patch_r.status_code == 200, patch_r.text
    updated = patch_r.json()["task"]
    assert updated["status"] == "done"
    assert updated["note"] == "Completed review"
    assert updated["name"] == "Subtask A (Done)"

    # Immutability: temp task cannot enter a group
    bad_enter = admin_client.patch(f"/api/tasks/{temp['id']}", json={"parent_id": group["id"]})
    assert_error_code(bad_enter, "PARENT_IMMUTABLE", 400)

    # Immutability: child task cannot leave its group
    bad_leave = admin_client.patch(f"/api/tasks/{child['id']}", json={"parent_id": None})
    assert_error_code(bad_leave, "PARENT_IMMUTABLE", 400)

    # Immutability: cannot change kind
    bad_kind = admin_client.patch(f"/api/tasks/{temp['id']}", json={"kind": "group"})
    assert_error_code(bad_kind, "PARENT_IMMUTABLE", 400)

    # Long date range (> 1 year apart) allowed
    far_resp = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Far Future Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2030-09-02",  # Monday
            "duration_days": 4,
            "row_index": 2,
        },
    )
    assert far_resp.status_code in (200, 201), far_resp.text

    # Invalid inputs rejected with structured error codes
    non_work = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Weekend Start",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-10",  # Saturday
            "duration_days": 1,
        },
    )
    assert_error_code(non_work, "NON_WORKING_DAY", (400, 422))

    bad_dur = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Zero Days",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 0,
        },
    )
    assert_error_code(bad_dur, "INVALID_DURATION", (400, 422))

    # Deleting group cascades to children and compacts rows
    del_r = admin_client.delete(f"/api/tasks/{group['id']}")
    assert del_r.status_code == 200
    remaining = del_r.json()["tasks"]
    remaining_ids = {t["id"] for t in remaining}
    assert group["id"] not in remaining_ids
    assert child["id"] not in remaining_ids
    top_rows = sorted({t["row_index"] for t in remaining if t["parent_id"] is None})
    assert top_rows == list(range(len(top_rows)))


def test_auto_placement_top_level_and_child(admin_client: TestClient):
    _clear_all_tasks(admin_client)
    users, type_ids = _get_ids(admin_client)

    # Auto-placed top-level task (no start_date)
    r1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Auto Top",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "duration_days": 3,
        },
    )
    assert r1.status_code in (200, 201), r1.text
    auto_top = r1.json()["task"]
    assert auto_top["start_date"]
    assert date.fromisoformat(auto_top["start_date"]).weekday() < 5

    # Group with 3 working days (2028-06-05..2028-06-07)
    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Small Group",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 3,
            "row_index": 1,
        },
    ).json()["task"]

    # Auto-placed child that fits
    c1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Auto Child",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "duration_days": 2,
        },
    )
    assert c1.status_code in (200, 201), c1.text
    assert c1.json()["task"]["start_date"] == "2028-06-05"

    # Auto-placed child longer than parent -> 409 OUTSIDE_PARENT
    c_too_long = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Too Long Child",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "duration_days": 5,
        },
    )
    assert_error_code(c_too_long, "OUTSIDE_PARENT", 409)


def test_board_move_resize_group_shift_and_rollback(admin_client: TestClient):
    _clear_all_tasks(admin_client)
    users, type_ids = _get_ids(admin_client)

    # Clear holidays for predictable calendar math in Dec 2026
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    # Group: Mon 2026-12-14, 5 working days -> ends Fri 2026-12-18
    group = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Group A",
            "owner_id": users["admin"],
            "start_date": "2026-12-14",
            "duration_days": 5,
            "row_index": 0,
        },
    ).json()["task"]

    # Child: Tue 2026-12-15, 2 working days -> ends Wed 2026-12-16
    child = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": group["id"],
            "name": "Child 1",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2026-12-15",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]

    # Temp task on row 1: Mon 2026-12-14, 3 working days -> ends Wed 2026-12-16
    t1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Temp 1",
            "type_id": type_ids[1],
            "owner_id": users["member_b"],
            "start_date": "2026-12-14",
            "duration_days": 3,
            "row_index": 1,
        },
    ).json()["task"]

    # Temp task 2 on row 1: Thu 2026-12-17, 2 working days -> ends Fri 2026-12-18 (VALID adjacent!)
    t2_r = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Temp 2",
            "type_id": type_ids[2],
            "owner_id": users["member_c"],
            "start_date": "2026-12-17",
            "duration_days": 2,
            "row_index": 1,
        },
    )
    assert t2_r.status_code in (200, 201), t2_r.text
    t2 = t2_r.json()["task"]

    # Move Temp 2 to start on 2026-12-16 (same day Temp 1 ends) -> 409 TASK_OVERLAP + rollback
    overlap_r = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t2["id"],
            "mode": "move",
            "start_date": "2026-12-16",
            "duration_days": 2,
            "row_index": 1,
        },
    )
    assert_error_code(overlap_r, "TASK_OVERLAP", 409)
    # Verify rollback: t2 still starts 2026-12-17
    board_after = {t["id"]: t for t in admin_client.get("/api/board").json()["tasks"]}
    assert board_after[t2["id"]]["start_date"] == "2026-12-17"

    # Resize right on Temp 2 (duration 2 -> 4)
    rr = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t2["id"],
            "mode": "resize_right",
            "start_date": "2026-12-17",
            "duration_days": 4,
            "row_index": 1,
        },
    )
    assert rr.status_code == 200, rr.text
    tasks_by_id = {t["id"]: t for t in rr.json()["tasks"]}
    assert tasks_by_id[t2["id"]]["duration_days"] == 4

    # Resize left on Temp 1 (2026-12-14 -> 2026-12-11 Fri, duration 4 -> ends 2026-12-16)
    rl = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t1["id"],
            "mode": "resize_left",
            "start_date": "2026-12-11",
            "duration_days": 4,
            "row_index": 1,
        },
    )
    assert rl.status_code == 200, rl.text
    tasks_by_id = {t["id"]: t for t in rl.json()["tasks"]}
    assert tasks_by_id[t1["id"]]["start_date"] == "2026-12-11"
    assert tasks_by_id[t1["id"]]["duration_days"] == 4

    # Try moving child outside parent -> 409 OUTSIDE_PARENT + rollback
    out_child = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": child["id"],
            "mode": "move",
            "start_date": "2026-12-18",
            "duration_days": 2,
            "lane_index": 0,
        },
    )
    assert_error_code(out_child, "OUTSIDE_PARENT", 409)
    board_after = {t["id"]: t for t in admin_client.get("/api/board").json()["tasks"]}
    assert board_after[child["id"]]["start_date"] == "2026-12-15"

    # Shrinking parent right edge past child (dur 5 -> 2, ends 12/15 < child end 12/16) -> 409 OUTSIDE_PARENT
    shrink_p = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": group["id"],
            "mode": "resize_right",
            "start_date": "2026-12-14",
            "duration_days": 2,
            "row_index": 0,
        },
    )
    assert_error_code(shrink_p, "OUTSIDE_PARENT", 409)

    # Move group forward by +2 working days (Mon 12/14 -> Wed 12/16):
    # child MUST shift +2 working days (Tue 12/15 -> Thu 12/17)
    move_g = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": group["id"],
            "mode": "move",
            "start_date": "2026-12-16",
            "duration_days": 5,
            "row_index": 0,
        },
    )
    assert move_g.status_code == 200, move_g.text
    tasks_by_id = {t["id"]: t for t in move_g.json()["tasks"]}
    assert tasks_by_id[group["id"]]["start_date"] == "2026-12-16"
    assert tasks_by_id[child["id"]]["start_date"] == "2026-12-17"

    # PATCH group start_date with shift_children=True shifts child as well
    # (+3 working days: Wed 12/16 -> Mon 12/21)
    patch_g = admin_client.patch(
        f"/api/tasks/{group['id']}",
        json={"start_date": "2026-12-21", "shift_children": True},
    )
    assert patch_g.status_code == 200, patch_g.text
    tasks_by_id = {t["id"]: t for t in patch_g.json()["tasks"]}
    assert tasks_by_id[group["id"]]["start_date"] == "2026-12-21"
    assert tasks_by_id[child["id"]]["start_date"] == "2026-12-22"


# ---------------------------------------------------------------------------
# Snapshots (Push, List, Get, By-Date, Immutability)
# ---------------------------------------------------------------------------


def test_snapshots_push_list_by_date_and_immutability(admin_client: TestClient):
    # Initial seeded snapshot exists
    list_r = admin_client.get("/api/snapshots")
    assert list_r.status_code == 200
    initial_snaps = list_r.json()["snapshots"]
    assert len(initial_snaps) >= 1

    # Push a new snapshot
    push1 = admin_client.post("/api/snapshots", json={"memo": "Sprint 1 freeze"})
    assert push1.status_code in (200, 201), push1.text
    snap1_meta = push1.json()["snapshot"]
    assert snap1_meta["memo"] == "Sprint 1 freeze"
    assert snap1_meta["version"] == snap1_meta["id"]

    # Fetch full payload of snap1
    snap1_full = admin_client.get(f"/api/snapshots/{snap1_meta['id']}").json()["snapshot"]
    saved_tasks = snap1_full["payload"]["tasks"]
    saved_holidays = list(snap1_full["payload"]["holidays"])
    saved_users = snap1_full["payload"]["users"]
    assert len(saved_tasks) > 0
    assert all("password_hash" not in u for u in saved_users)

    # Mutate board, users, AND holidays AFTER snap1
    users, type_ids = _get_ids(admin_client)
    add_r = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Post-Snapshot Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-07-03",
            "duration_days": 2,
        },
    )
    assert add_r.status_code in (200, 201)
    assert admin_client.put("/api/holidays", json={"holidays": ["2028-08-11"]}).status_code == 200
    assert admin_client.patch("/api/users/me/color", json={"color": "#00ff00"}).status_code == 200

    # Push a second snapshot on the same day
    push2 = admin_client.post("/api/snapshots", json={"memo": "Sprint 1 updated"})
    assert push2.status_code in (200, 201)
    snap2_meta = push2.json()["snapshot"]
    assert snap2_meta["id"] > snap1_meta["id"]

    # List is newest first
    snaps = admin_client.get("/api/snapshots").json()["snapshots"]
    ids = [s["id"] for s in snaps]
    assert ids == sorted(ids, reverse=True)
    assert ids[0] == snap2_meta["id"]

    # Verify snap1 payload is completely immutable!
    snap1_again = admin_client.get(f"/api/snapshots/{snap1_meta['id']}").json()["snapshot"]
    assert snap1_again["payload"]["tasks"] == saved_tasks
    assert snap1_again["payload"]["holidays"] == saved_holidays
    assert snap1_again["payload"]["users"] == saved_users

    # by-date returns latest snapshot <= requested date (tie-break newest id)
    by_today = admin_client.get(f"/api/snapshots/by-date?date={snap2_meta['snapshot_date']}")
    assert by_today.status_code == 200
    assert by_today.json()["snapshot"]["id"] == snap2_meta["id"]

    # by-date for future date also returns latest snapshot
    by_future = admin_client.get("/api/snapshots/by-date?date=2099-12-31")
    assert by_future.status_code == 200
    assert by_future.json()["snapshot"]["id"] == snap2_meta["id"]

    # by-date for initial seeded snapshot's date (5 days earlier) returns initial snapshot, NOT today's
    oldest_snap = snaps[-1]
    if oldest_snap["snapshot_date"] < snap1_meta["snapshot_date"]:
        by_old = admin_client.get(f"/api/snapshots/by-date?date={oldest_snap['snapshot_date']}")
        assert by_old.status_code == 200
        assert by_old.json()["snapshot"]["id"] == oldest_snap["id"]

    # by-date earlier than all snapshots -> 404 SNAPSHOT_NOT_FOUND_FOR_DATE
    too_early = admin_client.get("/api/snapshots/by-date?date=2000-01-01")
    assert_error_code(too_early, "SNAPSHOT_NOT_FOUND_FOR_DATE", 404)

    # Invalid date format -> 400 INVALID_DATE
    bad_date = admin_client.get("/api/snapshots/by-date?date=not-a-date")
    assert_error_code(bad_date, "INVALID_DATE", (400, 422))


# ---------------------------------------------------------------------------
# Admin CRUD: Users, Task Types, Holidays (including live external file edits)
# ---------------------------------------------------------------------------


def test_admin_users_crud_and_guards(app):
    with TestClient(app) as admin_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        users_list = admin_c.get("/api/users").json()["users"]
        admin_user = next(u for u in users_list if u["username"] == "admin")

        # Cannot delete self
        del_self = admin_c.delete(f"/api/users/{admin_user['id']}")
        assert_error_code(del_self, "CANNOT_DELETE_SELF", 400)

        # Cannot demote last admin
        demote = admin_c.patch(f"/api/users/{admin_user['id']}", json={"role": "user"})
        assert_error_code(demote, "LAST_ADMIN", 400)

        # Create a new user
        create_r = admin_c.post(
            "/api/users",
            json={
                "username": "temp_user",
                "display_name": "Temp User",
                "password": "secret-pw-1",
                "role": "user",
                "color": "#ff9900",
            },
        )
        assert create_r.status_code in (200, 201), create_r.text
        new_u = create_r.json()["user"]
        assert "password_hash" not in new_u

        # Duplicate username rejected
        dup_r = admin_c.post(
            "/api/users",
            json={
                "username": "temp_user",
                "display_name": "Dup",
                "password": "secret-pw-1",
                "role": "user",
                "color": "#ff9900",
            },
        )
        assert_error_code(dup_r, "USER_EXISTS", (400, 409))

        # Assign a task to temp_user -> deleting temp_user fails with 409 USER_HAS_TASKS
        type_id = admin_c.get("/api/task-types").json()["task_types"][0]["id"]
        t_r = admin_c.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Owned Task",
                "type_id": type_id,
                "owner_id": new_u["id"],
                "start_date": "2028-09-04",
                "duration_days": 2,
            },
        )
        assert t_r.status_code in (200, 201)
        owned_task_id = t_r.json()["task"]["id"]

        del_busy = admin_c.delete(f"/api/users/{new_u['id']}")
        assert_error_code(del_busy, "USER_HAS_TASKS", 409)

        # Log in as temp_user in another client
        with TestClient(app) as temp_c:
            assert (
                temp_c.post(
                    "/api/auth/login", json={"username": "temp_user", "password": "secret-pw-1"}
                ).status_code
                == 200
            )
            assert temp_c.get("/api/auth/me").status_code == 200

            # Delete task, then delete temp_user -> succeeds and invalidates temp_user session
            assert admin_c.delete(f"/api/tasks/{owned_task_id}").status_code == 200
            del_ok = admin_c.delete(f"/api/users/{new_u['id']}")
            assert del_ok.status_code == 200
            assert del_ok.json() == {"ok": True}

            assert_error_code(temp_c.get("/api/auth/me"), "AUTH_REQUIRED", 401)


def test_admin_task_types_crud_and_in_use_guard(admin_client: TestClient):
    # Create new type
    create_r = admin_client.post(
        "/api/task-types",
        json={
            "name": "Review",
            "names": {"ja": "レビュー", "zh": "评审", "xx": "?"},
            "color": "#f472b6",
            "sort_order": 10,
        },
    )
    assert create_r.status_code in (200, 201), create_r.text
    tt = create_r.json()["task_type"]
    assert tt["name"] == "Review"
    assert tt["names"] == {"ja": "レビュー", "zh": "评审"}  # unknown languages are dropped
    assert "name_ja" not in tt

    # Update type: a field that is not sent keeps its value
    upd_r = admin_client.patch(
        f"/api/task-types/{tt['id']}", json={"color": "#ec4899", "names": {"zh": "代码评审"}}
    )
    assert upd_r.status_code == 200
    assert upd_r.json()["task_type"]["color"] == "#ec4899"
    assert upd_r.json()["task_type"]["name"] == "Review"
    assert upd_r.json()["task_type"]["names"] == {"zh": "代码评审"}

    # An empty name is refused; a name alone is enough
    assert admin_client.patch(f"/api/task-types/{tt['id']}", json={"name": "  "}).status_code == 400
    assert admin_client.post("/api/task-types", json={"color": "#111111"}).status_code == 400
    plain = admin_client.post("/api/task-types", json={"name": "Ops", "color": "#111111"})
    assert plain.json()["task_type"]["names"] == {}
    assert admin_client.delete(f"/api/task-types/{plain.json()['task_type']['id']}").status_code == 200

    # Clients written for the old Japanese / Chinese pair still work
    legacy = admin_client.post(
        "/api/task-types", json={"name_ja": "設計", "name_zh": "设计", "color": "#222222"}
    )
    legacy_tt = legacy.json()["task_type"]
    assert legacy_tt["name"] == "設計"
    assert legacy_tt["names"] == {"ja": "設計", "zh": "设计"}
    assert admin_client.delete(f"/api/task-types/{legacy_tt['id']}").status_code == 200

    # ... and renaming through `name_ja` renames the type, not just its Japanese label
    legacy2 = admin_client.post(
        "/api/task-types", json={"name_ja": "同名", "name_zh": "同名", "color": "#222222"}
    )
    legacy2_id = legacy2.json()["task_type"]["id"]
    renamed = admin_client.patch(f"/api/task-types/{legacy2_id}", json={"name_ja": "新名"}).json()[
        "task_type"
    ]
    assert renamed["name"] == "新名"
    assert admin_client.delete(f"/api/task-types/{legacy2_id}").status_code == 200

    # The built-in types carry a name for each interface language
    seeded = admin_client.get("/api/task-types").json()["task_types"][0]
    assert seeded["names"] == {"ja": "調査", "zh": "调查", "en": "Research"}

    # Renaming carries along the translation that only repeated the old name (here: ja), so a
    # Japanese viewer sees the new name too; a real translation (zh, en) is left alone.
    renamed_seed = admin_client.patch(
        f"/api/task-types/{seeded['id']}", json={"name": "リサーチ", "names": seeded["names"]}
    ).json()["task_type"]
    assert renamed_seed["names"] == {"ja": "リサーチ", "zh": "调查", "en": "Research"}

    # Over-long names are refused, not cut
    too_long = admin_client.patch(f"/api/task-types/{seeded['id']}", json={"names": {"en": "x" * 41}})
    assert too_long.status_code == 400

    # Attach to a task -> delete rejected with 409 TYPE_IN_USE
    users, _ = _get_ids(admin_client)
    task = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Review Task",
            "type_id": tt["id"],
            "owner_id": users["admin"],
            "start_date": "2028-10-02",
            "duration_days": 1,
        },
    ).json()["task"]

    del_used = admin_client.delete(f"/api/task-types/{tt['id']}")
    assert_error_code(del_used, "TYPE_IN_USE", 409)

    # Remove task -> delete succeeds
    assert admin_client.delete(f"/api/tasks/{task['id']}").status_code == 200
    del_ok = admin_client.delete(f"/api/task-types/{tt['id']}")
    assert del_ok.status_code == 200
    assert del_ok.json() == {"ok": True}


def test_holidays_api_and_live_external_file_edits(admin_client: TestClient, data_dir: Path):
    holidays_file = data_dir / "holidays.json"
    assert holidays_file.exists()

    # Invalid holiday format rejected
    bad = admin_client.put("/api/holidays", json={"holidays": ["2027-99-99"]})
    assert_error_code(bad, "INVALID_HOLIDAYS", (400, 422))

    # Valid update sorts & deduplicates and writes back to holidays.json
    put_r = admin_client.put(
        "/api/holidays",
        json={"holidays": ["2028-05-05", "2028-05-03", "2028-05-03"]},
    )
    assert put_r.status_code == 200
    assert put_r.json()["holidays"] == ["2028-05-03", "2028-05-05"]
    assert json.loads(holidays_file.read_text(encoding="utf-8")) == ["2028-05-03", "2028-05-05"]

    # Create a task on 2028-06-05 (Monday)
    users, type_ids = _get_ids(admin_client)
    task_r = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Before External Holiday Edit",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 2,
        },
    )
    assert task_r.status_code in (200, 201)

    # Externally edit holidays.json (including adding 2028-06-05 where an existing task starts!)
    external_holidays = ["2028-06-05", "2028-11-23"]
    holidays_file.write_text(json.dumps(external_holidays), encoding="utf-8")

    # Live read takes effect immediately without restart
    assert admin_client.get("/api/holidays").json()["holidays"] == external_holidays
    board_r = admin_client.get("/api/board")
    assert board_r.status_code == 200
    assert board_r.json()["holidays"] == external_holidays

    # Creating a NEW task on the externally added holiday 2028-11-23 is rejected as NON_WORKING_DAY
    blocked = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "On External Holiday",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-11-23",
            "duration_days": 1,
        },
    )
    assert_error_code(blocked, "NON_WORKING_DAY", (400, 422))

    # And creating another task elsewhere still works without crashing on the pre-existing task
    other = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Still Works",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-11-24",
            "duration_days": 1,
        },
    )
    assert other.status_code in (200, 201), other.text
