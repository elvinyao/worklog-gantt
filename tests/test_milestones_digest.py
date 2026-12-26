"""Tests for milestones, today-anchored child placement, Mattermost daily digest, and no-cache headers."""

from __future__ import annotations

import json
from datetime import date

from backend.core.config import today_in_tz
from backend.domain.reminders import run_reminder_check
from backend.domain.scheduler import next_working_day, place_child, shift_working_days
from fastapi.testclient import TestClient


class _OkHttpResp:
    status = 200

    def read(self, n: int = -1) -> bytes:
        return b"ok"

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _clear_board(admin_client: TestClient) -> None:
    board = admin_client.get("/api/board").json()
    for t in [x for x in board["tasks"] if x["parent_id"] is None]:
        assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200


def _ids(admin_client: TestClient) -> tuple[dict[str, int], list[int]]:
    board = admin_client.get("/api/board").json()
    users = {u["username"]: u["id"] for u in board["users"]}
    type_ids = [tp["id"] for tp in board["task_types"]]
    return users, type_ids


def test_static_assets_and_index_have_no_cache_headers(client: TestClient):
    for path in ("/", "/static/js/app.js", "/static/styles/main.css"):
        resp = client.get(path)
        assert resp.status_code == 200, f"{path} failed: {resp.status_code}"
        cc = resp.headers.get("cache-control", "").lower()
        assert "no-cache" in cc, f"Expected Cache-Control: no-cache on {path}, got {cc!r}"


def test_place_child_anchors_to_today_clamped_within_parent():
    holidays: set[str] = set()
    parent = {
        "id": "g1",
        "kind": "group",
        "parent_id": None,
        "start_date": "2028-06-05",  # Mon
        "duration_days": 10,  # Mon 2028-06-05 .. Fri 2028-06-16
        "lanes": 1,
    }

    # Case 1: anchor (today) inside parent -> starts at anchor (snapped to next working day)
    lane, s = place_child([parent], "g1", 2, holidays, anchor_date=date(2028, 6, 8), prefer_top=True)
    assert lane == 0
    assert s == date(2028, 6, 8)

    # Case 1b: anchor falls on Saturday -> snaps to Monday inside parent
    _, s_weekend = place_child([parent], "g1", 2, holidays, anchor_date=date(2028, 6, 10), prefer_top=True)
    assert s_weekend == date(2028, 6, 12)

    # Case 2: anchor before parent start -> starts at parent start
    _, s_future_parent = place_child(
        [parent], "g1", 3, holidays, anchor_date=date(2028, 5, 20), prefer_top=True
    )
    assert s_future_parent == date(2028, 6, 5)

    # Case 3: anchor after parent end (or insufficient tail room) -> latest valid start inside parent
    _, s_past_parent = place_child([parent], "g1", 3, holidays, anchor_date=date(2028, 7, 1), prefer_top=True)
    # Last 3 working days of [06-05..06-16] are Wed 06-14, Thu 06-15, Fri 06-16
    assert s_past_parent == date(2028, 6, 14)

    # Case 4: anchor after parent end AND last slot on lane 0 is occupied -> must fall back
    # to the NEAREST free slot before the end (2028-06-15), NOT jump back to parent start (06-05)!
    blocker = {
        "id": "c_end",
        "kind": "task",
        "parent_id": "g1",
        "start_date": "2028-06-16",
        "duration_days": 1,
        "lane_index": 0,
    }
    lane_busy, s_busy = place_child(
        [parent, blocker],
        "g1",
        1,
        holidays,
        lane_index=0,
        anchor_date=date(2028, 7, 1),
    )
    assert lane_busy == 0
    assert s_busy == date(2028, 6, 15)


def test_api_create_child_defaults_start_date_to_today_not_old_parent_start(admin_client: TestClient):
    _clear_board(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    users, type_ids = _ids(admin_client)

    today = today_in_tz()
    today_wd = next_working_day(today, set())
    parent_start = shift_working_days(today_wd, -5, set())

    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Spanning Parent",
            "owner_id": users["admin"],
            "start_date": parent_start.isoformat(),
            "duration_days": 12,
        },
    ).json()["task"]

    # Create child without specifying start_date -> should anchor at today (not parent_start!)
    child = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "New Child Today",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "duration_days": 2,
        },
    ).json()["task"]
    assert child["start_date"] == today_wd.isoformat()
    assert child["start_date"] != parent_start.isoformat()


