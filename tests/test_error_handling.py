"""Comprehensive error-handling behavior tests for API, WebSocket rejection, auth/RBAC,
outbound webhooks/HTTP failures, corrupt uploads, atomic rollbacks, and frontend client parity.
"""

from __future__ import annotations

import io
import json
import re
import sqlite3
import urllib.error
from datetime import UTC, datetime, timedelta
from email.message import Message
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from tests.conftest import assert_error_code


def _ids(admin_client: TestClient) -> tuple[dict[str, int], list[int]]:
    board = admin_client.get("/api/board").json()
    return {u["username"]: u["id"] for u in board["users"]}, [tt["id"] for tt in board["task_types"]]


# ---------------------------------------------------------------------------
# 1. Global FastAPI Exception Consistency (/api/*)
# ---------------------------------------------------------------------------


def test_global_validation_404_405_and_500_json_consistency(app, data_dir: Path):
    # Register a temporary test-only exploding route to verify unhandled 500 JSON formatting
    @app.get("/api/_test_boom")
    def _boom():
        raise RuntimeError("secret-db-password-never-leak")

    with TestClient(app, raise_server_exceptions=False) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )

        # Malformed JSON body -> 422 INVALID_INPUT (structured JSON, never 500)
        bad_json = tc.post(
            "/api/auth/login",
            content=b"{bad json",
            headers={"Content-Type": "application/json"},
        )
        assert_error_code(bad_json, "INVALID_INPUT", 422)

        # Wrong Content-Type (plain text where JSON expected) -> 422 INVALID_INPUT
        wrong_ct = tc.post(
            "/api/auth/login",
            content=b"username=admin&password=admin123",
            headers={"Content-Type": "text/plain"},
        )
        assert_error_code(wrong_ct, "INVALID_INPUT", 422)

        # Missing required fields -> 422 INVALID_INPUT
        missing_fields = tc.post("/api/tasks", json={"name": "Missing required"})
        assert_error_code(missing_fields, "INVALID_INPUT", 422)

        # Wrong field types -> 422 INVALID_INPUT
        wrong_type = tc.post(
            "/api/tasks",
            json={"kind": "task", "name": "Bad Owner", "owner_id": "not-an-int", "duration_days": 2},
        )
        assert_error_code(wrong_type, "INVALID_INPUT", 422)

        # Non-integer path parameters -> 422 INVALID_INPUT
        for path in [
            "/api/users/not-an-int",
            "/api/snapshots/abc",
            "/api/task-types/abc",
        ]:
            method = tc.get if path.startswith("/api/snapshots") else tc.delete
            resp = method(path)
            assert_error_code(resp, "INVALID_INPUT", 422)

        # Unknown /api/* route -> 404 NOT_FOUND
        not_found = tc.get("/api/does-not-exist")
        assert_error_code(not_found, "NOT_FOUND", 404)

        # Wrong HTTP method -> 405 METHOD_NOT_ALLOWED
        for resp in [
            tc.delete("/api/health"),
            tc.put("/api/auth/login", json={"username": "admin", "password": "admin123"}),
            tc.post("/api/board"),
        ]:
            assert_error_code(resp, "METHOD_NOT_ALLOWED", 405)

        # Unhandled internal error -> clean 500 JSON with zero traceback/secret leakage
        boom_r = tc.get("/api/_test_boom")
        assert_error_code(boom_r, "INTERNAL_ERROR", 500)
        assert boom_r.json() == {"detail": "Internal server error", "error_code": "INTERNAL_ERROR"}
        assert "RuntimeError" not in boom_r.text
        assert "secret-db-password" not in boom_r.text
        assert "Traceback" not in boom_r.text


# ---------------------------------------------------------------------------
# 2. WebSocket Upgrade / Rejection & Protocol Resilience
# ---------------------------------------------------------------------------


def test_websocket_connections_rejected_cleanly_without_breaking_http(app):
    with TestClient(app, raise_server_exceptions=False) as tc:
        # App is REST-only; any WS handshake attempt must fail cleanly without crashing the app
        for ws_path in ["/ws", "/api/ws", "/api/board", "/api/health", "/static/js/app.js"]:
            with pytest.raises((WebSocketDisconnect, Exception)), tc.websocket_connect(ws_path):
                pass

        # Raw HTTP request carrying WebSocket upgrade headers against REST / unknown endpoints
        ws_headers = {
            "Upgrade": "websocket",
            "Connection": "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
        }
        r_ws_api = tc.get("/api/ws", headers=ws_headers)
        assert_error_code(r_ws_api, "NOT_FOUND", 404)

        r_ws_board = tc.get("/api/board", headers=ws_headers)
        assert_error_code(r_ws_board, "AUTH_REQUIRED", 401)

        # Subsequent normal HTTP endpoints continue operating cleanly
        assert tc.get("/api/health").status_code == 200
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        assert tc.get("/api/board").status_code == 200


