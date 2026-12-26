"""Tests for pluggable notification channels (Mattermost webhook), reminders, idempotency, and RBAC."""

from __future__ import annotations

import json
import urllib.error

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


class _FakeHttpResp:
    def __init__(self, status: int = 200, body: bytes = b"ok"):
        self.status = status
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def _clear_board(admin_client: TestClient) -> None:
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200


def test_user_chat_handle_strips_at_and_whitespace(admin_client: TestClient):
    create_r = admin_client.post(
        "/api/users",
        json={
            "username": "mm_user",
            "display_name": "MM User",
            "password": "secret-pw-1",
            "role": "user",
            "color": "#0e9bd8",
            "chat_handle": "  @mm_handle  ",
        },
    )
    assert create_r.status_code in (200, 201), create_r.text
    user = create_r.json()["user"]
    assert user["chat_handle"] == "mm_handle"

    patch_r = admin_client.patch(f"/api/users/{user['id']}", json={"chat_handle": "@@updated_handle "})
    assert patch_r.status_code == 200, patch_r.text
    assert patch_r.json()["user"]["chat_handle"] == "updated_handle"


def test_notification_channels_config_validation_and_preview(admin_client: TestClient):
    plugins = admin_client.get("/api/notifications/plugins").json()["plugins"]
    assert any(p["plugin_type"] == "mattermost" for p in plugins)

    channels = admin_client.get("/api/notifications/channels").json()["channels"]
    mm = next(c for c in channels if c["id"] == "default_mattermost")
    assert mm["enabled"] is False
    assert mm["plugin_type"] == "mattermost"

    # Enabling without webhook_url -> 400 INVALID_NOTIFICATION_CONFIG
    bad_no_url = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={"enabled": True, "config": {"webhook_url": ""}},
    )
    assert_error_code(bad_no_url, "INVALID_NOTIFICATION_CONFIG", 400)

    # Invalid URL scheme -> 400 INVALID_NOTIFICATION_CONFIG
    bad_scheme = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={"enabled": True, "config": {"webhook_url": "ftp://mm.local/hook"}},
    )
    assert_error_code(bad_scheme, "INVALID_NOTIFICATION_CONFIG", 400)

    # Invalid schedule_time -> 400 INVALID_NOTIFICATION_CONFIG
    bad_time = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={"schedule_time": "25:99"},
    )
    assert_error_code(bad_time, "INVALID_NOTIFICATION_CONFIG", 400)

    # Invalid days_before_end -> 400 INVALID_NOTIFICATION_CONFIG
    bad_days = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={"days_before_end": 0},
    )
    assert_error_code(bad_days, "INVALID_NOTIFICATION_CONFIG", 400)

    # Valid update
    ok_upd = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={
            "enabled": True,
            "config": {
                "webhook_url": "https://mm.example.com/hooks/test-hook",
                "channel": "wbs-reminders",
                "username": "WBS Bot",
                "board_url": "https://wbs.example.com",
            },
            "schedule_time": "09:00",
            "days_before_end": 1,
            "events": ["end_today", "before_end", "overdue", "start_today"],
        },
    )
    assert ok_upd.status_code == 200, ok_upd.text

    # Set chat_handle on member_a and leave member_b without chat_handle
    board = admin_client.get("/api/board").json()
    users = {u["username"]: u for u in board["users"]}
    type_id = board["task_types"][0]["id"]
    assert (
        admin_client.patch(
            f"/api/users/{users['member_a']['id']}", json={"chat_handle": "@alice_mm"}
        ).status_code
        == 200
    )

    t_with_handle = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Preview Task A",
            "type_id": type_id,
            "owner_id": users["member_a"]["id"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "reminder_note": "Submit before 5pm",
            "custom_fields": [
                {"label": "Jira", "type": "url", "value": "https://jira.example.com/browse/PRE-1"}
            ],
        },
    ).json()["task"]

    t_no_handle = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Preview Task B",
            "type_id": type_id,
            "owner_id": users["member_b"]["id"],
            "start_date": "2028-06-05",
            "duration_days": 1,
        },
    ).json()["task"]

    # Preview renders @chat_handle, reminder_note_line, and links_line
    prev_a = admin_client.post(
        "/api/notifications/channels/default_mattermost/preview",
        json={"task_id": t_with_handle["id"], "event_type": "end_today"},
    )
    assert prev_a.status_code == 200, prev_a.text
    rendered_a = prev_a.json()["rendered_text"]
    assert "@alice_mm" in rendered_a
    assert "Preview Task A" in rendered_a
    assert "Submit before 5pm" in rendered_a
    assert "https://jira.example.com/browse/PRE-1" in rendered_a

    # Preview falls back to display_name (no @) when chat_handle is empty
    prev_b = admin_client.post(
        "/api/notifications/channels/default_mattermost/preview",
        json={"task_id": t_no_handle["id"], "event_type": "overdue"},
    )
    assert prev_b.status_code == 200, prev_b.text
    rendered_b = prev_b.json()["rendered_text"]
    assert users["member_b"]["display_name"] in rendered_b
    assert f"@{users['member_b']['display_name']}" not in rendered_b