def test_milestone_crud_templates_and_legacy_backup_compat(admin_client: TestClient):
    _clear_board(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    users, type_ids = _ids(admin_client)

    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "RLS Release Group",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 5,
            "is_milestone": True,  # groups are forced to is_milestone=False
        },
    ).json()["task"]
    assert g["is_milestone"] is False

    ms = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "RLS当日",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-09",
            "duration_days": 1,
            "is_milestone": True,
        },
    ).json()["task"]
    assert ms["is_milestone"] is True

    # Toggle off and back on via PATCH
    ms_off = admin_client.patch(f"/api/tasks/{ms['id']}", json={"is_milestone": False}).json()["task"]
    assert ms_off["is_milestone"] is False
    ms_on = admin_client.patch(f"/api/tasks/{ms['id']}", json={"is_milestone": True}).json()["task"]
    assert ms_on["is_milestone"] is True

    # Save parent group as template and apply it -> child keeps is_milestone=True
    tpl = admin_client.post(
        f"/api/templates/from-group/{g['id']}",
        json={"name": "RLS Template"},
    ).json()["template"]
    assert tpl["children"][0]["is_milestone"] is True

    applied = admin_client.post(
        f"/api/templates/{tpl['id']}/apply",
        json={"start_date": "2028-06-19"},
    ).json()
    new_group = applied["group"]
    new_children = [t for t in applied["tasks"] if t["parent_id"] == new_group["id"]]
    assert len(new_children) == 1
    assert new_children[0]["is_milestone"] is True

    # JSON v2 export preserves is_milestone; legacy JSON missing is_milestone restores safely as False
    exported_resp = admin_client.get("/api/backup/json")
    assert exported_resp.status_code == 200, exported_resp.text
    exported = exported_resp.json()
    ms_in_export = next(t for t in exported["tasks"] if t["id"] == ms["id"])
    assert ms_in_export["is_milestone"] is True

    legacy_payload = json.loads(json.dumps(exported))
    for t in legacy_payload["tasks"]:
        t.pop("is_milestone", None)
    restore_r = admin_client.post(
        "/api/backup/restore/json",
        files={"file": ("legacy.json", json.dumps(legacy_payload).encode("utf-8"), "application/json")},
    )
    assert restore_r.status_code == 200, restore_r.text
    restored_board = admin_client.get("/api/board").json()
    assert all(t["is_milestone"] is False for t in restored_board["tasks"])


