"""Regression tests for defects found in the review of the notification channels (I-04, I-05)."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def test_webhook_url_with_a_bad_port_is_a_config_error_not_a_crash(admin_client: TestClient):
    ch = admin_client.post("/api/notifications/channels", json={"plugin_type": "slack"}).json()["channel"]
    for url in ("https://hooks.example.com:99999/x", "https://hooks.example.com:abc/x"):
        resp = admin_client.put(
            f"/api/notifications/channels/{ch['id']}", json={"config": {"webhook_url": url}}
        )
        assert_error_code(resp, "INVALID_NOTIFICATION_CONFIG", 400)


def test_sender_name_with_separators_stays_one_sender():
    from email.utils import getaddresses

    from backend.services.notifiers.email import SmtpEmailNotifier

    plugin = SmtpEmailNotifier()
    for name in ("Yao, Elvin", "WBS: reminders", 'The "board" bot'):
        msg = plugin.build_message(
            {"to": "a@example.com", "subject": "s", "text": "hello"},
            {"from_address": "wbs@example.com", "from_name": name},
        )
        assert getaddresses([msg["From"]]) == [(name, "wbs@example.com")]


def test_stored_password_is_not_sent_in_clear_or_to_another_server(admin_client: TestClient, monkeypatch):
    import backend.services.notifiers.email as mail

    ch = admin_client.post("/api/notifications/channels", json={"plugin_type": "email"}).json()["channel"]
    url = f"/api/notifications/channels/{ch['id']}"
    config = {
        "smtp_host": "smtp.example.com",
        "smtp_username": "wbs",
        "smtp_password": "relay-secret",
        "from_address": "wbs@example.com",
    }
    assert admin_client.put(url, json={"config": config}).status_code == 200

    # Pointing the channel at another server, port or account needs the password again.
    for change in ({"smtp_host": "mail.other.example"}, {"smtp_port": 465}, {"smtp_username": "someone"}):
        assert_error_code(admin_client.put(url, json={"config": change}), "INVALID_NOTIFICATION_CONFIG", 400)
    # Sending the same values again, an empty port (falls back to the stored default) or the
    # host in another case is not a change.
    same = {"smtp_host": "SMTP.example.com", "smtp_port": None, "smtp_username": "wbs", "smtp_password": ""}
    kept = admin_client.put(url, json={"config": same})
    assert kept.status_code == 200 and kept.json()["channel"]["config"]["smtp_password_set"] is True
    moved = admin_client.put(
        url, json={"config": {"smtp_host": "mail.other.example", "smtp_password": "new"}}
    )
    assert moved.status_code == 200
    # Removing the password while moving is allowed too, and unrelated edits keep it.
    assert admin_client.put(url, json={"config": {"from_name": "Bot"}}).status_code == 200
    cleared = admin_client.put(
        url, json={"config": {"smtp_host": "smtp.example.com", "smtp_password_clear": True}}
    )
    assert cleared.status_code == 200 and cleared.json()["channel"]["config"]["smtp_password_set"] is False

    # A config that reached the database another way (restore) is still not sent without TLS.
    class _Plain:
        logged_in = False

        def __init__(self, *_a, **_k):
            pass

        def login(self, *_a):
            _Plain.logged_in = True

        def close(self):
            pass

    monkeypatch.setattr(mail.smtplib, "SMTP", _Plain)
    results = mail.SmtpEmailNotifier().send_to(
        [{"to": "a@example.com", "subject": "s", "text": "t"}],
        {
            "smtp_host": "smtp.example.com",
            "smtp_port": 25,
            "smtp_security": "none",
            "smtp_username": "wbs",
            "smtp_password": "relay-secret",
            "from_address": "wbs@example.com",
        },
    )
    assert results[0][0] is False and "encryption" in results[0][1] and _Plain.logged_in is False


def test_channel_of_an_unknown_type_does_not_stop_the_others(
    admin_client: TestClient, data_dir: Path, monkeypatch
):
    import backend.services.notifiers.webhooks as hooks

    posted: list[str] = []

    class _Resp:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            return False

        def read(self, *_a):
            return b"ok"

    def _fake(req, timeout=10):
        posted.append(req.full_url)
        return _Resp()

    monkeypatch.setattr(hooks.urllib.request, "urlopen", _fake)
    board = admin_client.post("/api/boards", json={"name": "Due"}).json()["board"]["id"]
    made = admin_client.post(
        f"/api/tasks?board={board}",
        json={
            "kind": "task",
            "name": "Late",
            "owner_id": admin_client.get("/api/auth/me").json()["user"]["id"],
            "start_date": "2026-12-01",
            "duration_days": 1,
        },
    )
    assert made.status_code in (200, 201), made.text

    first = admin_client.get("/api/notifications/channels").json()["channels"][0]
    with sqlite3.connect(data_dir / "wbs.db") as conn:
        conn.execute(
            "UPDATE notification_channels SET plugin_type = 'pager', enabled = 1 WHERE id = ?", (first["id"],)
        )
        conn.commit()
    slack = admin_client.post("/api/notifications/channels", json={"plugin_type": "slack"}).json()["channel"]
    saved = admin_client.put(
        f"/api/notifications/channels/{slack['id']}",
        json={
            "enabled": True,
            "events": ["overdue"],
            "config": {"webhook_url": "https://hooks.slack.com/services/T/B/x", "board_ids": [board]},
        },
    )
    assert saved.status_code == 200, saved.text
    run = admin_client.post("/api/notifications/run")
    assert run.status_code == 200, run.text
    assert run.json()["sent"] == 1 and posted == ["https://hooks.slack.com/services/T/B/x"]


def test_addresses_must_be_ascii_and_a_restore_drops_broken_ones(admin_client: TestClient, data_dir: Path):
    users = {u["username"]: u for u in admin_client.get("/api/users").json()["users"]}
    uid = users["member_a"]["id"]
    assert_error_code(
        admin_client.patch(f"/api/users/{uid}", json={"email": "山田@example.com"}), "INVALID_INPUT", 400
    )

    backup = json.loads(admin_client.get("/api/backup/json").content)
    for user in backup["users"]:
        if user["username"] == "member_a":
            user["email"] = "a@example.com, b@elsewhere.example"
        if user["username"] == "member_b":
            user["email"] = "b@example.com"
    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", json.dumps(backup).encode(), "application/json")},
    )
    assert restored.status_code == 200, restored.text
    with sqlite3.connect(data_dir / "wbs.db") as conn:
        emails = dict(conn.execute("SELECT username, email FROM users").fetchall())
    assert emails["member_a"] == "" and emails["member_b"] == "b@example.com"


def test_slack_links_cannot_ping_people():
    from backend.services.notifiers.markup import to_slack_mrkdwn

    out = to_slack_mrkdwn("- [everyone](!channel) [boss](@U123) [board](https://wbs.example.com/?task=1)")
    assert "<!channel" not in out and "<@U123" not in out
    assert "everyone" in out and "<https://wbs.example.com/?task=1|board>" in out