def test_evaluate_due_reminders_working_day_aware_and_filters():
    from backend.domain.reminders import evaluate_due_reminders

    # Today = Fri 2028-06-02; Mon 2028-06-05 is a holiday -> 1 working day ahead is Tue 2028-06-06!
    holidays = {"2028-06-05"}
    today_iso = "2028-06-02"

    def _t(tid: str, start: str, dur: int, status: str = "todo", reminder_enabled: bool = True):
        return {
            "id": tid,
            "kind": "task",
            "parent_id": None,
            "name": tid,
            "type_id": 1,
            "owner_id": 1,
            "status": status,
            "note": "",
            "start_date": start,
            "duration_days": dur,
            "row_index": 0,
            "lane_index": 0,
            "lanes": 1,
            "reminder_enabled": reminder_enabled,
            "reminder_note": "",
            "custom_fields": [],
        }

    tasks = [
        _t("t_end_today", "2028-06-01", 2, status="in_progress"),  # ends 2028-06-02 -> end_today
        _t(
            "t_before_end", "2028-06-02", 2, status="in_progress"
        ),  # ends 2028-06-06 (skips Sat/Sun/Mon holiday) -> before_end (1 wd)
        _t("t_overdue", "2028-05-30", 2, status="in_progress"),  # ends 2028-05-31 < 06-02 -> overdue
        _t("t_start_today", "2028-06-02", 3, status="todo"),  # starts 2028-06-02 & todo -> start_today
        _t("t_done_skip", "2028-06-01", 2, status="done"),  # done -> skipped!
        _t("t_disabled_skip", "2028-06-01", 2, status="todo", reminder_enabled=False),  # disabled -> skipped!
    ]

    matches = evaluate_due_reminders(
        tasks,
        holidays,
        today_iso,
        events=["end_today", "before_end", "overdue", "start_today"],
        days_before_end=1,
    )
    pairs = {(m["task"]["id"], m["event_type"]) for m in matches}
    assert ("t_end_today", "end_today") in pairs
    assert ("t_before_end", "before_end") in pairs
    assert ("t_overdue", "overdue") in pairs
    assert ("t_start_today", "start_today") in pairs
    assert not any(tid in ("t_done_skip", "t_disabled_skip") for tid, _ in pairs)