def test_mattermost_daily_digest_single_post_parent_info_milestone_and_once_per_day(
    admin_client: TestClient, monkeypatch
):
    import backend.services.notifiers.mattermost as mm_mod

    _clear_board(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    users, type_ids = _ids(admin_client)

    assert (
        admin_client.patch(
            f"/api/users/{users['member_a']}",
            json={"chat_handle": "@alice_rls"},
        ).status_code
        == 200
    )

    # Parent group spanning 2025-01-06 .. 2025-01-10 (5 wd)
    parent = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "指摘一括登録メッセージ改善",
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 5,
        },
    ).json()["task"]

    # Overdue child milestone + overdue regular child under the same parent
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": parent["id"],
            "name": "RLS当日",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2025-01-10",
            "duration_days": 1,
            "status": "in_progress",
            "progress": 20,
            "is_milestone": True,
            "reminder_note": "18:00までにリリース確認",
        },
    )
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": parent["id"],
            "name": "開発 (HTTPClient)",
            "type_id": type_ids[1],
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 3,
            "status": "in_progress",
            "progress": 60,
        },
    )

    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={
                "enabled": True,
                "config": {
                    "webhook_url": "https://mm.example.com/hooks/digest",
                    "board_url": "https://wbs.example.com",
                },
                "schedule_time": "00:00",
                "events": ["overdue", "end_today"],
            },
        ).status_code
        == 200
    )

    sent_texts: list[str] = []

    def _capture_urlopen(req, timeout=10):
        sent_texts.append(json.loads(req.data.decode("utf-8"))["text"])
        return _OkHttpResp()

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _capture_urlopen)

    # Scheduled check (force=False): combines parent + 2 children into 1 single digest POST!
    res1 = run_reminder_check(force=False, today_override="2026-12-21")
    assert res1["sent"] == 3
    assert res1["failed"] == 0
    assert len(sent_texts) == 1

    msg = sent_texts[0]
    assert "### 📅 WBS リマインド (2026-12-21)  [ボード](https://wbs.example.com)" in msg
    assert "| 区分 | 親タスク | タスク |" in msg
    assert "🚨 超過" in msg
    assert "🚩 RLS当日" in msg
    assert "@alice_rls" in msg
    assert "開発 (HTTPClient)" in msg
    # Child tasks show concise parent name; parent task itself (no parent) uses fullwidth －
    assert "| 🚨 超過 | 指摘一括登録メッセージ改善 | [🚩 RLS当日]" in msg
    assert "| 🚨 超過 | － | [指摘一括登録メッセージ改善]" in msg
    # No verbose secondary labels (dates, progress, 親タスク:, 担当:)
    assert "進捗" not in msg
    assert "親タスク:" not in msg
    assert "18:00までにリリース確認" in msg

    # Adding another overdue task later the SAME day MUST NOT trigger a 2nd scheduled message!
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Late Added Overdue Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-08",
            "duration_days": 1,
            "status": "in_progress",
        },
    )
    res2 = run_reminder_check(force=False, today_override="2026-12-21")
    assert res2["sent"] == 0
    assert res2["skipped"] >= 4
    assert len(sent_texts) == 1  # Still strictly 1 post for the day!

    # Manual check (force=True) still lets admin send just the unsent new task in 1 post
    res3 = run_reminder_check(force=True, today_override="2026-12-21")
    assert res3["sent"] == 1
    assert res3["skipped"] == 3
    assert len(sent_texts) == 2
    assert "Late Added Overdue Task" in sent_texts[1]
    assert "RLS当日" not in sent_texts[1]


def test_daily_digest_uses_custom_template_escapes_links_and_force_does_not_suppress_schedule(
    admin_client: TestClient, monkeypatch
):
    import backend.services.notifiers.mattermost as mm_mod

    _clear_board(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    users, type_ids = _ids(admin_client)

    parent = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "API刷新",
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 5,
        },
    ).json()["task"]
    t_bracket = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": parent["id"],
            "name": "[RLS] 本番反映",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-10",
            "duration_days": 1,
            "status": "in_progress",
            "progress": 50,
            "is_milestone": True,
        },
    ).json()["task"]

    custom_tpl = "CUSTOM_TAG {task_link} | 親: {parent_info} | {progress}"
    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={
                "enabled": True,
                "config": {
                    "webhook_url": "https://mm.example.com/hooks/custom",
                    "board_url": "https://wbs.example.com/board#section",
                },
                "schedule_time": "00:00",
                "events": ["overdue"],
                "template_text": custom_tpl,
            },
        ).status_code
        == 200
    )

    sent_texts: list[str] = []

    def _capture(req, timeout=10):
        sent_texts.append(json.loads(req.data.decode("utf-8"))["text"])
        return _OkHttpResp()

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _capture)

    # 1) Manual check (force=True) MUST honor custom template_text, escape `[RLS]`,
    #    place `?task=` before `#section`, and NOT write the scheduled daily_digest sentinel!
    r_manual = run_reminder_check(force=True, today_override="2026-12-22")
    assert r_manual["sent"] == 2
    assert len(sent_texts) == 1
    body = sent_texts[0]
    assert "CUSTOM_TAG" in body
    assert r"\[RLS\] 本番反映" in body
    assert f"https://wbs.example.com/board?task={t_bracket['id']}#section" in body
    assert "[[" not in body  # Never produce broken nested Markdown links!

    # Per-task log rows should store concise per-task previews rather than duplicating the full digest header
    logs = admin_client.get("/api/notifications/logs").json()["logs"]
    task_logs = [lg for lg in logs if lg["task_id"] == t_bracket["id"]]
    assert len(task_logs) == 1
    assert "### 📅 WBS リマインド" not in task_logs[0]["message_preview"]
    assert not any(lg["event_type"] == "daily_digest" for lg in logs)

    # 2) Adding a new overdue task AFTER a manual force=True check MUST still be sent
    #    when the scheduled run (force=False) fires later that day!
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Added After Manual Check",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-08",
            "duration_days": 1,
            "status": "todo",
        },
    )
    r_sched = run_reminder_check(force=False, today_override="2026-12-22")
    assert r_sched["sent"] == 1
    assert r_sched["skipped"] == 2
    assert len(sent_texts) == 2
    assert "Added After Manual Check" in sent_texts[1]
    assert "CUSTOM_TAG" in sent_texts[1]


