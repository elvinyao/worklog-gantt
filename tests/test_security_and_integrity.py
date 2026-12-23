"""Regression tests for security hardening, concurrency, backup hygiene, and data integrity."""

from __future__ import annotations

import concurrent.futures
import email.message
import json
import sqlite3
import urllib.error
import urllib.request
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def test_sqlite_backups_scrub_active_sessions(admin_client: TestClient, data_dir: Path, tmp_path: Path):
    from backend.core.db import get_db_path

    # Live DB must contain at least one active session (from admin_client login)
    live_conn = sqlite3.connect(str(get_db_path()))
    try:
        live_sessions = live_conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    finally:
        live_conn.close()
    assert live_sessions >= 1

    # 1. Downloaded /api/backup/db must have 0 rows in sessions while preserving users/tasks
    dl = admin_client.get("/api/backup/db")
    assert dl.status_code == 200
    dl_db = tmp_path / "downloaded.db"
    dl_db.write_bytes(dl.content)
    dl_conn = sqlite3.connect(str(dl_db))
    try:
        assert dl_conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
        assert dl_conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] >= 1
        assert dl_conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] >= 1
    finally:
        dl_conn.close()

    # 2. Rolling backup .db must also have 0 rows in sessions
    run_res = admin_client.post("/api/backup/run")
    assert run_res.status_code == 200
    db_file = data_dir / "backups" / run_res.json()["backup"]["filename"]
    assert db_file.exists()
    roll_conn = sqlite3.connect(str(db_file))
    try:
        assert roll_conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
        assert roll_conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] >= 1
    finally:
        roll_conn.close()


def test_prune_rolling_backups_cleans_old_pre_restore_pairs(admin_client: TestClient, data_dir: Path):
    from backend.services.backup import prune_rolling_backups

    backups_dir = data_dir / "backups"
    backups_dir.mkdir(parents=True, exist_ok=True)

    # Create 8 old pre-restore pairs (older than 7-day retention) + 1 fresh pair
    for idx in range(1, 9):
        stem = f"pre-restore-2026010{idx}-120000-abcdef0{idx}"
        (backups_dir / f"{stem}.db").write_bytes(b"db")
        (backups_dir / f"{stem}-holidays.json").write_text("{}", encoding="utf-8")

    fresh_stem = "pre-restore-20261222-120000-fedcba99"
    (backups_dir / f"{fresh_stem}.db").write_bytes(b"db")
    (backups_dir / f"{fresh_stem}-holidays.json").write_text("{}", encoding="utf-8")

    pruned = prune_rolling_backups(reference_date=date(2026, 12, 23))
    # 9 total pairs -> 5 newest kept (fresh + 08, 07, 06, 05), oldest 4 pairs (8 files) pruned
    assert len(pruned) == 8
    remaining = sorted(p.name for p in backups_dir.glob("pre-restore-*"))
    assert len(remaining) == 10
    assert f"{fresh_stem}.db" in remaining
    assert "pre-restore-20260101-120000-abcdef01.db" not in remaining
    assert "pre-restore-20260105-120000-abcdef05.db" in remaining