# ---------------------------------------------------------------------------
# 3. Auth, Session & RBAC Matrix Across Every Protected Route
# ---------------------------------------------------------------------------


def test_auth_session_edge_cases_across_all_route_groups(app, data_dir: Path):
    protected_gets = [
        "/api/auth/me",
        "/api/board",
        "/api/tasks/archived",
        "/api/snapshots",
        "/api/users",
        "/api/task-types",
        "/api/holidays",
        "/api/recurring",
        "/api/templates",
        "/api/notifications/plugins",
        "/api/notifications/channels",
        "/api/notifications/logs",
        "/api/backup/list",
    ]

    with TestClient(app) as tc:
        # 1. No cookie -> 401 AUTH_REQUIRED on every protected route
        for path in protected_gets:
            assert_error_code(tc.get(path), "AUTH_REQUIRED", 401)

        # 2. Forged/garbage cookie -> 401 AUTH_REQUIRED
        tc.cookies.set("wbs_session", "forged-garbage-token-12345")
        for path in protected_gets:
            assert_error_code(tc.get(path), "AUTH_REQUIRED", 401)

        # 3. Login edge cases: empty username/password, missing fields, wrong credentials
        assert_error_code(
            tc.post("/api/auth/login", json={"username": "", "password": "x"}), "INVALID_CREDENTIALS", 401
        )
        assert_error_code(
            tc.post("/api/auth/login", json={"username": "admin", "password": ""}), "INVALID_CREDENTIALS", 401
        )
        assert_error_code(
            tc.post("/api/auth/login", json={"username": "ghost", "password": "pw"}),
            "INVALID_CREDENTIALS",
            401,
        )
        assert_error_code(tc.post("/api/auth/login", json={"username": "admin"}), "INVALID_INPUT", 422)

        # 4. Expired session in DB -> rejected with 401 AUTH_REQUIRED and pruned from DB
        conn = sqlite3.connect(data_dir / "wbs.db")
        try:
            past = (datetime.now(UTC) - timedelta(hours=2)).isoformat(timespec="seconds")
            conn.execute(
                "INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?, 1, ?, ?)",
                ("expired_tok_test", past, past),
            )
            conn.commit()
        finally:
            conn.close()

        tc.cookies.set("wbs_session", "expired_tok_test")
        assert_error_code(tc.get("/api/auth/me"), "AUTH_REQUIRED", 401)

        # Verify expired token was deleted
        conn = sqlite3.connect(data_dir / "wbs.db")
        try:
            row = conn.execute("SELECT 1 FROM sessions WHERE token = 'expired_tok_test'").fetchone()
            assert row is None
        finally:
            conn.close()

        # 5. Stale session pointing to a deleted user -> 401 AUTH_REQUIRED
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        tmp_u = tc.post(
            "/api/users",
            json={
                "username": "ephemeral_user",
                "display_name": "Ephemeral",
                "password": "pw123456",
                "role": "user",
                "color": "#112233",
            },
        ).json()["user"]

        with TestClient(app) as tmp_c:
            assert (
                tmp_c.post(
                    "/api/auth/login", json={"username": "ephemeral_user", "password": "pw123456"}
                ).status_code
                == 200
            )
            assert tmp_c.get("/api/auth/me").status_code == 200
            assert tc.delete(f"/api/users/{tmp_u['id']}").status_code == 200
            assert_error_code(tmp_c.get("/api/auth/me"), "AUTH_REQUIRED", 401)
            assert_error_code(tmp_c.get("/api/board"), "AUTH_REQUIRED", 401)


