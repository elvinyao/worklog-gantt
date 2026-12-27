"""Read-only share links and iCal feeds (S-01 ~ S-03): the only API that answers without a session."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


@pytest.fixture()
def sharing_on(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SHARE_LINKS_ENABLED", "true")


def _create(admin: TestClient, **body) -> dict:
    resp = admin.post("/api/share-links", json={"kind": "view", **body})
    assert resp.status_code == 201, resp.text
    return resp.json()


def test_sharing_is_off_by_default(admin_client: TestClient, client: TestClient):
    assert_error_code(admin_client.post("/api/share-links", json={"kind": "view"}), "SHARING_DISABLED", 403)
    listing = admin_client.get("/api/share-links").json()
    assert listing == {"enabled": False, "links": []}
    assert_error_code(client.get("/api/share/" + "x" * 43 + "/board"), "SHARE_NOT_FOUND", 404)
    assert_error_code(client.get("/api/ical/" + "x" * 43 + ".ics"), "SHARE_NOT_FOUND", 404)


def test_share_link_gives_a_trimmed_board_without_login(
    sharing_on, admin_client: TestClient, client: TestClient, data_dir: Path
):
    board = admin_client.get("/api/board").json()
    target = next(t for t in board["tasks"] if t["kind"] == "task")
    patched = admin_client.patch(
        f"/api/tasks/{target['id']}",
        json={"note": "internal remark", "expected_rev": board["board_rev"]},
    )
    assert patched.status_code == 200, patched.text

    made = _create(admin_client, label="Customer A", expires_in_days=7)
    token = made["token"]
    assert made["path"] == f"/share/{token}" and len(token) >= 40
    assert made["link"]["active"] is True and made["link"]["token_hint"] == token[:4]
    assert "token" not in made["link"] and "token_hash" not in made["link"]

    shared = client.get(f"/api/share/{token}/board")
    assert shared.status_code == 200, shared.text
    body = shared.json()
    assert body["shared"] is True and len(body["tasks"]) == len(board["tasks"])
    assert "internal remark" not in shared.text
    for task in body["tasks"]:
        assert task["note"] == "" and task["custom_fields"] == []
        assert "reminder_note" not in task and "links" not in task
    for user in body["users"]:
        assert set(user) == {"id", "username", "display_name", "role", "color"} and user["username"] == ""
    assert "sync_config" not in body and body["boards"] == []

    # The page itself is the app shell, never cached and never sending the address on.
    page = client.get(f"/share/{token}")
    assert page.status_code == 200 and "text/html" in page.headers["content-type"]
    assert page.headers["cache-control"] == "no-store"
    assert page.headers["referrer-policy"] == "no-referrer"

    # The link opens nothing else.
    assert client.get("/api/board").status_code == 401
    assert client.get("/api/share-links").status_code == 401

    # Only a hash of the token is stored.
    with sqlite3.connect(data_dir / "wbs.db") as conn:
        row = conn.execute("SELECT * FROM share_links").fetchone()
    assert token not in [str(v) for v in row]

    # Access audit: counted on every request, logged once per address and day.
    assert client.get(f"/api/share/{token}/board").status_code == 200
    link = admin_client.get("/api/share-links").json()["links"][0]
    assert link["use_count"] == 2 and link["last_used_at"]
    logs = admin_client.get("/api/admin/audit-logs?limit=100").json()["logs"]
    actions = [lg["action"] for lg in logs]
    assert actions.count("share_link_access") == 1 and actions.count("create_share_link") == 1


def test_revoked_expired_and_wrong_kind_links_answer_404(
    sharing_on, admin_client: TestClient, client: TestClient, data_dir: Path, monkeypatch
):
    made = _create(admin_client)
    token, link_id = made["token"], made["link"]["id"]
    assert client.get(f"/api/share/{token}/board").status_code == 200
    # A view link is not a calendar feed, and the other way round.
    assert_error_code(client.get(f"/api/ical/{token}.ics"), "SHARE_NOT_FOUND", 404)

    # Another board's id does not reach the link.
    other = admin_client.post("/api/boards", json={"name": "Other"}).json()["board"]["id"]
    assert admin_client.delete(f"/api/share-links/{link_id}?board={other}").status_code == 404
    assert admin_client.get(f"/api/share-links?board={other}").json()["links"] == []

    revoked = admin_client.delete(f"/api/share-links/{link_id}")
    assert revoked.status_code == 200 and revoked.json()["link"]["active"] is False
    assert_error_code(client.get(f"/api/share/{token}/board"), "SHARE_NOT_FOUND", 404)

    second = _create(admin_client, expires_in_days=1)
    assert client.get(f"/api/share/{second['token']}/board").status_code == 200
    with sqlite3.connect(data_dir / "wbs.db") as conn:
        conn.execute(
            "UPDATE share_links SET expires_at = ? WHERE id = ?",
            (datetime(2020, 1, 1, tzinfo=UTC).isoformat(timespec="seconds"), second["link"]["id"]),
        )
        conn.commit()
    assert_error_code(client.get(f"/api/share/{second['token']}/board"), "SHARE_NOT_FOUND", 404)
    assert admin_client.get("/api/share-links").json()["links"][0]["active"] is False

    # Switching the feature off closes every link at once, and revoking still works.
    third = _create(admin_client)
    monkeypatch.setenv("SHARE_LINKS_ENABLED", "false")
    assert_error_code(client.get(f"/api/share/{third['token']}/board"), "SHARE_NOT_FOUND", 404)
    assert admin_client.delete(f"/api/share-links/{third['link']['id']}").status_code == 200


def test_share_link_validation_and_rbac(sharing_on, admin_client: TestClient, user_client: TestClient):
    assert user_client.get("/api/share-links").status_code == 403
    assert user_client.post("/api/share-links", json={"kind": "view"}).status_code == 403
    assert user_client.delete("/api/share-links/1").status_code == 403
    for bad in (
        {"kind": "edit"},
        {"kind": "view", "expires_in_days": 0},
        {"kind": "view", "expires_in_days": 99999},
        {"kind": "view", "expires_in_days": True},
        {"kind": "view", "owner_id": 1},
        {"kind": "ical", "owner_id": 999999},
        {"kind": "view", "label": "x" * 61},
    ):
        assert_error_code(admin_client.post("/api/share-links", json=bad), "INVALID_INPUT", 400)
    assert admin_client.post("/api/share-links?board=999", json={"kind": "view"}).status_code == 404
    assert admin_client.delete("/api/share-links/999").status_code == 404


def test_wrong_tokens_are_rate_limited(sharing_on, admin_client: TestClient, client: TestClient):
    token = _create(admin_client)["token"]
    for i in range(20):
        assert client.get(f"/api/share/{'w' * 40}{i:03d}/board").status_code == 404
    assert_error_code(client.get(f"/api/share/{'w' * 43}/board"), "RATE_LIMITED", 429)
    # Behind a proxy every visitor shares one address: guessing must not close valid links.
    assert client.get(f"/api/share/{token}/board").status_code == 200


def test_rate_tables_forget_idle_addresses_and_cap_requests(sharing_on):
    from backend.api import share
    from backend.core.errors import AppError

    share.reset_share_rate_limiter()
    for i in range(share._SWEEP_ABOVE + 50):
        share._check_rate(f"10.0.{i // 250}.{i % 250}", now=1000.0)
        share._record_miss(f"10.1.{i // 250}.{i % 250}", now=1000.0)
    assert len(share._HITS) > share._SWEEP_ABOVE
    # A window later one more request sweeps everything that went quiet.
    share._check_rate("192.0.2.1", now=1000.0 + share._WINDOW_SECONDS + 1)
    share._record_miss("192.0.2.1", now=1000.0 + share._WINDOW_SECONDS + 1)
    assert len(share._HITS) == 1 and len(share._MISSES) == 1

    for _ in range(share._MAX_REQUESTS_PER_WINDOW):
        share._check_rate("192.0.2.1", now=2000.0)
    try:
        share._check_rate("192.0.2.1", now=2000.0)
        raise AssertionError("expected RATE_LIMITED")
    except AppError as exc:
        assert exc.status_code == 429
    share.reset_share_rate_limiter()


def test_archived_board_links_stop_and_only_owners_on_the_board_are_listed(
    sharing_on, admin_client: TestClient, client: TestClient
):
    board = admin_client.post("/api/boards", json={"name": "Side"}).json()["board"]["id"]
    me = admin_client.get("/api/auth/me").json()["user"]["id"]
    made = admin_client.post(
        f"/api/tasks?board={board}",
        json={"kind": "task", "name": "Only", "owner_id": me, "start_date": "2026-12-07", "duration_days": 1},
    )
    assert made.status_code in (200, 201), made.text
    link = admin_client.post(f"/api/share-links?board={board}", json={"kind": "view"}).json()
    shared = client.get(f"/api/share/{link['token']}/board")
    assert shared.status_code == 200 and shared.headers["cache-control"] == "no-store"
    # The instance has four people; this board shows only the one who owns a task on it.
    assert [u["id"] for u in shared.json()["users"]] == [me]
    assert shared.json()["dependencies"] == []

    assert admin_client.post(f"/api/boards/{board}/archive").status_code == 200
    assert_error_code(client.get(f"/api/share/{link['token']}/board"), "SHARE_NOT_FOUND", 404)
    assert_error_code(
        admin_client.post(f"/api/share-links?board={board}", json={"kind": "view"}), "BOARD_ARCHIVED", 409
    )
    # Closing a link is still possible.
    assert admin_client.delete(f"/api/share-links/{link['link']['id']}?board={board}").status_code == 200


def test_share_tokens_are_masked_in_logs():
    from backend.main import mask_share_token

    token = "KUkV5au3MaYBbpLkMkpGC9GrCArzT6s3T79vt_93uOo"
    assert mask_share_token(f"/share/{token}") == "/share/***"
    assert mask_share_token(f"/api/share/{token}/board") == "/api/share/***/board"
    assert mask_share_token(f"/api/ical/{token}.ics?x=1") == "/api/ical/***.ics?x=1"
    assert mask_share_token("/api/share-links") == "/api/share-links"
    assert mask_share_token("/api/board") == "/api/board"


def test_ics_skips_a_task_it_cannot_read():
    from backend.domain.ical_export import build_tasks_ics
    from backend.domain.scheduler import WorkingCalendar

    cal = WorkingCalendar(holidays=frozenset(), workdays=frozenset(), work_week=frozenset(range(5)))
    base = {"kind": "task", "parent_id": None, "status": "todo", "progress": 0, "owner_id": None}
    text = build_tasks_ics(
        [
            {**base, "id": "bad", "name": "Broken", "start_date": "not-a-date", "duration_days": 1},
            {**base, "id": "ok", "name": "Fine", "start_date": "2026-12-07", "duration_days": 1},
        ],
        cal,
        calendar_name="Main",
    )
    assert text.count("BEGIN:VEVENT") == 1 and "UID:ok@wbs-gantt" in text


def test_ical_feed_lists_tasks_as_all_day_events(sharing_on, admin_client: TestClient, client: TestClient):
    board = admin_client.get("/api/board").json()
    tasks = [t for t in board["tasks"] if t["kind"] == "task"]
    owner_id = next(t["owner_id"] for t in tasks if t["owner_id"] is not None)
    mine = [t for t in tasks if t["owner_id"] == owner_id]
    assert 0 < len(mine) < len(tasks)

    everyone = admin_client.post("/api/share-links", json={"kind": "ical"}).json()
    one = admin_client.post("/api/share-links", json={"kind": "ical", "owner_id": owner_id}).json()
    assert everyone["path"] == f"/api/ical/{everyone['token']}.ics"

    feed = client.get(everyone["path"])
    assert feed.status_code == 200 and feed.headers["content-type"].startswith("text/calendar")
    text = feed.text
    assert text.startswith("BEGIN:VCALENDAR\r\n") and text.endswith("END:VCALENDAR\r\n")
    assert text.count("BEGIN:VEVENT") == len(tasks)
    first = tasks[0]
    assert f"UID:{first['id']}@wbs-gantt" in text
    assert f"DTSTART;VALUE=DATE:{first['start_date'].replace('-', '')}" in text
    assert all(len(line.encode()) <= 75 for line in text.split("\r\n"))

    own = client.get(one["path"])
    assert own.status_code == 200 and own.text.count("BEGIN:VEVENT") == len(mine)
    # A calendar feed is not a view link.
    assert_error_code(client.get(f"/api/share/{one['token']}/board"), "SHARE_NOT_FOUND", 404)


def test_ics_escaping_folding_and_exclusive_end():
    from backend.domain.ical_export import build_tasks_ics
    from backend.domain.scheduler import WorkingCalendar

    cal = WorkingCalendar(holidays=frozenset(), workdays=frozenset(), work_week=frozenset({0, 1, 2, 3, 4}))
    tasks = [
        {"id": "g1", "kind": "group", "parent_id": None, "name": "Group; one", "start_date": "2026-12-07",
         "duration_days": 5, "status": "todo", "progress": 0, "owner_id": None, "is_milestone": False},
        {"id": "t1", "kind": "task", "parent_id": "g1", "name": "Design, review\nline two " + "長" * 40,
         "start_date": "2026-12-11", "duration_days": 2, "status": "in_progress", "progress": 40,
         "owner_id": 7, "is_milestone": False, "note": "never exported"},
    ]  # fmt: skip
    text = build_tasks_ics(
        tasks,
        cal,
        calendar_name="Main",
        users_by_id={7: {"display_name": "Aki"}},
        now=datetime(2026, 12, 1, 9, 0, tzinfo=UTC),
    )
    unfolded = text.replace("\r\n ", "")
    assert unfolded.count("BEGIN:VEVENT") == 1  # the group is not an event
    assert "SUMMARY:Design\\, review\\nline two " in unfolded
    # Friday + 2 working days ends on Monday; DTEND is the day after.
    assert "DTSTART;VALUE=DATE:20261211" in unfolded and "DTEND;VALUE=DATE:20261215" in unfolded
    assert "DESCRIPTION:In progress (40%) / Group\\; one / Aki" in unfolded
    assert "DTSTAMP:20261201T090000Z" in unfolded and "never exported" not in text
    lines = text.split("\r\n")
    assert all(len(line.encode()) <= 75 for line in lines)
    assert all(line.encode().decode() == line for line in lines)  # no character split by folding


def test_share_links_do_not_survive_a_json_restore(sharing_on, admin_client: TestClient, client: TestClient):
    token = _create(admin_client)["token"]
    exported = admin_client.get("/api/backup/json")
    assert exported.status_code == 200 and token not in exported.text
    restored = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("backup.json", exported.content, "application/json")},
    )
    assert restored.status_code == 200, restored.text
    assert_error_code(client.get(f"/api/share/{token}/board"), "SHARE_NOT_FOUND", 404)