def test_custom_template_with_explicit_link_never_nests_and_escapes_custom_url_labels():
    from backend.domain.reminders import render_daily_digest, render_reminder_message

    task = {
        "id": "t-1",
        "kind": "task",
        "parent_id": None,
        "name": "API対応",
        "owner_id": 1,
        "status": "in_progress",
        "progress": 50,
        "is_milestone": True,
        "start_date": "2026-12-21",
        "duration_days": 1,
        "reminder_note": "",
        "custom_fields": [
            {"id": "cf1", "label": "[Jira] AUTH-1", "type": "url", "value": "https://jira.local/AUTH-1"}
        ],
    }
    users = {1: {"id": 1, "username": "kang", "display_name": "Kang", "chat_handle": "kang"}}
    tpl = "[{task_name}]({task_url}) | board={board_url}{links_line}"

    single = render_reminder_message(
        tpl,
        task,
        None,
        users[1],
        "overdue",
        "2026-12-21",
        board_url="https://wbs.local/app#v",
        users_by_id=users,
        holidays=set(),
    )
    assert "[🚩 API対応](https://wbs.local/app?task=t-1#v)" in single
    assert "board=https://wbs.local/app#v" in single
    assert r"[\[Jira\] AUTH-1](https://jira.local/AUTH-1)" in single
    assert "[[" not in single

    digest = render_daily_digest(
        [{"task": task, "event_type": "overdue", "end_date": "2026-12-21"}],
        {"t-1": task},
        users,
        set(),
        "2026-12-22",
        board_url="https://wbs.local/app#v",
        template_text=tpl,
    )
    assert "[🚩 API対応](https://wbs.local/app?task=t-1#v)" in digest
    assert "[[" not in digest
    assert r"[\[Jira\] AUTH-1](https://jira.local/AUTH-1)" in digest


def test_scheduled_window_seals_after_early_manual_run_and_caps_outage_retries(
    admin_client: TestClient, monkeypatch
):
    import backend.services.notifiers.mattermost as mm_mod

    _clear_board(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200
    users, type_ids = _ids(admin_client)

    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Early Overdue Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 1,
            "status": "todo",
        },
    )
    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={
                "enabled": True,
                "config": {"webhook_url": "https://mm.example.com/hooks/seal"},
                "schedule_time": "00:00",
                "events": ["overdue"],
            },
        ).status_code
        == 200
    )

    sent_texts: list[str] = []

    def _capture_seal(req, timeout=10):
        sent_texts.append(json.loads(req.data.decode("utf-8"))["text"])
        return _OkHttpResp()

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _capture_seal)

    # 1) Early manual run sends the only due task
    assert run_reminder_check(force=True, today_override="2026-12-23")["sent"] == 1
    assert len(sent_texts) == 1

    # 2) Scheduled run fires at schedule_time with 0 pending items -> MUST seal the day!
    assert run_reminder_check(force=False, today_override="2026-12-23")["sent"] == 0
    assert len(sent_texts) == 1

    # 3) Later that day, a new overdue task is created -> scheduled poll MUST NOT fire out-of-schedule!
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Afternoon Overdue Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-07",
            "duration_days": 1,
            "status": "todo",
        },
    )
    res_afternoon = run_reminder_check(force=False, today_override="2026-12-23")
    assert res_afternoon["sent"] == 0
    assert len(sent_texts) == 1

    # 4) Next day outage: scheduled retries MUST be capped (not infinite every-minute flood)
    fail_calls = 0

    def _always_fail(req, timeout=10):
        nonlocal fail_calls
        fail_calls += 1
        raise TimeoutError("mattermost down")

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _always_fail)
    for _ in range(6):
        run_reminder_check(force=False, today_override="2026-12-24")
    # Immediate back-to-back scheduled ticks are throttled/capped (<= 3 attempts, in fact 1 within cooldown!)
    assert fail_calls <= 3
    assert fail_calls >= 1