def test_rbac_normal_user_forbidden_across_all_admin_endpoints(app):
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
        task = board["tasks"][0]
        group = next(t for t in board["tasks"] if t["kind"] == "group")
        snap = admin_c.get("/api/snapshots").json()["snapshots"][0]
        type_id = board["task_types"][0]["id"]
        other_uid = next(u["id"] for u in board["users"] if u["username"] == "member_b")

        forbidden_responses = [
            # Tasks & Board
            user_c.post(
                "/api/tasks", json={"kind": "task", "name": "X", "owner_id": other_uid, "duration_days": 1}
            ),
            user_c.patch(f"/api/tasks/{task['id']}", json={"name": "Nope"}),
            user_c.put(
                "/api/board/tasks/move",
                json={
                    "task_id": task["id"],
                    "mode": "move",
                    "start_date": task["start_date"],
                    "duration_days": 1,
                },
            ),
            user_c.post(f"/api/tasks/{task['id']}/archive"),
            user_c.post(f"/api/tasks/{task['id']}/unarchive"),
            user_c.delete(f"/api/tasks/{task['id']}"),
            user_c.post("/api/board/repair"),
            # Snapshots
            user_c.post("/api/snapshots", json={"memo": "Nope"}),
            user_c.post(f"/api/snapshots/{snap['id']}/restore"),
            user_c.post(f"/api/snapshots/{snap['id']}/restore-task/{task['id']}"),
            # Users, Types, Holidays
            user_c.post(
                "/api/users",
                json={
                    "username": "u2",
                    "display_name": "U2",
                    "password": "pw",
                    "role": "user",
                    "color": "#000000",
                },
            ),
            user_c.patch(f"/api/users/{other_uid}", json={"display_name": "Hack"}),
            user_c.delete(f"/api/users/{other_uid}"),
            user_c.post("/api/task-types", json={"name_ja": "X", "name_zh": "X", "color": "#111111"}),
            user_c.patch(f"/api/task-types/{type_id}", json={"color": "#222222"}),
            user_c.delete(f"/api/task-types/{type_id}"),
            user_c.put("/api/holidays", json={"holidays": []}),
            user_c.post("/api/holidays/import-csv", json={"csv_text": "2028-01-01,X"}),
            user_c.post("/api/holidays/sync-google"),
            # Recurring
            user_c.post(
                "/api/recurring",
                json={"name": "R", "owner_id": other_uid, "duration_days": 1, "cron_expr": "0 9 * * 1"},
            ),
            user_c.patch("/api/recurring/rec_missing", json={"enabled": False}),
            user_c.delete("/api/recurring/rec_missing"),
            user_c.post("/api/recurring/materialize"),
            # Templates
            user_c.post(
                "/api/templates",
                json={"name": "T", "group_name": "G", "group_duration_days": 2, "children": []},
            ),
            user_c.post(f"/api/templates/from-group/{group['id']}", json={"name": "T"}),
            user_c.patch("/api/templates/tpl_missing", json={"name": "T2"}),
            user_c.delete("/api/templates/tpl_missing"),
            user_c.post("/api/templates/tpl_missing/apply", json={}),
            # Notifications
            user_c.get("/api/notifications/plugins"),
            user_c.get("/api/notifications/channels"),
            user_c.put("/api/notifications/channels/default_mattermost", json={"enabled": False}),
            user_c.post("/api/notifications/channels/default_mattermost/preview", json={}),
            user_c.post("/api/notifications/channels/default_mattermost/test", json={}),
            user_c.post("/api/notifications/run"),
            user_c.get("/api/notifications/logs"),
            # Backup
            user_c.get("/api/backup/list"),
            user_c.post("/api/backup/run"),
            user_c.get("/api/backup/db"),
            user_c.get("/api/backup/json"),
            user_c.get("/api/backup/files/wbs.db"),
            user_c.post(
                "/api/backup/restore/db", files={"file": ("x.db", b"bad", "application/octet-stream")}
            ),
            user_c.post("/api/backup/restore/json", json={"format_version": 2}),
        ]
        for resp in forbidden_responses:
            assert_error_code(resp, "FORBIDDEN", 403)


# ---------------------------------------------------------------------------
# 4. Outbound Webhook & External HTTP Failure Modes
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("status_code", [400, 401, 403, 429, 500, 503])
def test_mattermost_webhook_http_errors_and_non_utf8_body(
    admin_client: TestClient, monkeypatch, status_code: int
):
    import backend.services.notifiers.mattermost as mm_mod

    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={"enabled": True, "config": {"webhook_url": "https://mm.example.com/hooks/err"}},
        ).status_code
        == 200
    )

    def _raise_http_err(req, timeout=10):
        raise urllib.error.HTTPError(
            req.full_url,
            status_code,
            "Upstream Error",
            hdrs=Message(),
            fp=io.BytesIO(b"\xff\xfe\x80 invalid utf-8 error body"),
        )

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _raise_http_err)

    resp = admin_client.post("/api/notifications/channels/default_mattermost/test", json={})
    assert_error_code(resp, "NOTIFICATION_SEND_FAILED", 502)
    assert f"HTTP {status_code}" in resp.json()["detail"]


