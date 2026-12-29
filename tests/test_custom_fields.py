"""Tests for task custom fields, reminders, templates, backup v2 compat, and startup migration."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient
from tests.conftest import _fresh_app, assert_error_code


def _ids(admin_client: TestClient) -> tuple[dict[str, int], list[int]]:
    board = admin_client.get("/api/board").json()
    return {u["username"]: u["id"] for u in board["users"]}, [tt["id"] for tt in board["task_types"]]


def test_task_custom_fields_and_reminder_crud_and_validation(admin_client: TestClient):
    users, type_ids = _ids(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    # Create task with multiple custom field types + reminder settings (id omitted -> auto-generated)
    create_r = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Custom Field Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 2,
            "reminder_enabled": False,
            "reminder_note": "Check release checklist",
            "custom_fields": [
                {"label": "Jira", "type": "url", "value": "https://jira.example.com/browse/WBS-1"},
                {"label": "Spec", "type": "text", "value": "Section 4.2"},
                {"label": "Freeze Date", "type": "date", "value": "2028-06-06"},
                {"label": "Deploy Slot", "type": "datetime", "value": "2028-06-06T14:30"},
                {"label": "Optional URL", "type": "url", "value": ""},  # empty value allowed
            ],
        },
    )
    assert create_r.status_code in (200, 201), create_r.text
    task = create_r.json()["task"]
    assert task["reminder_enabled"] is False
    assert task["reminder_note"] == "Check release checklist"
    assert len(task["custom_fields"]) == 5
    assert all(cf.get("id") for cf in task["custom_fields"])
    assert task["custom_fields"][0]["label"] == "Jira"
    assert task["custom_fields"][0]["type"] == "url"
    assert task["custom_fields"][0]["value"] == "https://jira.example.com/browse/WBS-1"

    # Default reminder_enabled is True and custom_fields is [] when omitted
    default_r = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Default Reminder Task",
            "type_id": type_ids[0],
            "owner_id": users["admin"],
            "start_date": "2028-06-12",
            "duration_days": 1,
        },
    )
    assert default_r.status_code in (200, 201), default_r.text
    default_task = default_r.json()["task"]
    assert default_task["reminder_enabled"] is True
    assert default_task["reminder_note"] == ""
    assert default_task["custom_fields"] == []

    # PATCH updates custom_fields and reminder settings
    patch_r = admin_client.patch(
        f"/api/tasks/{task['id']}",
        json={
            "reminder_enabled": True,
            "reminder_note": "Ping QA channel",
            "custom_fields": [
                {"id": "cf_1", "label": "Box", "type": "url", "value": "http://box.internal/file/99"},
            ],
        },
    )
    assert patch_r.status_code == 200, patch_r.text
    patched = patch_r.json()["task"]
    assert patched["reminder_enabled"] is True
    assert patched["reminder_note"] == "Ping QA channel"
    assert [{k: v for k, v in cf.items() if k != "id"} for cf in patched["custom_fields"]] == [
        {"label": "Box", "type": "url", "value": "http://box.internal/file/99"}
    ]

    # Validation errors -> 400 INVALID_CUSTOM_FIELD
    invalid_payloads = [
        # Invalid type
        [{"label": "X", "type": "number", "value": "123"}],
        # Disallowed URL scheme (XSS protection)
        [{"label": "Evil", "type": "url", "value": "javascript:alert(1)"}],
        [{"label": "FTP", "type": "url", "value": "ftp://example.com/file"}],
        # Malformed date
        [{"label": "Bad Date", "type": "date", "value": "2028/06/05"}],
        [{"label": "Invalid Calendar Date", "type": "date", "value": "2028-02-31"}],
        # Malformed datetime
        [{"label": "Bad DateTime", "type": "datetime", "value": "2028-06-05 14:30"}],
        # Exceeds 50 fields limit
        [{"label": f"F{i}", "type": "text", "value": "v"} for i in range(51)],
    ]
    for bad_fields in invalid_payloads:
        r = admin_client.patch(f"/api/tasks/{task['id']}", json={"custom_fields": bad_fields})
        assert_error_code(r, "INVALID_CUSTOM_FIELD", 400)


def test_templates_preserve_custom_fields_and_reminders(admin_client: TestClient):
    users, type_ids = _ids(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    # Create parent group + child with custom_fields and reminder metadata
    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Template Source Group",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 5,
            "reminder_enabled": False,
            "reminder_note": "Group reminder",
            "custom_fields": [
                {"label": "Confluence", "type": "url", "value": "https://wiki.example.com/doc/1"}
            ],
        },
    ).json()["task"]

    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Child With Links",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2028-06-06",
            "duration_days": 2,
            "lane_index": 0,
            "reminder_enabled": True,
            "reminder_note": "Child reminder",
            "custom_fields": [
                {"label": "Jira", "type": "url", "value": "https://jira.example.com/browse/SUB-7"},
                {"label": "Env", "type": "text", "value": "staging"},
            ],
        },
    )

    # Capture template from group
    cap_r = admin_client.post(f"/api/templates/from-group/{g['id']}", json={"name": "Captured CF Template"})
    assert cap_r.status_code == 200, cap_r.text
    tpl = cap_r.json()["template"]

    # Apply template on a different date and verify custom_fields + reminder fields carry over
    apply_r = admin_client.post(
        f"/api/templates/{tpl['id']}/apply",
        json={"start_date": "2028-07-03", "group_name": "Applied CF Group"},
    )
    assert apply_r.status_code == 200, apply_r.text
    applied = apply_r.json()
    new_group = applied["group"]
    assert new_group["reminder_enabled"] is False
    assert new_group["reminder_note"] == "Group reminder"
    assert len(new_group["custom_fields"]) == 1
    assert new_group["custom_fields"][0]["value"] == "https://wiki.example.com/doc/1"

    new_children = [t for t in applied["tasks"] if t.get("parent_id") == new_group["id"]]
    assert len(new_children) == 1
    child = new_children[0]
    assert child["reminder_enabled"] is True
    assert child["reminder_note"] == "Child reminder"
    assert {cf["label"]: cf["value"] for cf in child["custom_fields"]} == {
        "Jira": "https://jira.example.com/browse/SUB-7",
        "Env": "staging",
    }


def test_backup_v2_preserves_custom_fields_reminders_chat_handle_and_channels(admin_client: TestClient):
    users, type_ids = _ids(admin_client)

    # Update user chat_handle, create task with custom_fields/reminders, configure notification channel
    assert (
        admin_client.patch(
            f"/api/users/{users['member_a']}", json={"chat_handle": "@member_a_mm"}
        ).status_code
        == 200
    )

    t = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Backup CF Task",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2028-08-07",
            "duration_days": 2,
            "reminder_enabled": False,
            "reminder_note": "Keep me in backup",
            "custom_fields": [
                {"label": "Jira", "type": "url", "value": "https://jira.example.com/browse/BK-1"}
            ],
        },
    ).json()["task"]

    ch_r = admin_client.put(
        "/api/notifications/channels/default_mattermost",
        json={
            "enabled": True,
            "config": {"webhook_url": "https://mm.example.com/hooks/abc123", "channel": "dev-alerts"},
            "schedule_time": "09:30",
            "days_before_end": 2,
            "events": ["end_today", "overdue"],
        },
    )
    assert ch_r.status_code == 200, ch_r.text

    # Export JSON backup
    backup = admin_client.get("/api/backup/json").json()
    assert backup["format_version"] == 3
    assert "notification_channels" in backup

    # Mutate all of them
    assert admin_client.patch(f"/api/users/{users['member_a']}", json={"chat_handle": ""}).status_code == 200
    assert admin_client.delete(f"/api/tasks/{t['id']}").status_code == 200
    assert (
        admin_client.put(
            "/api/notifications/channels/default_mattermost",
            json={"enabled": False, "schedule_time": "10:00"},
        ).status_code
        == 200
    )

    # Restore backup -> everything restored accurately
    res = admin_client.post("/api/backup/restore/json", json=backup)
    assert res.status_code == 200, res.text

    board = admin_client.get("/api/board").json()
    restored_u = next(u for u in board["users"] if u["id"] == users["member_a"])
    assert restored_u["chat_handle"] == "member_a_mm"

    restored_t = next(x for x in board["tasks"] if x["id"] == t["id"])
    assert restored_t["reminder_enabled"] is False
    assert restored_t["reminder_note"] == "Keep me in backup"
    assert restored_t["custom_fields"][0]["value"] == "https://jira.example.com/browse/BK-1"

    channels = admin_client.get("/api/notifications/channels").json()["channels"]
    mm = next(c for c in channels if c["id"] == "default_mattermost")
    assert mm["enabled"] is True
    assert mm["schedule_time"] == "09:30"
    assert mm["days_before_end"] == 2
    assert mm["config"]["webhook_url"] == "https://mm.example.com/hooks/abc123"

    # Backward compat: old v2 backup lacking chat_handle, custom_fields, reminders, channels
    legacy_v2 = {
        "format_version": 2,
        "exported_at": backup["exported_at"],
        "users": [{k: v for k, v in u.items() if k != "chat_handle"} for u in backup["users"]],
        "task_types": backup["task_types"],
        "tasks": [
            {
                k: v
                for k, v in x.items()
                if k not in ("reminder_enabled", "reminder_note", "custom_fields", "custom_fields_json")
            }
            for x in backup["tasks"]
        ],
        "snapshots": backup["snapshots"],
        "recurring_rules": [],
        "task_templates": [],
        "holidays": ["2028-01-01"],
    }
    res_old = admin_client.post("/api/backup/restore/json", json=legacy_v2)
    assert res_old.status_code == 200, res_old.text
    board_old = admin_client.get("/api/board").json()
    restored_old_t = next(x for x in board_old["tasks"] if x["id"] == t["id"])
    assert restored_old_t["reminder_enabled"] is True
    assert restored_old_t["custom_fields"] == []


def test_pre_v3_sqlite_non_destructive_startup_migration(data_dir: Path):
    """Ensure a Stage-1/v2 DB without v3 columns and notification_channels migrates cleanly."""
    db_path = data_dir / "wbs.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(
            """
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT INTO meta (key, value) VALUES ('board_rev', '5');
            CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
                color TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE task_types (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name_ja TEXT NOT NULL,
                name_zh TEXT NOT NULL,
                color TEXT NOT NULL,
                sort_order INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL CHECK (kind IN ('group', 'task')),
                parent_id TEXT NULL,
                name TEXT NOT NULL,
                type_id INTEGER NULL,
                owner_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'todo',
                note TEXT NOT NULL DEFAULT '',
                start_date TEXT NOT NULL,
                duration_days INTEGER NOT NULL,
                row_index INTEGER NOT NULL DEFAULT 0,
                lane_index INTEGER NOT NULL DEFAULT 0,
                lanes INTEGER NOT NULL DEFAULT 1,
                archived_at TEXT NULL,
                archive_batch_id TEXT NULL,
                recurring_rule_id TEXT NULL,
                occurrence_date TEXT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT NOT NULL,
                snapshot_date TEXT NOT NULL,
                created_by INTEGER NULL,
                created_by_name TEXT NOT NULL,
                memo TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'manual',
                payload_json TEXT NOT NULL
            );
            """
        )
        from backend.core.auth import hash_password

        conn.execute(
            """
            INSERT INTO users (id, username, display_name, password_hash, role, color, created_at)
            VALUES (1, 'admin', 'Admin', ?, 'admin', '#e5484d', '2026-01-01T00:00:00+09:00')
            """,
            (hash_password("admin123"),),
        )
        conn.execute(
            """
            INSERT INTO task_types (id, name_ja, name_zh, color, sort_order)
            VALUES (1, '調査', '调查', '#8ab4f8', 0)
            """
        )
        conn.execute(
            """
            INSERT INTO tasks (
                id, kind, parent_id, name, type_id, owner_id, status, note,
                start_date, duration_days, row_index, lane_index, lanes, created_at, updated_at
            )
            VALUES (
                't_pre_v3', 'task', NULL, 'Pre-v3 Task', 1, 1, 'todo', '',
                '2028-06-05', 2, 0, 0, 1, '2026-01-01T00:00:00+09:00', '2026-01-01T00:00:00+09:00'
            )
            """
        )
        conn.commit()
    finally:
        conn.close()

    migrated_app = _fresh_app()
    with TestClient(migrated_app) as tc:
        assert (
            tc.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200
        )
        board = tc.get("/api/board").json()
        assert board["board_rev"] == 5
        assert board["archived_count"] == 0
        admin_u = next(u for u in board["users"] if u["username"] == "admin")
        assert admin_u["chat_handle"] == ""
        migrated_t = next(t for t in board["tasks"] if t["id"] == "t_pre_v3")
        assert migrated_t["reminder_enabled"] is True
        assert migrated_t["reminder_note"] == ""
        assert migrated_t["custom_fields"] == []

        channels = tc.get("/api/notifications/channels").json()["channels"]
        assert any(c["id"] == "default_mattermost" and c["plugin_type"] == "mattermost" for c in channels)


def test_select_dropdown_custom_field_crud_validation_and_persistence(admin_client: TestClient):
    users, type_ids = _ids(admin_client)
    assert admin_client.put("/api/holidays", json={"holidays": []}).status_code == 200

    # 1. Create parent group + child with `select` fields
    # (selected + empty values, omitted id/color defaults)
    g = admin_client.post(
        "/api/tasks",
        json={
            "kind": "group",
            "name": "Select Prop Parent",
            "owner_id": users["admin"],
            "start_date": "2028-06-05",
            "duration_days": 5,
            "custom_fields": [
                {
                    "label": "優先度",
                    "type": "select",
                    "value": "高",
                    "options": [
                        {"label": "高", "color": "#ffe4e6"},
                        {"id": "opt_med", "label": "中", "color": "#fef3c7"},
                        {"label": "低"},  # default color & auto id
                    ],
                },
                {
                    "label": "リリース枠",
                    "type": "select",
                    "value": "",
                    "options": [{"label": "v1.0", "color": "#dbeafe"}],
                },
            ],
        },
    ).json()["task"]

    sel_fields = g["custom_fields"]
    assert len(sel_fields) == 2
    prio = sel_fields[0]
    assert prio["type"] == "select"
    assert prio["value"] == "高"
    assert len(prio["options"]) == 3
    assert all(opt.get("id") for opt in prio["options"])
    assert prio["options"][0]["color"] == "#ffe4e6"
    assert prio["options"][1]["id"] == "opt_med"
    assert prio["options"][2]["color"] == "#dbeafe"
    assert sel_fields[1]["value"] == ""

    # Child task with select field too
    admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "parent_id": g["id"],
            "name": "Select Prop Child",
            "type_id": type_ids[0],
            "owner_id": users["member_a"],
            "start_date": "2028-06-06",
            "duration_days": 2,
            "lane_index": 0,
            "custom_fields": [
                {
                    "label": "検証環境",
                    "type": "select",
                    "value": "Staging",
                    "options": [
                        {"label": "Dev", "color": "#d1fae5"},
                        {"label": "Staging", "color": "#ede9fe"},
                    ],
                }
            ],
        },
    )

    # 2. Validation errors -> 400 INVALID_CUSTOM_FIELD
    invalid_select_cases = [
        # Selected value not in options
        [{"label": "P", "type": "select", "value": "緊急", "options": [{"label": "高", "color": "#ffe4e6"}]}],
        # Duplicate option labels (case-sensitive)
        [{"label": "P", "type": "select", "value": "", "options": [{"label": "高"}, {"label": "高"}]}],
        # Empty / whitespace option label
        [{"label": "P", "type": "select", "value": "", "options": [{"label": "   "}]}],
        # Invalid option hex color
        [{"label": "P", "type": "select", "value": "", "options": [{"label": "高", "color": "red"}]}],
        [{"label": "P", "type": "select", "value": "", "options": [{"label": "高", "color": "#fff"}]}],
        # More than 50 options
        [{"label": "P", "type": "select", "value": "", "options": [{"label": f"Opt{i}"} for i in range(51)]}],
        # Non-list options
        [{"label": "P", "type": "select", "value": "", "options": "not-a-list"}],
    ]
    for bad_fields in invalid_select_cases:
        r = admin_client.patch(f"/api/tasks/{g['id']}", json={"custom_fields": bad_fields})
        assert_error_code(r, "INVALID_CUSTOM_FIELD", 400)

    # 3. Preserved across Template from-group & apply
    tpl = admin_client.post(f"/api/templates/from-group/{g['id']}", json={"name": "Select Tpl"}).json()[
        "template"
    ]
    applied = admin_client.post(
        f"/api/templates/{tpl['id']}/apply",
        json={"start_date": "2028-07-03", "group_name": "Applied Select Group"},
    ).json()
    new_g = applied["group"]
    assert new_g["custom_fields"][0]["type"] == "select"
    assert new_g["custom_fields"][0]["value"] == "高"
    assert [o["label"] for o in new_g["custom_fields"][0]["options"]] == ["高", "中", "低"]
    new_child = next(t for t in applied["tasks"] if t.get("parent_id") == new_g["id"])
    assert new_child["custom_fields"][0]["value"] == "Staging"
    assert len(new_child["custom_fields"][0]["options"]) == 2

    # 4. Preserved in Snapshots & safe rendering in Reminder preview
    snap = admin_client.post("/api/snapshots", json={"memo": "With select fields"}).json()["snapshot"]
    snap_full = admin_client.get(f"/api/snapshots/{snap['id']}").json()["snapshot"]
    snap_g = next(t for t in snap_full["payload"]["tasks"] if t["id"] == g["id"])
    assert snap_g["custom_fields"][0]["options"][0]["color"] == "#ffe4e6"

    prev_r = admin_client.post(
        "/api/notifications/channels/default_mattermost/preview",
        json={"task_id": g["id"], "event_type": "end_today"},
    )
    assert prev_r.status_code == 200, prev_r.text
    assert "Select Prop Parent" in prev_r.json()["rendered_text"]

    # 5. Preserved across JSON v2 Backup & Restore
    backup = admin_client.get("/api/backup/json").json()
    assert admin_client.delete(f"/api/tasks/{g['id']}").status_code == 200
    assert admin_client.post("/api/backup/restore/json", json=backup).status_code == 200
    board_restored = admin_client.get("/api/board").json()
    restored_g = next(t for t in board_restored["tasks"] if t["id"] == g["id"])
    assert restored_g["custom_fields"][0]["value"] == "高"
    assert restored_g["custom_fields"][0]["options"][0]["color"] == "#ffe4e6"
    assert restored_g["custom_fields"][0]["options"][1]["id"] == "opt_med"