def test_legacy_default_reminder_template_migrated_while_custom_preserved(tmp_path):
    import sqlite3

    from backend.core.db import DEFAULT_REMINDER_TEMPLATE, run_migrations

    old_default = (
        "**[{event}] {task_name}**\n"
        "親タスク: {parent_name} | 担当: {owner_mention} | 期間: {start_date} 〜 {end_date}"
        "{reminder_note_line}{links_line}"
    )
    db_file = tmp_path / "legacy_tpl.db"
    conn = sqlite3.connect(str(db_file))
    try:
        run_migrations(conn)
        conn.execute(
            "UPDATE notification_channels SET template_text = ? WHERE id = 'default_mattermost'",
            (old_default,),
        )
        conn.commit()
        run_migrations(conn)
        row = conn.execute(
            "SELECT template_text FROM notification_channels WHERE id = 'default_mattermost'"
        ).fetchone()
        assert row is not None and row[0] == DEFAULT_REMINDER_TEMPLATE

        # Custom template must NOT be overwritten
        conn.execute(
            "UPDATE notification_channels SET template_text = 'MY CUSTOM' WHERE id = 'default_mattermost'"
        )
        conn.commit()
        run_migrations(conn)
        row2 = conn.execute(
            "SELECT template_text FROM notification_channels WHERE id = 'default_mattermost'"
        ).fetchone()
        assert row2 is not None and row2[0] == "MY CUSTOM"
    finally:
        conn.close()


def test_scheduled_zero_due_items_seals_day_and_encodes_paren_urls(admin_client: TestClient, monkeypatch):
    from backend.domain.reminders import render_daily_digest, render_reminder_message
    from backend.services.notifiers import mattermost as mm_mod

    _clear_board(admin_client)
    users, type_ids = _ids(admin_client)
    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={
                "enabled": True,
                "config": {"webhook_url": "https://mm.example.com/hooks/zero-seal"},
                "schedule_time": "00:00",
                "events": ["overdue", "end_today"],
            },
        ).status_code
        == 200
    )

    sent_texts: list[str] = []

    def _capture(req, timeout=10):
        sent_texts.append(json.loads(req.data.decode("utf-8"))["text"])
        return _OkHttpResp()

    monkeypatch.setattr(mm_mod.urllib.request, "urlopen", _capture)

    # 1) Scheduled tick passes with 0 due tasks -> seals the day without posting
    res_empty = run_reminder_check(force=False, today_override="2026-12-29")
    assert res_empty["sent"] == 0
    assert len(sent_texts) == 0

    # 2) Task added later that afternoon -> scheduled poll MUST stay silent (day sealed)
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Late Afternoon Overdue",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2025-01-06",
            "duration_days": 1,
            "status": "todo",
        },
    )
    res_late = run_reminder_check(force=False, today_override="2026-12-29")
    assert res_late["sent"] == 0
    assert len(sent_texts) == 0

    # 3) Parentheses, spaces, and pipes in URLs / titles are escaped safely for Markdown tables & links
    task = {
        "id": "t-paren",
        "name": "Spec | Review",
        "parent_id": None,
        "start_date": "2026-12-29",
        "duration_days": 1,
        "owner_id": 1,
        "progress": 10,
        "custom_fields": [
            {"type": "url", "label": "Wiki", "value": "https://wiki.internal/display/TEAM/Spec (v2)"},
        ],
    }
    digest = render_daily_digest(
        [{"task": task, "event_type": "end_today", "end_date": "2026-12-29"}],
        {"t-paren": task},
        {1: {"id": 1, "display_name": "Kang", "chat_handle": ""}},
        set(),
        "2026-12-29",
        board_url="https://board.internal/wbs (prod)",
    )
    assert "[ボード](https://board.internal/wbs%20%28prod%29)" in digest
    assert (
        r"| 📌 当日 | － | [Spec \| Review](https://board.internal/wbs%20%28prod%29?task=t-paren) |" in digest
    )

    msg = render_reminder_message(
        "{task_link}{links_line}",
        task,
        None,
        {"id": 1, "display_name": "Kang", "chat_handle": ""},
        "end_today",
        "2026-12-29",
        board_url="https://board.internal/wbs (prod)",
    )
    assert "[Wiki](https://wiki.internal/display/TEAM/Spec%20%28v2%29)" in msg
    assert "Spec%20%28v2%29" in msg