def test_mattermost_network_timeout_batch_resilience_and_retry_recovery(
    admin_client: TestClient, monkeypatch
):
    import backend.services.notifiers.mattermost as mm_mod

    # Clear board and create two overdue tasks
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    users, type_ids = _ids(admin_client)
    t1 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Batch Task 1",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 1,
            "status": "in_progress",
            "row_index": 0,
        },
    ).json()["task"]
    t2 = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Batch Task 2",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-07",
            "duration_days": 1,
            "status": "in_progress",
            "row_index": 1,
        },
    ).json()["task"]

    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={
                "enabled": True,
                "config": {"webhook_url": "https://mm.example.com/hooks/batch"},
                "events": ["overdue"],
            },
        ).status_code
        == 200
    )

    class _OkResp:
        status = 200

        def read(self, n=-1):
            return b"ok"

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    # First run: Daily Digest combines both overdue tasks into 1 webhook POST;
    # when that request times out, both tasks log failed and the day is NOT marked sent.
    calls: list[str] = []

    def _timeout_urlopen(req, timeout=10):
        text = json.loads(req.data.decode("utf-8"))["text"]
        calls.append(text)
        raise TimeoutError("read timed out")

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _timeout_urlopen)
    run1 = admin_client.post("/api/notifications/run")
    assert run1.status_code == 200, run1.text
    assert run1.json() == {"sent": 0, "failed": 2, "skipped": 0}
    assert len(calls) == 1
    assert "Batch Task 1" in calls[0]
    assert "Batch Task 2" in calls[0]

    # Verify failed logs recorded for both t1 and t2
    logs1 = admin_client.get("/api/notifications/logs").json()["logs"]
    assert any(lg["task_id"] == t1["id"] and lg["status"] == "failed" for lg in logs1)
    assert any(lg["task_id"] == t2["id"] and lg["status"] == "failed" for lg in logs1)

    # Second run when webhook recovers: both retry together in 1 digest and SUCCEED!
    recovered_calls: list[str] = []

    def _ok_urlopen(req, timeout=10):
        recovered_calls.append(json.loads(req.data.decode("utf-8"))["text"])
        return _OkResp()

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _ok_urlopen)
    run2 = admin_client.post("/api/notifications/run")
    assert run2.status_code == 200, run2.text
    assert run2.json() == {"sent": 2, "failed": 0, "skipped": 0}
    assert len(recovered_calls) == 1
    assert "Batch Task 1" in recovered_calls[0]
    assert "Batch Task 2" in recovered_calls[0]

    # Third run: both skipped!
    run3 = admin_client.post("/api/notifications/run")
    assert run3.status_code == 200
    assert run3.json() == {"sent": 0, "failed": 0, "skipped": 2}


def test_reminder_loop_survives_unexpected_plugin_exception(admin_client: TestClient, monkeypatch):
    import backend.domain.reminders as rem_mod

    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    users, type_ids = _ids(admin_client)
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Plugin Crash Test",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 1,
            "status": "in_progress",
        },
    )
    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={
                "enabled": True,
                "config": {"webhook_url": "https://mm.example.com/hooks/crash"},
                "events": ["overdue"],
            },
        ).status_code
        == 200
    )

    class _CrashingPlugin:
        def send(self, text, config):
            raise RuntimeError("unexpected plugin crash")

    monkeypatch.setattr(rem_mod, "get_notifier", lambda _t: _CrashingPlugin())
    res = admin_client.post("/api/notifications/run")
    assert res.status_code == 200, res.text
    assert res.json() == {"sent": 0, "failed": 1, "skipped": 0}


@pytest.mark.parametrize(
    "mode",
    ["http_500", "http_404", "timeout", "url_error", "binary_garbage", "empty_ical"],
)
def test_google_holiday_sync_failures_return_502_and_preserve_data(
    admin_client: TestClient, monkeypatch, mode: str
):
    import backend.domain.holidays as hol_mod

    # Seed known holiday state that must remain untouched on every failure mode
    initial = admin_client.put(
        "/api/holidays",
        json={
            "statutory": [{"date": "2028-01-01", "name": "元日"}],
            "company": [{"date": "2028-12-29", "name": "年末"}],
        },
    ).json()

    class _FakeResp:
        def __init__(self, payload: bytes, status: int = 200):
            self._payload = payload
            self.status = status

        def read(self):
            return self._payload

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def _fake_urlopen(req, timeout=15):
        if mode == "http_500":
            raise urllib.error.HTTPError(
                req.full_url, 500, "Server Error", hdrs=Message(), fp=io.BytesIO(b"err")
            )
        if mode == "http_404":
            raise urllib.error.HTTPError(
                req.full_url, 404, "Not Found", hdrs=Message(), fp=io.BytesIO(b"nope")
            )
        if mode == "timeout":
            raise TimeoutError("timed out")
        if mode == "url_error":
            raise urllib.error.URLError("dns lookup failed")
        if mode == "binary_garbage":
            return _FakeResp(b"\x89PNG\r\n\x1a\n\xff\xfe\x00\x01binary")
        return _FakeResp(b"BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR\n")

    monkeypatch.setattr(hol_mod.urllib.request, "urlopen", _fake_urlopen)
    resp = admin_client.post("/api/holidays/sync-google")
    assert_error_code(resp, "HOLIDAY_SYNC_FAILED", 502)

    # Existing holidays completely preserved
    after = admin_client.get("/api/holidays").json()
    assert after["statutory"] == initial["statutory"]
    assert after["company"] == initial["company"]


