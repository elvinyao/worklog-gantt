"""First-run setup wizard, password strength floor and forced password change (BACKLOG O-01 / O-02 / O-04)."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from tests.conftest import _fresh_app, assert_error_code

GOOD_PASSWORD = "first-run-pw-1"


@pytest.fixture()
def fresh_client(data_dir: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    """App on an empty DATA_DIR with no ADMIN_PASSWORD: the state of a brand-new install."""
    monkeypatch.delenv("ADMIN_PASSWORD", raising=False)
    monkeypatch.delenv("SEED_DEMO_DATA", raising=False)
    with TestClient(_fresh_app()) as tc:
        yield tc


def _setup(tc: TestClient, **over):
    body = {"username": "owner", "display_name": "Owner", "password": GOOD_PASSWORD, **over}
    return tc.post("/api/setup", json=body)


def test_fresh_install_has_no_accounts_and_no_default_password(fresh_client: TestClient):
    assert fresh_client.get("/api/setup/status").json()["setup_required"] is True
    for username, password in (("admin", "admin123"), ("member_a", "user123"), ("admin", "")):
        resp = fresh_client.post("/api/auth/login", json={"username": username, "password": password})
        assert_error_code(resp, "INVALID_CREDENTIALS", 401)
    assert_error_code(fresh_client.get("/api/board"), "AUTH_REQUIRED", 401)


def test_setup_creates_admin_signs_in_and_can_run_only_once(fresh_client: TestClient):
    resp = _setup(fresh_client)
    assert resp.status_code == 200, resp.text
    user = resp.json()["user"]
    assert (user["username"], user["display_name"], user["role"]) == ("owner", "Owner", "admin")
    assert user["must_change_password"] is False

    # The wizard leaves the browser signed in, on an empty board that is ready for a first task.
    board = fresh_client.get("/api/board").json()
    assert board["tasks"] == []
    assert [u["username"] for u in board["users"]] == ["owner"]
    assert len(board["task_types"]) == 4
    assert fresh_client.get("/api/setup/status").json()["setup_required"] is False

    with TestClient(fresh_client.app) as other:
        again = _setup(other, username="intruder")
        assert_error_code(again, "SETUP_ALREADY_DONE", 409)
        assert_error_code(
            other.post("/api/auth/login", json={"username": "intruder", "password": GOOD_PASSWORD}),
            "INVALID_CREDENTIALS",
            401,
        )
        ok = other.post("/api/auth/login", json={"username": "owner", "password": GOOD_PASSWORD})
        assert ok.status_code == 200


def test_setup_rejects_weak_passwords_and_bad_usernames_without_creating_anything(fresh_client: TestClient):
    for password in ("", "short", "aaaaaaaa", "abababab", "owner", "OWNER"):
        assert _setup(fresh_client, password=password).status_code == 400
    assert_error_code(_setup(fresh_client, password="short"), "WEAK_PASSWORD", 400)
    for username in ("", "   ", "has space", "a" * 33, "-lead", "x/y"):
        assert_error_code(_setup(fresh_client, username=username), "INVALID_INPUT", 400)
    assert fresh_client.get("/api/setup/status").json()["setup_required"] is True


def test_setup_demo_board_members_have_no_known_password(fresh_client: TestClient):
    assert _setup(fresh_client, seed_demo=True).status_code == 200
    board = fresh_client.get("/api/board").json()
    assert {"member_a", "member_b", "member_c"} <= {u["username"] for u in board["users"]}
    assert len(board["tasks"]) > 0
    with TestClient(fresh_client.app) as other:
        for password in ("user123", "", "admin123", GOOD_PASSWORD):
            resp = other.post("/api/auth/login", json={"username": "member_a", "password": password})
            assert_error_code(resp, "INVALID_CREDENTIALS", 401)


def test_admin_password_env_skips_the_wizard(admin_client: TestClient):
    assert admin_client.get("/api/setup/status").json()["setup_required"] is False
    assert_error_code(_setup(admin_client), "SETUP_ALREADY_DONE", 409)


def test_admin_password_env_without_demo_flag_creates_only_the_admin(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("ADMIN_PASSWORD", "unattended-pw-9")
    monkeypatch.delenv("SEED_DEMO_DATA", raising=False)
    with TestClient(_fresh_app()) as tc:
        assert tc.get("/api/setup/status").json()["setup_required"] is False
        login = tc.post("/api/auth/login", json={"username": "admin", "password": "unattended-pw-9"})
        assert login.status_code == 200
        board = tc.get("/api/board").json()
        assert [u["username"] for u in board["users"]] == ["admin"]
        assert board["tasks"] == []


def test_password_floor_applies_to_user_creation_reset_and_self_change(
    admin_client: TestClient, user_client: TestClient
):
    weak = admin_client.post(
        "/api/users",
        json={"username": "newbie", "display_name": "Newbie", "password": "1234567", "role": "user"},
    )
    assert_error_code(weak, "WEAK_PASSWORD", 400)
    same_as_name = admin_client.post(
        "/api/users",
        json={"username": "longusername", "display_name": "L", "password": "LongUserName", "role": "user"},
    )
    assert_error_code(same_as_name, "WEAK_PASSWORD", 400)

    users = {u["username"]: u["id"] for u in admin_client.get("/api/users").json()["users"]}
    assert "newbie" not in users
    reset = admin_client.patch(f"/api/users/{users['member_b']}", json={"password": "tiny"})
    assert_error_code(reset, "WEAK_PASSWORD", 400)

    for new_password in ("tiny", "user123"):
        resp = user_client.patch(
            "/api/users/me/password",
            json={"current_password": "user123", "new_password": new_password},
        )
        assert_error_code(resp, "WEAK_PASSWORD", 400)
    # The old password still works after the rejected attempts.
    with TestClient(user_client.app) as again:
        ok = again.post("/api/auth/login", json={"username": "member_a", "password": "user123"})
        assert ok.status_code == 200


def test_account_created_by_admin_must_change_password_before_doing_anything(admin_client: TestClient):
    created = admin_client.post(
        "/api/users",
        json={"username": "newbie", "display_name": "Newbie", "password": "handed-out-1", "role": "user"},
    )
    assert created.status_code in (200, 201), created.text

    with TestClient(admin_client.app) as tc:
        login = tc.post("/api/auth/login", json={"username": "newbie", "password": "handed-out-1"})
        assert login.status_code == 200
        assert login.json()["user"]["must_change_password"] is True
        assert tc.get("/api/auth/me").json()["user"]["must_change_password"] is True

        for resp in (
            tc.get("/api/board"),
            tc.get("/api/users"),
            tc.get("/api/snapshots"),
            tc.patch("/api/users/me/color", json={"color": "#123456"}),
            tc.patch("/api/tasks/whatever", json={"note": "x"}),
        ):
            assert_error_code(resp, "PASSWORD_CHANGE_REQUIRED", 403)

        # Re-using the handed-out password does not count as changing it.
        same = tc.patch(
            "/api/users/me/password",
            json={"current_password": "handed-out-1", "new_password": "handed-out-1"},
        )
        assert_error_code(same, "WEAK_PASSWORD", 400)
        assert_error_code(tc.get("/api/board"), "PASSWORD_CHANGE_REQUIRED", 403)

        changed = tc.patch(
            "/api/users/me/password",
            json={"current_password": "handed-out-1", "new_password": "my-own-secret-2"},
        )
        assert changed.status_code == 200, changed.text
        assert tc.get("/api/auth/me").json()["user"]["must_change_password"] is False
        assert tc.get("/api/board").status_code == 200


def test_admin_reset_forces_change_for_others_but_not_for_the_admin_themself(admin_client: TestClient):
    users = {u["username"]: u["id"] for u in admin_client.get("/api/users").json()["users"]}

    assert (
        admin_client.patch(
            f"/api/users/{users['member_b']}", json={"password": "reset-by-admin-3"}
        ).status_code
        == 200
    )
    with TestClient(admin_client.app) as tc:
        login = tc.post("/api/auth/login", json={"username": "member_b", "password": "reset-by-admin-3"})
        assert login.json()["user"]["must_change_password"] is True
        assert_error_code(tc.get("/api/board"), "PASSWORD_CHANGE_REQUIRED", 403)

    assert (
        admin_client.patch(f"/api/users/{users['admin']}", json={"password": "admin-own-new-4"}).status_code
        == 200
    )
    assert admin_client.get("/api/auth/me").json()["user"]["must_change_password"] is False
    assert admin_client.get("/api/board").status_code == 200


def test_existing_database_without_new_column_is_migrated_with_nobody_forced(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
):
    """A pre-existing install (users table without must_change_password) keeps working after upgrade."""
    import sqlite3

    with TestClient(_fresh_app()) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )

    db = sqlite3.connect(data_dir / "wbs.db")
    db.execute("ALTER TABLE users DROP COLUMN must_change_password")
    db.commit()
    db.close()

    # Upgrading must not depend on the env password still being present.
    monkeypatch.delenv("ADMIN_PASSWORD", raising=False)
    with TestClient(_fresh_app()) as tc:
        assert tc.get("/api/setup/status").json()["setup_required"] is False
        login = tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
        assert login.status_code == 200
        assert login.json()["user"]["must_change_password"] is False
        member = tc.post("/api/auth/login", json={"username": "member_a", "password": "user123"})
        assert member.json()["user"]["must_change_password"] is False
        assert tc.get("/api/board").status_code == 200