def test_daily_digest_a2_per_owner_tables_grouped_by_parent_then_event():
    from backend.domain.reminders import render_daily_digest

    p1 = {"id": "p1", "kind": "group", "parent_id": None, "name": "勤怠 Kaneo 環境構築", "row_index": 0}
    p2 = {
        "id": "p2",
        "kind": "group",
        "parent_id": None,
        "name": "指摘一括登録メッセージ改善",
        "row_index": 1,
    }
    tasks = {
        "p1": p1,
        "p2": p2,
        "t1": {"id": "t1", "parent_id": "p1", "name": "OKE TEST", "owner_id": 1, "lane_index": 0},
        "t2": {"id": "t2", "parent_id": "p2", "name": "開発 (HTTP)", "owner_id": 1, "lane_index": 0},
        "t3": {"id": "t3", "parent_id": "p1", "name": "OCI-D TEST", "owner_id": 1, "lane_index": 1},
        "t4": {"id": "t4", "parent_id": None, "name": "障害調査対応", "owner_id": 1, "row_index": 2},
        "t5": {"id": "t5", "parent_id": None, "name": "定例準備", "owner_id": 1, "row_index": 3},
        "t6": {"id": "t6", "parent_id": "p2", "name": "結合テスト", "owner_id": 2, "lane_index": 1},
    }
    users = {
        1: {"id": 1, "display_name": "姚", "chat_handle": "yao"},
        2: {"id": 2, "display_name": "康", "chat_handle": "kang"},
    }
    # Deliberately feed items out of order (mixed owners, mixed parents, mixed events)
    due = [
        {"task": tasks["t6"], "event_type": "before_end", "end_date": "2026-12-28"},
        {"task": tasks["t5"], "event_type": "before_end", "end_date": "2026-12-28"},
        {"task": tasks["t1"], "event_type": "before_end", "end_date": "2026-12-28"},
        {"task": tasks["t2"], "event_type": "overdue", "end_date": "2026-12-23"},
        {"task": tasks["t4"], "event_type": "overdue", "end_date": "2026-12-22"},
        {"task": tasks["t3"], "event_type": "overdue", "end_date": "2026-12-23"},
    ]

    digest = render_daily_digest(due, tasks, users, set(), "2026-12-24", board_url="https://wbs.local")
    lines = digest.splitlines()

    # Exact owner section ordering: @yao table first, @kang table second
    yao_idx = lines.index("@yao")
    kang_idx = lines.index("@kang")
    assert yao_idx < kang_idx

    # Within @yao's table: group first by parent (p1 -> p2 -> －), then by urgency (超過 -> 間近)
    yao_rows = [
        ln
        for ln in lines[yao_idx:kang_idx]
        if ln.startswith("| ") and not ln.startswith("| 区分") and not ln.startswith("| :---")
    ]
    assert len(yao_rows) == 5
    assert yao_rows[0].startswith("| 🚨 超過 | 勤怠 Kaneo 環境構築 | [OCI-D TEST]")
    assert yao_rows[1].startswith("| ⏳ 間近 | 勤怠 Kaneo 環境構築 | [OKE TEST]")
    assert yao_rows[2].startswith("| 🚨 超過 | 指摘一括登録メッセージ改善 | [開発 (HTTP)]")
    assert yao_rows[3].startswith("| 🚨 超過 | － | [障害調査対応]")
    assert yao_rows[4].startswith("| ⏳ 間近 | － | [定例準備]")

    kang_rows = [
        ln
        for ln in lines[kang_idx:]
        if ln.startswith("| ") and not ln.startswith("| 区分") and not ln.startswith("| :---")
    ]
    assert len(kang_rows) == 1
    assert kang_rows[0].startswith("| ⏳ 間近 | 指摘一括登録メッセージ改善 | [結合テスト]")