# ---------------------------------------------------------------------------
# 5. Corrupt / Malicious Uploads, Backup Restore & Disk Errors
# ---------------------------------------------------------------------------


def test_corrupt_backup_uploads_and_csv_and_corrupt_holidays_file_recovery(
    admin_client: TestClient, data_dir: Path, tmp_path: Path
):
    before_tasks = admin_client.get("/api/board").json()["tasks"]
    before_holidays = admin_client.get("/api/holidays").json()

    # Valid SQLite DB missing required tables
    missing_tables_db = tmp_path / "empty_tables.db"
    c = sqlite3.connect(missing_tables_db)
    c.execute("CREATE TABLE unrelated (id INTEGER)")
    c.commit()
    c.close()

    # Corrupt DB uploads -> 400 INVALID_BACKUP, live DB intact
    for fname, payload in [
        ("empty.db", b""),
        ("text.db", b"not a sqlite file at all"),
        ("truncated.db", b"SQLite format 3\x00" + b"\x00" * 50),
        ("missing_tables.db", missing_tables_db.read_bytes()),
    ]:
        r = admin_client.post(
            "/api/backup/restore/db",
            files={"file": (fname, payload, "application/octet-stream")},
        )
        assert_error_code(r, "INVALID_BACKUP", 400)

    # Corrupt JSON backup uploads -> 400 INVALID_BACKUP, live DB & holidays intact
    bad_json_bodies = [
        b"{not valid json",
        b"[]",
        json.dumps(
            {
                "format_version": 99,
                "users": [],
                "task_types": [],
                "tasks": [],
                "snapshots": [],
                "holidays": [],
            }
        ).encode(),
        json.dumps({"format_version": 2, "users": []}).encode(),
        json.dumps(
            {
                "format_version": 2,
                "users": [
                    {
                        "id": 1,
                        "username": "a",
                        "display_name": "A",
                        "password_hash": "x",
                        "role": "admin",
                        "color": "#000000",
                    }
                ],
                "task_types": [],
                "tasks": [
                    {
                        "id": "t1",
                        "kind": "task",
                        "name": "Bad",
                        "owner_id": 1,
                        "start_date": "invalid-date",
                        "duration_days": 1,
                    }
                ],
                "snapshots": [],
                "holidays": [],
            }
        ).encode(),
        json.dumps(
            {
                "format_version": 2,
                "users": [
                    {
                        "id": 1,
                        "username": "a",
                        "display_name": "A",
                        "password_hash": "x",
                        "role": "admin",
                        "color": "#000000",
                    }
                ],
                "task_types": [],
                "tasks": [],
                "snapshots": [],
                "holidays": ["not-a-date"],
            }
        ).encode(),
    ]
    for raw in bad_json_bodies:
        r = admin_client.post(
            "/api/backup/restore/json",
            content=raw,
            headers={"Content-Type": "application/json"},
        )
        assert_error_code(r, "INVALID_BACKUP", 400)

    # Confirm live board & holidays untouched
    assert admin_client.get("/api/board").json()["tasks"] == before_tasks
    assert admin_client.get("/api/holidays").json() == before_holidays

    # Path traversal & missing backup file downloads
    for path in [
        "/api/backup/files/..%2Fwbs.db",
        "/api/backup/files/..%5Cwbs.db",
        "/api/backup/files/sub/file.db",
        "/api/backup/files/does-not-exist.db",
    ]:
        r = admin_client.get(path)
        assert r.status_code in (400, 404), f"Unexpected {r.status_code} for {path}"
        assert r.json().get("error_code") in ("INVALID_BACKUP", "NOT_FOUND")

    # Invalid CSV imports -> 400 INVALID_CSV, existing holidays intact
    bad_csv_requests = [
        # Undecodable binary bytes (invalid in both UTF-8 and cp932)
        admin_client.post(
            "/api/holidays/import-csv", files={"file": ("bin.csv", b"\x80\x81\x82\xff\xfe", "text/csv")}
        ),
        # Empty CSV
        admin_client.post("/api/holidays/import-csv", json={"csv_text": ""}),
        # Header-only CSV
        admin_client.post("/api/holidays/import-csv", json={"csv_text": "date,name\n"}),
        # Bad date row
        admin_client.post("/api/holidays/import-csv", json={"csv_text": "date,name\n2028-99-99,Broken\n"}),
        # Invalid target
        admin_client.post("/api/holidays/import-csv", json={"csv_text": "2028-01-01,OK", "target": "mars"}),
        # Missing csv_text in JSON body
        admin_client.post("/api/holidays/import-csv", json={"target": "auto"}),
        # Multipart without file field
        admin_client.post("/api/holidays/import-csv", data={"target": "auto"}),
    ]
    for r in bad_csv_requests:
        assert_error_code(r, "INVALID_CSV", 400)

    assert admin_client.get("/api/holidays").json() == before_holidays

    # Corrupted holidays.json on disk (invalid JSON and raw invalid UTF-8 bytes)
    # -> 400 INVALID_HOLIDAYS (never 500)
    hol_file = data_dir / "holidays.json"
    orig_bytes = hol_file.read_bytes()
    try:
        hol_file.write_text("{broken json", encoding="utf-8")
        assert_error_code(admin_client.get("/api/holidays"), "INVALID_HOLIDAYS", 400)
        assert_error_code(admin_client.get("/api/board"), "INVALID_HOLIDAYS", 400)

        hol_file.write_bytes(b"\xff\xfe\x00\x80 invalid utf-8")
        assert_error_code(admin_client.get("/api/holidays"), "INVALID_HOLIDAYS", 400)
        assert_error_code(admin_client.get("/api/board"), "INVALID_HOLIDAYS", 400)
    finally:
        hol_file.write_bytes(orig_bytes)

    # Recovers immediately once valid JSON is restored on disk
    assert admin_client.get("/api/holidays").status_code == 200
    assert admin_client.get("/api/board").status_code == 200