def test_upload_size_limits_return_413_payload_too_large(
    admin_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    import backend.api.admin as admin_api
    import backend.api.backup as backup_api

    monkeypatch.setattr(backup_api, "MAX_DB_UPLOAD_BYTES", 64)
    monkeypatch.setattr(backup_api, "MAX_JSON_UPLOAD_BYTES", 64)
    monkeypatch.setattr(admin_api, "MAX_CSV_UPLOAD_BYTES", 64)

    big_bytes = b"X" * 128

    r_db = admin_client.post(
        "/api/backup/restore/db",
        files={"file": ("huge.db", big_bytes, "application/octet-stream")},
    )
    assert_error_code(r_db, "PAYLOAD_TOO_LARGE", 413)

    r_json = admin_client.post(
        "/api/backup/restore/json",
        content=b'{"pad":"' + big_bytes + b'"}',
        headers={"Content-Type": "application/json"},
    )
    assert_error_code(r_json, "PAYLOAD_TOO_LARGE", 413)

    r_csv_mp = admin_client.post(
        "/api/holidays/import-csv",
        files={"file": ("huge.csv", big_bytes, "text/csv")},
    )
    assert_error_code(r_csv_mp, "PAYLOAD_TOO_LARGE", 413)

    r_csv_json = admin_client.post(
        "/api/holidays/import-csv",
        content=b'{"csv_text":"' + big_bytes + b'"}',
        headers={"Content-Type": "application/json"},
    )
    assert_error_code(r_csv_json, "PAYLOAD_TOO_LARGE", 413)


def test_trust_proxy_headers_blocks_xff_spoofing_by_default(
    admin_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    # Default TRUST_PROXY_HEADERS=false -> spoofed X-Forwarded-For must NOT be logged
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "false")
    t1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Spoof Attempt",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 1,
        },
        headers={"X-Forwarded-For": "203.0.113.99"},
    ).json()["task"]

    logs = admin_client.get("/api/admin/audit-logs?limit=10").json()["logs"]
    l1 = next(lg for lg in logs if lg["target_id"] == t1["id"])
    assert l1["ip_address"] != "203.0.113.99"

    # Opt-in TRUST_PROXY_HEADERS=true -> first hop from X-Forwarded-For is recorded
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "true")
    t2 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Trusted Proxy",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-15",
            "duration_days": 1,
        },
        headers={"X-Forwarded-For": "203.0.113.99, 10.0.0.1"},
    ).json()["task"]

    logs2 = admin_client.get("/api/admin/audit-logs?limit=10").json()["logs"]
    l2 = next(lg for lg in logs2 if lg["target_id"] == t2["id"])
    assert l2["ip_address"] == "203.0.113.99"


def test_login_rate_limiting_and_reset_on_success(client: TestClient):
    # 5 bad logins, then 1 good login -> clears failure counter
    for _ in range(5):
        r = client.post("/api/auth/login", json={"username": "member_a", "password": "wrong"})
        assert_error_code(r, "INVALID_CREDENTIALS", 401)

    ok = client.post("/api/auth/login", json={"username": "member_a", "password": "user123"})
    assert ok.status_code == 200
    client.post("/api/auth/logout")

    # Now exhaust the 10-attempt window -> 11th attempt must be 429 RATE_LIMITED
    for _ in range(10):
        r = client.post("/api/auth/login", json={"username": "member_a", "password": "wrong"})
        assert_error_code(r, "INVALID_CREDENTIALS", 401)

    blocked = client.post("/api/auth/login", json={"username": "member_a", "password": "user123"})
    assert_error_code(blocked, "RATE_LIMITED", 429)

    # Another account is still able to authenticate
    other = client.post("/api/auth/login", json={"username": "member_b", "password": "user123"})
    assert other.status_code == 200