def test_reminder_language_follows_channel_setting(admin_client: TestClient):
    """I-07: digest and single-reminder wording follow the channel's language; ja stays default."""
    from backend.domain.reminders import render_daily_digest, render_reminder_message

    parent = {"id": "p", "kind": "group", "parent_id": None, "name": "Release", "progress": 40}
    task = {
        "id": "t",
        "parent_id": "p",
        "name": "Write notes",
        "owner_id": 1,
        "status": "in_progress",
        "progress": 50,
        "start_date": "2026-12-21",
        "duration_days": 3,
        "reminder_note": "bring logs",
    }
    users = {1: {"id": 1, "display_name": "Yao", "chat_handle": "yao"}}
    due = [{"task": task, "event_type": "overdue", "end_date": "2026-12-23"}]
    tasks = {"p": parent, "t": task}

    ja = render_daily_digest(due, tasks, users, set(), "2026-12-24", board_url="https://wbs.local")
    assert "WBS リマインド" in ja and "| 区分 | 親タスク | タスク |" in ja and "🚨 超過" in ja

    en = render_daily_digest(due, tasks, users, set(), "2026-12-24", board_url="https://wbs.local", lang="en")
    assert "### 📅 WBS reminders (2026-12-24)  [Board](https://wbs.local)" in en
    assert "| Type | Parent task | Task |" in en
    assert "🚨 Overdue" in en and " (bring logs)" in en
    assert not any("\u3040" <= ch <= "\u30ff" for ch in en), "no kana may remain in an English digest"

    zh = render_daily_digest(due, tasks, users, set(), "2026-12-24", lang="zh")
    assert "WBS 提醒" in zh and "| 类别 | 父任务 | 任务 |" in zh and "🚨 逾期" in zh

    # A channel still on the stored (Japanese) default template gets its own language's default.
    from backend.core.db import DEFAULT_REMINDER_TEMPLATE

    single = render_reminder_message(
        DEFAULT_REMINDER_TEMPLATE,
        task,
        parent,
        users[1],
        "overdue",
        "2026-12-23",
        users_by_id=users,
        lang="en",
    )
    assert single.startswith("**[Overdue] Write notes**\nParent: Release (Progress 40%) | Owner: @yao | ")
    assert "Note: bring logs" in single

    # A custom template is kept verbatim; only the placeholders are localized.
    custom = render_reminder_message(
        "{event} / {status} / {duration}", task, parent, users[1], "overdue", "x", lang="zh"
    )
    assert custom == "已逾期 / 进行中 / 3天"

    # Unknown language falls back to Japanese instead of failing a scheduled send.
    assert "WBS リマインド" in render_daily_digest(due, tasks, users, set(), "2026-12-24", lang="fr")

    # The setting is stored per channel, validated, and used by the preview endpoint.
    saved = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={"config": {"webhook_url": "https://mm.example.com/hooks/abc", "language": "en"}},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["channel"]["config"]["language"] == "en"
    preview = admin_client.post(
        "/api/notifications/channels/default_mattermost/preview", json={"event_type": "end_today"}
    )
    assert preview.status_code == 200, preview.text
    assert "[Due today]" in preview.json()["rendered_text"]
    override = admin_client.post(
        "/api/notifications/channels/default_mattermost/preview",
        json={"event_type": "end_today", "language": "zh"},
    )
    assert "[今天到期]" in override.json()["rendered_text"]

    bad = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={"config": {"webhook_url": "https://mm.example.com/hooks/abc", "language": "xx"}},
    )
    assert bad.status_code == 400
    assert bad.json()["error_code"] == "INVALID_NOTIFICATION_CONFIG"