# ---------------------------------------------------------------------------
# 6. Atomic Rollback & Boundary Input Validation Across All Endpoints
# ---------------------------------------------------------------------------


def test_move_atomic_rollback_and_boundary_validation(admin_client: TestClient):
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    board0 = admin_client.get("/api/board").json()
    for t in [x for x in board0["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200

    users, type_ids = _ids(admin_client)
    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "G",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 5,
            "row_index": 0,
        },
    ).json()["task"]
    c = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "C",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2028-06-06",
            "duration_days": 2,
            "lane_index": 0,
        },
    ).json()["task"]
    t_other = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Other",
            "type_id": type_ids[1],
            "owner_id": users["member_b"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "row_index": 1,
        },
    ).json()["task"]

    snap_before = admin_client.get("/api/board").json()
    rev_before = snap_before["board_rev"]
    tasks_before = snap_before["tasks"]

    bad_moves = [
        (
            {"task_id": t_other["id"], "mode": "teleport", "start_date": "2028-06-05", "duration_days": 2},
            "INVALID_INPUT",
            400,
        ),
        (
            {"task_id": "missing_task", "mode": "move", "start_date": "2028-06-05", "duration_days": 2},
            "NOT_FOUND",
            404,
        ),
        (
            {"task_id": t_other["id"], "mode": "move", "start_date": "2028-06-05", "duration_days": 0},
            "INVALID_DURATION",
            400,
        ),
        (
            {"task_id": t_other["id"], "mode": "move", "start_date": "2028-06-05", "duration_days": 5001},
            "INVALID_DURATION",
            400,
        ),
        (
            {"task_id": t_other["id"], "mode": "move", "start_date": "2028-99-01", "duration_days": 2},
            "INVALID_DATE",
            400,
        ),
        (
            {"task_id": t_other["id"], "mode": "move", "start_date": "2028-06-10", "duration_days": 2},
            "NON_WORKING_DAY",
            400,
        ),
        (
            {"task_id": c["id"], "mode": "move", "start_date": "2028-06-12", "duration_days": 2},
            "OUTSIDE_PARENT",
            409,
        ),
        (
            {
                "task_id": t_other["id"],
                "mode": "move",
                "start_date": "2028-06-05",
                "duration_days": 2,
                "row_index": 0,
            },
            "TASK_OVERLAP",
            409,
        ),
        (
            {
                "task_id": t_other["id"],
                "mode": "move",
                "start_date": "2028-06-08",
                "duration_days": 2,
                "expected_rev": rev_before + 99,
            },
            "BOARD_CONFLICT",
            409,
        ),
    ]
    for payload, code, status in bad_moves:
        r = admin_client.put("/api/board/tasks/move", json=payload)
        assert_error_code(r, code, status)

    # Verify DB state AND board_rev are 100% unchanged after all rejected moves
    snap_after = admin_client.get("/api/board").json()
    assert snap_after["board_rev"] == rev_before
    assert snap_after["tasks"] == tasks_before