def test_session_revocation_on_password_change_and_admin_updates(app):
    with TestClient(app) as admin_tc, TestClient(app) as sess1, TestClient(app) as sess2:
        assert (
            admin_tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            sess1.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )
        assert (
            sess2.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        # Own password change keeps current session alive and revokes sibling sessions
        res = sess1.patch(
            "/api/users/me/password",
            json={"current_password": "user123", "new_password": "newpass123"},
        )
        assert res.status_code == 200
        assert sess1.get("/api/auth/me").status_code == 200
        assert_error_code(sess2.get("/api/auth/me"), "AUTH_REQUIRED", 401)

        users = admin_tc.get("/api/users").json()["users"]
        member_id = next(u["id"] for u in users if u["username"] == "member_a")

        # Admin password reset revokes all target user sessions
        reset_res = admin_tc.patch(f"/api/users/{member_id}", json={"password": "resetpass123"})
        assert reset_res.status_code == 200
        assert_error_code(sess1.get("/api/auth/me"), "AUTH_REQUIRED", 401)

        # Re-login and verify role change also revokes target user sessions
        assert (
            sess2.post(
                "/api/auth/login", json={"username": "member_a", "password": "resetpass123"}
            ).status_code
            == 200
        )
        assert sess2.get("/api/auth/me").status_code == 200
        role_res = admin_tc.patch(f"/api/users/{member_id}", json={"role": "admin"})
        assert role_res.status_code == 200
        assert_error_code(sess2.get("/api/auth/me"), "AUTH_REQUIRED", 401)


def test_http_security_headers_and_csp(client: TestClient):
    for path in ("/", "/api/health"):
        resp = client.get(path)
        assert resp.status_code == 200
        assert resp.headers.get("x-content-type-options") == "nosniff"
        assert resp.headers.get("x-frame-options") == "DENY"
        assert resp.headers.get("referrer-policy") == "same-origin"
        csp = resp.headers.get("content-security-policy", "")
        assert "default-src 'self'" in csp
        assert "script-src 'self'" in csp
        assert "frame-ancestors 'none'" in csp


def test_mattermost_ssrf_blocking_no_redirect_and_ical_size_limit(
    admin_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    import backend.domain.holidays as holidays_mod
    from backend.services.notifiers.mattermost import (
        MattermostWebhookNotifier,
        _NoRedirectHandler,
        _validate_webhook_target,
    )

    notifier = MattermostWebhookNotifier()
    channel_id = admin_client.get("/api/notifications/channels").json()["channels"][0]["id"]
    monkeypatch.setenv("ALLOW_PRIVATE_WEBHOOKS", "false")

    for bad_url in (
        "http://127.0.0.1:8000/hooks/abc",
        "http://localhost/hooks/abc",
        "http://sub.localhost/hooks/abc",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/hooks/abc",
        "http://0.0.0.0/hooks/abc",
    ):
        ok, _ = _validate_webhook_target(bad_url, resolve_dns=False)
        assert not ok, f"Expected SSRF block for {bad_url}"
        resp = admin_client.put(
            f"/api/notifications/channels/{channel_id}",
            json={"config": {"webhook_url": bad_url}},
        )
        assert_error_code(resp, "INVALID_NOTIFICATION_CONFIG", 400)

    # DNS rebinding to loopback must also be blocked when resolve_dns=True
    monkeypatch.setattr(
        "socket.getaddrinfo",
        lambda host, port: [(2, 1, 6, "", ("127.0.0.1", port))],
    )
    ok_dns, reason_dns = _validate_webhook_target("https://hooks.example.com/abc", resolve_dns=True)
    assert not ok_dns
    assert "127.0.0.1" in reason_dns

    # Explicit opt-in allows private/loopback webhook URLs for local dev/LAN setups
    monkeypatch.setenv("ALLOW_PRIVATE_WEBHOOKS", "true")
    ok_opt, _ = _validate_webhook_target("http://127.0.0.1:8065/hooks/dev", resolve_dns=False)
    assert ok_opt

    # _NoRedirectHandler must reject 302 redirects
    handler = _NoRedirectHandler()
    req = urllib.request.Request("https://hooks.example.com/abc", method="POST")
    with pytest.raises(urllib.error.HTTPError) as exc_info:
        handler.redirect_request(req, None, 302, "Found", email.message.Message(), "http://169.254.169.254/")  # type: ignore[arg-type]
    assert exc_info.value.code == 302

    # Upstream error bodies must not be echoed verbatim in send() failure messages
    def _fake_http_err(_req, timeout=10):
        raise urllib.error.HTTPError(
            "https://hooks.example.com/abc", 500, "Internal Server Error", email.message.Message(), None
        )

    monkeypatch.setenv("ALLOW_PRIVATE_WEBHOOKS", "false")
    monkeypatch.setattr(urllib.request, "urlopen", _fake_http_err)
    ok_send, err_send = notifier.send("hi", {"webhook_url": "https://hooks.example.com/abc"})
    assert not ok_send
    assert err_send.startswith("HTTP 500:")

    # Google iCal sync must enforce MAX_ICAL_BYTES bound
    monkeypatch.setattr(holidays_mod, "MAX_ICAL_BYTES", 128)

    class _HugeResp:
        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def read(self, n: int = -1) -> bytes:
            return b"A" * (n if n > 0 else 512)

    monkeypatch.setattr(urllib.request, "urlopen", lambda _req, timeout=10: _HugeResp())
    sync_res = admin_client.post("/api/holidays/sync-google")
    assert_error_code(sync_res, "HOLIDAY_SYNC_FAILED", 502)


def test_last_child_archive_delete_resets_parent_progress_and_cleans_recurring_rules(
    admin_client: TestClient,
):
    from backend.core.db import get_db_path

    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    grp = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Progress Reset Group",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 10,
        },
    ).json()["task"]
    child = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": grp["id"],
            "name": "Sole Child",
            "type_id": type_id,
            "owner_id": admin_id,
            "progress": 80,
            "start_date": "2026-12-14",
            "duration_days": 3,
        },
    ).json()["task"]

    # Verify parent rolled up to 80
    board1 = {t["id"]: t for t in admin_client.get("/api/board").json()["tasks"]}
    assert board1[grp["id"]]["progress"] == 80

    # Archive sole child -> parent progress resets to 0
    arch_res = admin_client.post(f"/api/tasks/{child['id']}/archive")
    assert arch_res.status_code == 200
    board2 = {t["id"]: t for t in arch_res.json()["tasks"]}
    assert board2[grp["id"]]["progress"] == 0

    # Unarchive sole child -> parent progress rolls back up to 80
    unarch_res = admin_client.post(f"/api/tasks/{child['id']}/unarchive")
    assert unarch_res.status_code == 200
    board3 = {t["id"]: t for t in unarch_res.json()["tasks"]}
    assert board3[grp["id"]]["progress"] == 80

    # Delete sole child -> parent progress resets to 0 in API and SQLite
    del_child = admin_client.delete(f"/api/tasks/{child['id']}")
    assert del_child.status_code == 200
    board4 = {t["id"]: t for t in del_child.json()["tasks"]}
    assert board4[grp["id"]]["progress"] == 0

    conn = sqlite3.connect(str(get_db_path()))
    try:
        assert conn.execute("SELECT progress FROM tasks WHERE id = ?", (grp["id"],)).fetchone()[0] == 0
    finally:
        conn.close()

    # Attach a child recurring rule to the group, then delete the group -> rule must be deleted too!
    rule_res = admin_client.post(
        "/api/recurring",
        json={
            "name": "Child Cron",
            "parent_id": grp["id"],
            "type_id": type_id,
            "owner_id": admin_id,
            "duration_days": 1,
            "cron_expr": "0 9 * * 1",
            "horizon_days": 30,
        },
    )
    assert rule_res.status_code == 200
    rule_id = rule_res.json()["rule"]["id"]

    del_grp = admin_client.delete(f"/api/tasks/{grp['id']}")
    assert del_grp.status_code == 200

    rules_after = admin_client.get("/api/recurring").json()["rules"]
    assert all(r["id"] != rule_id for r in rules_after)


