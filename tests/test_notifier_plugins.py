"""Notification channels beyond Mattermost: Slack, Teams, generic webhook, per-owner e-mail (I-04, I-05)."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

DIGEST = (
    "### 📅 WBS reminders (2027-06-07)  [Board](https://wbs.example.com/?board=2)\n"
    "\n"
    "@kang\n"
    "\n"
    "| Type | Parent task | Task |\n"
    "| :--- | :--- | :--- |\n"
    "| ⏰ Overdue | Launch \\| v2 | [Fix \\[API\\] <b>](https://wbs.example.com/?board=2&task=t1)"
    " (ask Bob) |\n"
    "| 🚀 Start | － | Plain & simple |\n"
)


class _Resp:
    status = 200

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return b"ok"


def test_digest_markup_for_slack_teams_plain_and_html():
    from backend.services.notifiers.markup import to_html, to_plain, to_slack_mrkdwn, to_teams_card

    slack = to_slack_mrkdwn(DIGEST)
    assert (
        slack.splitlines()[0] == "*📅 WBS reminders (2027-06-07)*  <https://wbs.example.com/?board=2|Board>"
    )
    assert (
        "• ⏰ Overdue · Launch | v2 · <https://wbs.example.com/?board=2&task=t1|Fix [API] &lt;b&gt;>"
        " (ask Bob)" in slack
    )
    assert "• 🚀 Start · － · Plain &amp; simple" in slack
    assert "| :---" not in slack and "Parent task" not in slack, (
        "a table header is dropped, rows become bullets"
    )

    plain = to_plain(DIGEST)
    assert (
        "- ⏰ Overdue · Launch | v2 · Fix [API] <b> (https://wbs.example.com/?board=2&task=t1) (ask Bob)"
        in plain
    )

    card = to_teams_card(DIGEST)
    assert card["type"] == "message"
    content = card["attachments"][0]["content"]
    assert card["attachments"][0]["contentType"] == "application/vnd.microsoft.card.adaptive"
    assert content["type"] == "AdaptiveCard" and content["body"][0]["weight"] == "Bolder"
    assert any("- ⏰ Overdue" in b["text"] and "\r- 🚀 Start" in b["text"] for b in content["body"])

    page = to_html(DIGEST)
    assert '<a href="https://wbs.example.com/?board=2&amp;task=t1">Fix [API] &lt;b&gt;</a>' in page
    assert "<th " in page and "Plain &amp; simple" in page and "<b>" not in page
    assert 'href="#"' in to_html("[x](javascript:alert(1))"), "only http(s) links survive"


def _add_channel(client: TestClient, plugin_type: str, name: str = "") -> dict:
    res = client.post("/api/notifications/channels", json={"plugin_type": plugin_type, "name": name})
    assert res.status_code == 201, res.text
    return res.json()["channel"]


def test_channel_create_delete_limits_and_rbac(admin_client: TestClient, user_client: TestClient):
    plugins = {p["plugin_type"]: p for p in admin_client.get("/api/notifications/plugins").json()["plugins"]}
    assert set(plugins) == {"mattermost", "slack", "teams", "webhook", "email"}
    assert plugins["email"]["per_owner"] is True and plugins["slack"]["per_owner"] is False

    slack = _add_channel(admin_client, "slack")
    assert slack["name"] == "Slack" and slack["enabled"] is False and slack["config"]["board_ids"] == []
    assert slack["config"]["language"] == "ja"
    english = admin_client.post(
        "/api/notifications/channels", json={"plugin_type": "teams", "language": "en"}
    )
    assert english.json()["channel"]["config"]["language"] == "en"
    assert (
        admin_client.delete(f"/api/notifications/channels/{english.json()['channel']['id']}").status_code
        == 200
    )
    assert_error_code(
        admin_client.post("/api/notifications/channels", json={"plugin_type": "pager"}),
        "INVALID_NOTIFICATION_CONFIG",
        400,
    )
    assert user_client.post("/api/notifications/channels", json={"plugin_type": "slack"}).status_code == 403
    assert user_client.delete(f"/api/notifications/channels/{slack['id']}").status_code == 403

    # Enabling needs an address, and the outbound guard applies to every webhook plugin.
    url = f"/api/notifications/channels/{slack['id']}"
    assert_error_code(admin_client.put(url, json={"enabled": True}), "INVALID_NOTIFICATION_CONFIG", 400)
    blocked = admin_client.put(url, json={"config": {"webhook_url": "http://169.254.169.254/latest"}})
    assert_error_code(blocked, "INVALID_NOTIFICATION_CONFIG", 400)

    for _ in range(8):
        _add_channel(admin_client, "webhook")
    assert_error_code(
        admin_client.post("/api/notifications/channels", json={"plugin_type": "teams"}), "CHANNEL_LIMIT", 400
    )

    channels = admin_client.get("/api/notifications/channels").json()["channels"]
    assert len(channels) == 10
    for ch in channels[1:]:
        assert admin_client.delete(f"/api/notifications/channels/{ch['id']}").status_code == 200
    assert_error_code(
        admin_client.delete(f"/api/notifications/channels/{channels[0]['id']}"), "LAST_CHANNEL", 400
    )
    assert admin_client.delete("/api/notifications/channels/nope").status_code == 404


def _due_board(client: TestClient) -> int:
    """A board with one overdue task per owner (admin, member_a, member_b)."""
    board = client.post("/api/boards", json={"name": "Due"}).json()["board"]["id"]
    users = {u["username"]: u["id"] for u in client.get("/api/users").json()["users"]}
    for i, name in enumerate(("admin", "member_a", "member_b")):
        made = client.post(
            f"/api/tasks?board={board}",
            json={
                "kind": "task",
                "name": f"Late for {name}",
                "owner_id": users[name],
                "start_date": f"2026-12-0{i + 1}",
                "duration_days": 1,
            },
        )
        assert made.status_code in (200, 201), made.text
    return board


def test_slack_teams_and_generic_webhook_bodies(admin_client: TestClient, monkeypatch):
    import backend.services.notifiers.webhooks as hooks

    board = _due_board(admin_client)
    sent: dict[str, dict] = {}

    def _fake(req, timeout=10):
        sent[req.full_url] = json.loads(req.data.decode("utf-8"))
        return _Resp()

    monkeypatch.setattr(hooks.urllib.request, "urlopen", _fake)
    for plugin_type in ("slack", "teams", "webhook"):
        ch = _add_channel(admin_client, plugin_type)
        saved = admin_client.put(
            f"/api/notifications/channels/{ch['id']}",
            json={
                "enabled": True,
                "events": ["overdue"],
                "config": {
                    "webhook_url": f"https://hooks.example.com/{plugin_type}",
                    "board_url": "https://wbs.example.com/",
                    "language": "en",
                    "board_ids": [board],
                },
            },
        )
        assert saved.status_code == 200, saved.text

    run = admin_client.post("/api/notifications/run")
    assert run.status_code == 200 and run.json()["sent"] == 9 and run.json()["failed"] == 0, run.text

    slack = sent["https://hooks.example.com/slack"]
    assert set(slack) == {"text"} and "*📅 WBS reminders" in slack["text"]
    assert "|Late for member_a>" in slack["text"] and "| :---" not in slack["text"]

    teams = sent["https://hooks.example.com/teams"]
    blocks = teams["attachments"][0]["content"]["body"]
    assert any("Late for member_b" in b["text"] for b in blocks)

    generic = sent["https://hooks.example.com/webhook"]
    assert generic["source"] == "wbs-gantt" and "| :---" in generic["text"]
    assert "Late for admin" in generic["plain_text"] and "| :---" not in generic["plain_text"]

    # The test button uses the same body builder.
    slack_id = next(
        c["id"]
        for c in admin_client.get("/api/notifications/channels").json()["channels"]
        if c["plugin_type"] == "slack"
    )
    sent.clear()
    assert admin_client.post(f"/api/notifications/channels/{slack_id}/test").status_code == 200
    assert "text" in sent["https://hooks.example.com/slack"]


class _FakeSmtp:
    instances: list[_FakeSmtp] = []
    fail_for: set[str] = set()

    def __init__(self, host, port, timeout=None, context=None):
        self.host, self.port = host, port
        self.tls = False
        self.login_args: tuple[str, str] | None = None
        self.messages: list = []
        self.closed = False
        _FakeSmtp.instances.append(self)

    def starttls(self, context=None):
        self.tls = True

    def login(self, user, password):
        self.login_args = (user, password)

    def send_message(self, msg):
        import smtplib

        if msg["To"] in _FakeSmtp.fail_for:
            raise smtplib.SMTPRecipientsRefused({msg["To"]: (550, b"no such user")})
        self.messages.append(msg)

    def quit(self):
        self.closed = True

    def close(self):
        self.closed = True


def test_email_channel_sends_each_owner_their_own_tasks(
    admin_client: TestClient, monkeypatch, data_dir: Path
):
    import backend.services.notifiers.email as mail

    _FakeSmtp.instances, _FakeSmtp.fail_for = [], set()
    monkeypatch.setattr(mail.smtplib, "SMTP", _FakeSmtp)
    board = _due_board(admin_client)

    # Addresses are kept per user, shown to administrators only, and validated.
    users = {u["username"]: u for u in admin_client.get("/api/users").json()["users"]}
    assert users["member_a"]["email"] == ""
    bad = admin_client.patch(f"/api/users/{users['member_a']['id']}", json={"email": "not an address"})
    assert_error_code(bad, "INVALID_INPUT", 400)
    for name in ("admin", "member_a"):
        ok = admin_client.patch(f"/api/users/{users[name]['id']}", json={"email": f"{name}@example.com"})
        assert ok.status_code == 200 and ok.json()["user"]["email"] == f"{name}@example.com"
    assert all("email" not in u for u in admin_client.get(f"/api/board?board={board}").json()["users"])
    with TestClient(admin_client.app) as member:
        assert (
            member.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )
        assert all("email" not in u for u in member.get("/api/users").json()["users"])

    ch = _add_channel(admin_client, "email", "Mail")
    url = f"/api/notifications/channels/{ch['id']}"
    config = {
        "smtp_host": "smtp.example.com",
        "smtp_username": "wbs",
        "smtp_password": "s3cret-relay",
        "from_address": "wbs@example.com",
        "from_name": "WBS Gantt",
        "board_url": "https://wbs.example.com/",
        "language": "en",
        "board_ids": [board],
    }
    assert_error_code(
        admin_client.put(url, json={"enabled": True, "config": {**config, "from_address": ""}}),
        "INVALID_NOTIFICATION_CONFIG",
        400,
    )
    assert_error_code(
        admin_client.put(url, json={"config": {"smtp_host": "127.0.0.1"}}), "INVALID_NOTIFICATION_CONFIG", 400
    )
    assert_error_code(
        admin_client.put(url, json={"enabled": True, "config": {**config, "smtp_security": "none"}}),
        "INVALID_NOTIFICATION_CONFIG",
        400,
    )
    saved = admin_client.put(url, json={"enabled": True, "events": ["overdue"], "config": config})
    assert saved.status_code == 200, saved.text

    # The password is stored but never comes back; saving without it keeps it.
    shown = saved.json()["channel"]["config"]
    assert shown["smtp_password"] == "" and shown["smtp_password_set"] is True and shown["smtp_port"] == 587
    assert "s3cret-relay" not in admin_client.get("/api/notifications/channels").text
    again = admin_client.put(url, json={"config": {"smtp_password": "", "from_name": "WBS"}})
    assert again.json()["channel"]["config"]["smtp_password_set"] is True
    with sqlite3.connect(data_dir / "wbs.db") as conn:
        stored = json.loads(
            conn.execute(
                "SELECT config_json FROM notification_channels WHERE id = ?", (ch["id"],)
            ).fetchone()[0]
        )
    assert stored["smtp_password"] == "s3cret-relay" and "smtp_password_set" not in stored

    # member_b has no address: skipped, not failed. One connection carries both messages.
    run = admin_client.post("/api/notifications/run")
    assert run.json() == {"sent": 2, "failed": 0, "skipped": 1}, run.text
    smtp = _FakeSmtp.instances[-1]
    assert (smtp.host, smtp.port, smtp.tls, smtp.closed) == ("smtp.example.com", 587, True, True)
    assert smtp.login_args == ("wbs", "s3cret-relay")
    by_to = {m["To"]: m for m in smtp.messages}
    assert set(by_to) == {"admin@example.com", "member_a@example.com"}
    mine = by_to["member_a@example.com"]
    assert mine["From"] == "WBS <wbs@example.com>" and mine["Subject"].startswith("WBS reminders (")
    text = mine.get_body(preferencelist=("plain",)).get_content()
    page = mine.get_body(preferencelist=("html",)).get_content()
    assert "Late for member_a" in text and "Late for admin" not in text and "Late for member_b" not in text
    assert "<table" in page and "Late for member_a</a>" in page

    # Already sent today: nothing goes out twice; member_b is still without an address.
    assert admin_client.post("/api/notifications/run").json() == {"sent": 0, "failed": 0, "skipped": 3}

    # A refused recipient fails only that owner's tasks.
    admin_client.patch(f"/api/users/{users['member_b']['id']}", json={"email": "gone@example.com"})
    _FakeSmtp.fail_for = {"gone@example.com"}
    assert admin_client.post("/api/notifications/run").json() == {"sent": 0, "failed": 1, "skipped": 2}
    logs = admin_client.get("/api/notifications/logs").json()["logs"]
    assert any(lg["status"] == "failed" and "gone@example.com" in lg["error_detail"] for lg in logs)

    # The test button mails the administrator who pressed it; clearing the password works.
    _FakeSmtp.fail_for = set()
    assert admin_client.post(f"{url}/test").status_code == 200
    assert _FakeSmtp.instances[-1].messages[0]["To"] == "admin@example.com"
    admin_client.patch(f"/api/users/{users['admin']['id']}", json={"email": ""})
    assert_error_code(admin_client.post(f"{url}/test"), "EMAIL_REQUIRED", 400)
    cleared = admin_client.put(url, json={"config": {"smtp_password_clear": True, "smtp_username": ""}})
    assert cleared.json()["channel"]["config"]["smtp_password_set"] is False

    # A server that cannot be reached fails every message of the run, with the reason logged.
    def _refuse(*a, **k):
        raise OSError("connection refused")

    monkeypatch.setattr(mail.smtplib, "SMTP", _refuse)
    admin_client.patch(f"/api/users/{users['admin']['id']}", json={"email": "admin@example.com"})
    failed = admin_client.post(f"{url}/test")
    assert_error_code(failed, "NOTIFICATION_SEND_FAILED", 502)
    assert "connection refused" in failed.json()["detail"]


def test_email_addresses_survive_json_backup_and_schema_upgrade(admin_client: TestClient, data_dir: Path):
    users = {u["username"]: u for u in admin_client.get("/api/users").json()["users"]}
    admin_client.patch(f"/api/users/{users['member_a']['id']}", json={"email": "a@example.com"})
    exported = admin_client.get("/api/backup/json")
    assert exported.status_code == 200
    payload = exported.json()
    assert next(u for u in payload["users"] if u["username"] == "member_a")["email"] == "a@example.com"

    admin_client.patch(f"/api/users/{users['member_a']['id']}", json={"email": ""})
    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("b.json", json.dumps(payload).encode("utf-8"), "application/json")},
    )
    assert restored.status_code == 200, restored.text
    with sqlite3.connect(data_dir / "wbs.db") as conn:
        assert (
            conn.execute("SELECT email FROM users WHERE username = 'member_a'").fetchone()[0]
            == "a@example.com"
        )