def test_boundary_validation_across_tasks_recurring_templates_and_profile(admin_client: TestClient):
    users, type_ids = _ids(admin_client)
    task = admin_client.get("/api/board").json()["tasks"][0]
    non_group = next(t for t in admin_client.get("/api/board").json()["tasks"] if t["kind"] == "task")

    # Invalid X-Board-Rev headers across rev-checked routes -> 400 INVALID_INPUT
    for resp in [
        admin_client.post(
            "/api/tasks",
            headers={"X-Board-Rev": "abc"},
            json={"kind": "task", "name": "X", "owner_id": users["admin"], "duration_days": 1},
        ),
        admin_client.patch(f"/api/tasks/{task['id']}", headers={"X-Board-Rev": "3.14"}, json={"name": "X"}),
        admin_client.put(
            "/api/board/tasks/move",
            headers={"X-Board-Rev": "xyz"},
            json={
                "task_id": task["id"],
                "mode": "move",
                "start_date": task["start_date"],
                "duration_days": 1,
            },
        ),
        admin_client.post(f"/api/tasks/{task['id']}/archive", headers={"X-Board-Rev": "nope"}),
        admin_client.post("/api/board/repair", headers={"X-Board-Rev": "nope"}),
    ]:
        assert_error_code(resp, "INVALID_INPUT", 400)

    # Task create/patch invalid inputs
    assert_error_code(
        admin_client.post(
            "/api/tasks",
            json={"kind": "epic", "name": "Bad Kind", "owner_id": users["admin"], "duration_days": 1},
        ),
        "INVALID_INPUT",
        400,
    )
    assert_error_code(
        admin_client.post(
            "/api/tasks", json={"kind": "task", "name": "   ", "owner_id": users["admin"], "duration_days": 1}
        ),
        "INVALID_INPUT",
        400,
    )
    assert_error_code(
        admin_client.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Bad Status",
                "status": "blocked",
                "owner_id": users["admin"],
                "duration_days": 1,
            },
        ),
        "INVALID_INPUT",
        400,
    )
    assert_error_code(
        admin_client.post(
            "/api/tasks",
            json={"kind": "task", "name": "Missing Owner", "owner_id": 999999, "duration_days": 1},
        ),
        "NOT_FOUND",
        404,
    )
    assert_error_code(
        admin_client.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Missing Type",
                "type_id": 999999,
                "owner_id": users["admin"],
                "duration_days": 1,
            },
        ),
        "NOT_FOUND",
        404,
    )
    assert_error_code(
        admin_client.post(
            "/api/tasks",
            json={
                "kind": "task",
                "parent_id": "g_missing",
                "name": "Orphan",
                "owner_id": users["admin"],
                "duration_days": 1,
            },
        ),
        "NOT_FOUND",
        404,
    )
    assert_error_code(
        admin_client.patch(f"/api/tasks/{non_group['id']}", json={"kind": "group"}),
        "PARENT_IMMUTABLE",
        400,
    )

    # Recurring invalid inputs & missing IDs
    assert_error_code(
        admin_client.post("/api/recurring/preview", json={"cron_expr": "bad", "duration_days": 1}),
        "INVALID_CRON",
        400,
    )
    assert_error_code(
        admin_client.post("/api/recurring/preview", json={"cron_expr": "0 9 * * 1", "duration_days": 0}),
        "INVALID_DURATION",
        400,
    )
    assert_error_code(
        admin_client.post(
            "/api/recurring",
            json={"name": "R", "owner_id": 999999, "duration_days": 1, "cron_expr": "0 9 * * 1"},
        ),
        "NOT_FOUND",
        404,
    )
    assert_error_code(
        admin_client.post(
            "/api/recurring",
            json={
                "name": "R",
                "owner_id": users["admin"],
                "type_id": 999999,
                "duration_days": 1,
                "cron_expr": "0 9 * * 1",
            },
        ),
        "NOT_FOUND",
        404,
    )
    assert_error_code(
        admin_client.post(
            "/api/recurring",
            json={
                "name": "R",
                "parent_id": "g_missing",
                "owner_id": users["admin"],
                "duration_days": 1,
                "cron_expr": "0 9 * * 1",
            },
        ),
        "NOT_FOUND",
        404,
    )
    assert_error_code(
        admin_client.patch("/api/recurring/rec_missing", json={"enabled": False}), "NOT_FOUND", 404
    )
    assert_error_code(admin_client.delete("/api/recurring/rec_missing"), "NOT_FOUND", 404)

    # Templates invalid inputs & missing IDs
    assert_error_code(
        admin_client.post(f"/api/templates/from-group/{non_group['id']}"), "TEMPLATE_INVALID", 400
    )
    assert_error_code(admin_client.post("/api/templates/from-group/g_missing"), "NOT_FOUND", 404)
    assert_error_code(admin_client.patch("/api/templates/tpl_missing", json={"name": "X"}), "NOT_FOUND", 404)
    assert_error_code(admin_client.delete("/api/templates/tpl_missing"), "NOT_FOUND", 404)
    assert_error_code(admin_client.post("/api/templates/tpl_missing/apply", json={}), "NOT_FOUND", 404)

    # Profile validation: invalid hex color, wrong current password, empty new password
    assert_error_code(admin_client.patch("/api/users/me/color", json={"color": "red"}), "INVALID_INPUT", 400)
    assert_error_code(admin_client.patch("/api/users/me/color", json={"color": "#123"}), "INVALID_INPUT", 400)
    assert_error_code(
        admin_client.patch(
            "/api/users/me/password", json={"current_password": "wrong", "new_password": "newpw123"}
        ),
        "INVALID_CREDENTIALS",
        400,
    )
    assert_error_code(
        admin_client.patch(
            "/api/users/me/password", json={"current_password": "admin123", "new_password": ""}
        ),
        "INVALID_INPUT",
        400,
    )