def test_unarchive_group_revalidates_children_and_restore_snapshot_validates_before_delete(
    admin_client: TestClient,
):
    from backend.core.db import get_db_path

    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    # 1. Archive group with child, make child's original start date a holiday, then unarchive
    grp = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Holiday Shift Group",
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 10,
        },
    ).json()["task"]
    child = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": grp["id"],
            "name": "Holiday Child",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-15",
            "duration_days": 2,
        },
    ).json()["task"]

    assert admin_client.post(f"/api/tasks/{grp['id']}/archive").status_code == 200

    # Mark 2026-12-15 as a company holiday while archived
    h_put = admin_client.put(
        "/api/holidays",
        json={"statutory": [], "company": [{"date": "2026-12-15", "name": "Company Off"}]},
    )
    assert h_put.status_code == 200

    # Unarchiving group must succeed cleanly and reposition child off the new holiday
    unarch = admin_client.post(f"/api/tasks/{grp['id']}/unarchive")
    assert unarch.status_code == 200
    restored_child = next(t for t in unarch.json()["tasks"] if t["id"] == child["id"])
    assert restored_child["start_date"] != "2026-12-15"

    # 2. Corrupt snapshot payload must fail validation BEFORE deleting active tasks
    tasks_before = admin_client.get("/api/board").json()["tasks"]
    bad_payload = {
        "tasks": [
            {
                "id": "bad-snap-task",
                "kind": "task",
                "parent_id": None,
                "name": "Broken",
                "type_id": type_id,
                "owner_id": admin_id,
                "status": "todo",
                "start_date": "not-a-valid-date",
                "duration_days": 2,
                "row_index": 0,
                "lane_index": 0,
            }
        ],
        "users": [],
        "task_types": [],
        "holidays": [],
    }
    conn = sqlite3.connect(str(get_db_path()))
    try:
        cur = conn.execute(
            """
            INSERT INTO snapshots (
                created_at, snapshot_date, created_by, created_by_name, memo, kind, payload_json
            ) VALUES ('2026-12-14T09:00:00+09:00', '2026-12-14', ?, 'Kang', 'corrupt', 'manual', ?)
            """,
            (admin_id, json.dumps(bad_payload)),
        )
        bad_snap_id = cur.lastrowid
        conn.commit()
    finally:
        conn.close()

    restore_bad = admin_client.post(f"/api/snapshots/{bad_snap_id}/restore")
    assert_error_code(restore_bad, "INVALID_DATE", 400)

    # Board must remain completely intact!
    tasks_after = admin_client.get("/api/board").json()["tasks"]
    assert len(tasks_after) == len(tasks_before)