def test_notifications_run_idempotency_logs_test_send_and_rbac(app, monkeypatch):
    with TestClient(app) as admin_c, TestClient(app) as user_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            user_c.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        # Normal user gets 403 on all /api/notifications/* routes
        for resp in [
            user_c.get("/api/notifications/plugins"),
            user_c.get("/api/notifications/channels"),
            user_c.put("/api/notifications/channels/default_mattermost", json={"enabled": False}),
            user_c.post("/api/notifications/channels/default_mattermost/preview", json={}),
            user_c.post("/api/notifications/channels/default_mattermost/test", json={}),
            user_c.post("/api/notifications/run"),
            user_c.get("/api/notifications/logs"),
        ]:
            assert_error_code(resp, "FORBIDDEN", 403)

        _clear_board(admin_c)
        assert admin_c.put("/api/holidays", json={"holidays": []}).status_code == 200
        board = admin_c.get("/api/board").json()
        admin_id = next(u["id"] for u in board["users"] if u["username"] == "admin")
        type_id = board["task_types"][0]["id"]

        # Create 3 tasks: overdue (active, reminder on),
        # archived overdue (must skip), and disabled reminder (must skip)
        t_due = admin_c.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Overdue Alert Task",
                "type_id": type_id,
                "owner_id": admin_id,
                "start_date": "2025-01-06",
                "duration_days": 1,
                "status": "in_progress",
                "reminder_enabled": True,
                "reminder_note": "Urgent",
            },
        ).json()["task"]

        t_arch = admin_c.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Archived Overdue Task",
                "type_id": type_id,
                "owner_id": admin_id,
                "start_date": "2025-01-07",
                "duration_days": 1,
                "status": "in_progress",
                "reminder_enabled": True,
            },
        ).json()["task"]
        assert admin_c.post(f"/api/tasks/{t_arch['id']}/archive").status_code == 200

        admin_c.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Muted Overdue Task",
                "type_id": type_id,
                "owner_id": admin_id,
                "start_date": "2025-01-08",
                "duration_days": 1,
                "status": "in_progress",
                "reminder_enabled": False,
            },
        )

        # Configure Mattermost channel enabled
        assert (
            admin_c.put(
                "/api/notifications/channels/default_mattermost",
                json={
                    "enabled": True,
                    "config": {
                        "webhook_url": "https://mm.example.com/hooks/live",
                        "channel": "alerts",
                        "username": "WBS",
                    },
                    "schedule_time": "09:00",
                    "days_before_end": 1,
                    "events": ["overdue"],
                },
            ).status_code
            == 200
        )

        # Capture outgoing Mattermost webhook POST requests
        sent_requests: list[dict] = []

        import backend.services.notifiers.mattermost as mm_mod

        def _fake_urlopen(req, timeout=10):
            payload = json.loads(req.data.decode("utf-8"))
            sent_requests.append({"url": req.full_url, "payload": payload})
            return _FakeHttpResp(200, b"ok")

        monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _fake_urlopen)

        # 1st run sends exactly 1 reminder (for t_due only!)
        run1 = admin_c.post("/api/notifications/run")
        assert run1.status_code == 200, run1.text
        assert run1.json() == {"sent": 1, "failed": 0, "skipped": 0}
        assert len(sent_requests) == 1
        assert sent_requests[0]["url"] == "https://mm.example.com/hooks/live"
        assert sent_requests[0]["payload"]["channel"] == "alerts"
        assert "Overdue Alert Task" in sent_requests[0]["payload"]["text"]

        # 2nd run on same day is idempotent -> 0 sent, 1 skipped!
        run2 = admin_c.post("/api/notifications/run")
        assert run2.status_code == 200, run2.text
        assert run2.json() == {"sent": 0, "failed": 0, "skipped": 1}
        assert len(sent_requests) == 1

        # Test send endpoint succeeds (200) and logs event_type='test'
        test_ok = admin_c.post(
            "/api/notifications/channels/default_mattermost/test",
            json={"task_id": t_due["id"], "event_type": "overdue"},
        )
        assert test_ok.status_code == 200, test_ok.text
        assert test_ok.json()["ok"] is True
        assert "Overdue Alert Task" in test_ok.json()["rendered_text"]

        # Logs contain both the sent overdue reminder and the test dispatch
        logs = admin_c.get("/api/notifications/logs").json()["logs"]
        assert len(logs) >= 2
        assert any(
            lg["event_type"] == "overdue" and lg["status"] == "sent" and lg["task_id"] == t_due["id"]
            for lg in logs
        )
        assert any(lg["event_type"] == "test" and lg["status"] == "sent" for lg in logs)

        # Network error on test send -> 502 NOTIFICATION_SEND_FAILED and logged as failed
        def _fail_urlopen(req, timeout=10):
            raise urllib.error.URLError("connection refused")

        monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _fail_urlopen)
        test_fail = admin_c.post(
            "/api/notifications/channels/default_mattermost/test",
            json={"task_id": t_due["id"], "event_type": "overdue"},
        )
        assert_error_code(test_fail, "NOTIFICATION_SEND_FAILED", 502)

        logs_after = admin_c.get("/api/notifications/logs").json()["logs"]
        assert logs_after[0]["status"] == "failed"
        assert logs_after[0]["event_type"] == "test"