# ---------------------------------------------------------------------------
# 7. Frontend Client Error Handling & i18n Parity Contract Check
# ---------------------------------------------------------------------------


def test_frontend_api_js_and_i18n_error_code_coverage():
    root = Path(__file__).resolve().parent.parent
    api_js = (root / "frontend" / "js" / "core" / "api.js").read_text(encoding="utf-8")
    i18n_js = (root / "frontend" / "js" / "core" / "i18n.js").read_text(encoding="utf-8")

    # Verify frontend/js/core/api.js handles network errors, non-JSON fallback codes, and BOARD_CONFLICT
    assert "NETWORK_ERROR" in api_js
    assert "METHOD_NOT_ALLOWED" in api_js
    assert "INTERNAL_ERROR" in api_js
    assert "INVALID_INPUT" in api_js
    assert "BOARD_CONFLICT" in api_js

    # Verify every backend error_code has BOTH JA and ZH translations in frontend/js/core/i18n.js
    expected_codes = [
        "AUTH_REQUIRED",
        "INVALID_CREDENTIALS",
        "FORBIDDEN",
        "TASK_OVERLAP",
        "OUTSIDE_PARENT",
        "PARENT_IMMUTABLE",
        "INVALID_DATE",
        "NON_WORKING_DAY",
        "INVALID_DURATION",
        "NOT_FOUND",
        "METHOD_NOT_ALLOWED",
        "INTERNAL_ERROR",
        "USER_EXISTS",
        "CANNOT_DELETE_SELF",
        "LAST_ADMIN",
        "USER_HAS_TASKS",
        "TYPE_IN_USE",
        "INVALID_HOLIDAYS",
        "SNAPSHOT_NOT_FOUND_FOR_DATE",
        "INVALID_BACKUP",
        "INVALID_INPUT",
        "BOARD_CONFLICT",
        "INVALID_CRON",
        "HOLIDAY_SYNC_FAILED",
        "INVALID_CSV",
        "TEMPLATE_INVALID",
        "INVALID_CUSTOM_FIELD",
        "INVALID_NOTIFICATION_CONFIG",
        "NOTIFICATION_SEND_FAILED",
        "PAYLOAD_TOO_LARGE",
        "RATE_LIMITED",
        "NETWORK_ERROR",
        "UNKNOWN_ERROR",
    ]
    m_err = re.search(r"const ERROR_MESSAGES = \{(.*?)\n\};", i18n_js, re.S)
    assert m_err, "ERROR_MESSAGES block not found in frontend/js/core/i18n.js"
    err_block = m_err.group(1)
    ja_part, zh_part = err_block.split("zh: {", 1)

    for code in expected_codes:
        assert f"{code}:" in ja_part, f"Missing JA translation for error_code {code}"
        assert f"{code}:" in zh_part, f"Missing ZH translation for error_code {code}"