def test_persist_task_layout_does_not_churn_untouched_updated_at(admin_client: TestClient):
    from backend.core.db import get_db_path

    users = admin_client.get("/api/users").json()["users"]
    admin_id = next(u["id"] for u in users if u["username"] == "admin")
    type_id = admin_client.get("/api/task-types").json()["task_types"][0]["id"]

    t1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Untouched Task",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 2,
        },
    ).json()["task"]
    t2 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Moving Task",
            "type_id": type_id,
            "owner_id": admin_id,
            "start_date": "2026-12-14",
            "duration_days": 2,
        },
    ).json()["task"]

    # Stamp a distinct sentinel updated_at on t1 in SQLite
    sentinel = "2020-01-01T00:00:00+09:00"
    conn = sqlite3.connect(str(get_db_path()))
    try:
        conn.execute("UPDATE tasks SET updated_at = ? WHERE id = ?", (sentinel, t1["id"]))
        conn.commit()
    finally:
        conn.close()

    # Move t2 horizontally on its own row (row 0); t1 stays on row 1 unchanged
    mv = admin_client.put(
        "/api/board/tasks/move",
        json={
            "task_id": t2["id"],
            "mode": "move",
            "start_date": "2026-12-16",
            "duration_days": 2,
            "row_index": 0,
        },
    )
    assert mv.status_code == 200

    conn = sqlite3.connect(str(get_db_path()))
    try:
        t1_updated = conn.execute("SELECT updated_at FROM tasks WHERE id = ?", (t1["id"],)).fetchone()[0]
        t2_updated = conn.execute("SELECT updated_at FROM tasks WHERE id = ?", (t2["id"],)).fetchone()[0]
    finally:
        conn.close()
    assert t1_updated == sentinel
    assert t2_updated != sentinel


def test_concurrent_auth_board_writes_and_json_export_no_db_lock_errors(app):
    from backend.services.backup import export_full_json

    with TestClient(app) as setup_tc:
        assert (
            setup_tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        users = setup_tc.get("/api/users").json()["users"]
        admin_id = next(u["id"] for u in users if u["username"] == "admin")
        type_id = setup_tc.get("/api/task-types").json()["task_types"][0]["id"]

    errors: list[Exception] = []

    def _login_worker(i: int) -> int:
        with TestClient(app) as tc:
            r = tc.post("/api/auth/login", json={"username": "member_b", "password": "user123"})
            assert r.status_code == 200, r.text
            me = tc.get("/api/auth/me")
            assert me.status_code == 200
            return i

    def _write_worker(i: int) -> str:
        with TestClient(app) as tc:
            assert (
                tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
                == 200
            )
            r = tc.post(
                "/api/tasks",
                json={
                    "kind": "task",
                    "name": f"Concurrent {i}",
                    "type_id": type_id,
                    "owner_id": admin_id,
                    "start_date": "2026-12-14",
                    "duration_days": 1,
                },
            )
            assert r.status_code == 200, r.text
            return r.json()["task"]["id"]

    def _export_worker(_i: int) -> dict[str, Any]:
        payload = export_full_json()
        assert payload["format_version"] == 2
        assert isinstance(payload["tasks"], list)
        return payload

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = []
        for idx in range(4):
            futs.append(pool.submit(_login_worker, idx))
            futs.append(pool.submit(_write_worker, idx))
            futs.append(pool.submit(_export_worker, idx))
        for fut in concurrent.futures.as_completed(futs):
            try:
                fut.result()
            except Exception as exc:  # pragma: no cover - surfaced by assert below
                errors.append(exc)

    assert not errors, f"Concurrent DB operations raised errors: {errors}"
