"""Backup, restore, retention pruning, and path traversal security tests."""

from __future__ import annotations

import json
import sqlite3
from datetime import date, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from tests.conftest import assert_error_code


def test_rolling_backup_run_list_and_retention_pruning(admin_client: TestClient, data_dir: Path):
    backups_dir = data_dir / "backups"
    backups_dir.mkdir(parents=True, exist_ok=True)

    # Seed stale rolling backup files well beyond BACKUP_RETENTION_DAYS (7 in fixture)
    old_date_1 = (date.today() - timedelta(days=45)).isoformat()
    old_date_2 = (date.today() - timedelta(days=30)).isoformat()
    recent_date = (date.today() - timedelta(days=2)).isoformat()

    stale_files = [
        backups_dir / f"wbs-{old_date_1}.db",
        backups_dir / f"holidays-{old_date_1}.json",
        backups_dir / f"wbs-{old_date_2}.db",
        backups_dir / f"holidays-{old_date_2}.json",
    ]
    recent_files = [
        backups_dir / f"wbs-{recent_date}.db",
        backups_dir / f"holidays-{recent_date}.json",
    ]
    for f in stale_files + recent_files:
        f.write_text("dummy", encoding="utf-8")

    # Trigger rolling backup
    run_r = admin_client.post("/api/backup/run")
    assert run_r.status_code == 200, run_r.text
    assert "backup" in run_r.json()

    # Old files beyond retention must be pruned; recent + today's files remain
    for f in stale_files:
        assert not f.exists(), f"Expected stale backup to be pruned: {f.name}"
    for f in recent_files:
        assert f.exists(), f"Expected recent backup to be kept: {f.name}"

    # Verify list endpoint returns created backups with expected metadata
    list_r = admin_client.get("/api/backup/list")
    assert list_r.status_code == 200
    backups = list_r.json()["backups"]
    filenames = {b["filename"] for b in backups}
    assert any(fn.startswith("wbs-") and fn.endswith(".db") for fn in filenames)
    assert any(fn.startswith("holidays-") and fn.endswith(".json") for fn in filenames)
    for b in backups:
        assert {"filename", "size_bytes", "created_at", "kind"}.issubset(b.keys())

    # Downloading an actual listed backup file succeeds
    target_db = next(fn for fn in filenames if fn.startswith("wbs-") and fn.endswith(".db") and fn != f"wbs-{recent_date}.db")
    dl = admin_client.get(f"/api/backup/files/{target_db}")
    assert dl.status_code == 200
    assert dl.content.startswith(b"SQLite format 3\x00")


def test_sqlite_db_download_and_restore_with_safety_backup(
    admin_client: TestClient, data_dir: Path, tmp_path: Path
):
    # Record initial board state
    before_board = admin_client.get("/api/board").json()
    before_task_ids = {t["id"] for t in before_board["tasks"]}

    # Download consistent SQLite DB backup
    db_resp = admin_client.get("/api/backup/db")
    assert db_resp.status_code == 200
    db_bytes = db_resp.content
    assert db_bytes.startswith(b"SQLite format 3\x00")

    # Verify downloaded DB is a valid SQLite file with required tables
    probe = tmp_path / "downloaded.db"
    probe.write_bytes(db_bytes)
    conn = sqlite3.connect(probe)
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        assert {"users", "task_types", "tasks", "snapshots"}.issubset(tables)
        db_task_count = conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
        assert db_task_count == len(before_task_ids)
    finally:
        conn.close()

    # Mutate board significantly
    users = {u["username"]: u["id"] for u in before_board["users"]}
    type_id = before_board["task_types"][0]["id"]
    added = admin_client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": "Mutated Task To Be Reverted",
            "type_id": type_id,
            "owner_id": users["admin"],
            "start_date": "2028-07-03",
            "duration_days": 3,
        },
    )
    assert added.status_code in (200, 201)
    mutated_id = added.json()["task"]["id"]
    assert mutated_id not in before_task_ids

    # Invalid DB upload is rejected cleanly and leaves DB untouched
    bad_restore = admin_client.post(
        "/api/backup/restore/db",
        files={"file": ("bad.db", b"definitely not sqlite", "application/octet-stream")},
    )
    assert_error_code(bad_restore, "INVALID_BACKUP", 400)
    current_ids = {t["id"] for t in admin_client.get("/api/board").json()["tasks"]}
    assert mutated_id in current_ids

    # Count backups before restore
    backups_dir = data_dir / "backups"
    before_backup_files = set(p.name for p in backups_dir.glob("*")) if backups_dir.exists() else set()

    # Restore valid SQLite DB
    restore_r = admin_client.post(
        "/api/backup/restore/db",
        files={"file": ("backup.db", db_bytes, "application/octet-stream")},
    )
    assert restore_r.status_code == 200, restore_r.text
    assert restore_r.json() == {"ok": True}

    # Verify pre-restore safety backup was created
    after_backup_files = set(p.name for p in backups_dir.glob("*")) if backups_dir.exists() else set()
    new_backups = after_backup_files - before_backup_files
    assert len(new_backups) >= 1, "Expected pre-restore safety backup file in data/backups/"

    # Verify DB state restored cleanly (re-login if session table was replaced)
    board_check = admin_client.get("/api/board")
    if board_check.status_code == 401:
        assert admin_client.post(
            "/api/auth/login", json={"username": "admin", "password": "admin123"}
        ).status_code == 200
        board_check = admin_client.get("/api/board")
    assert board_check.status_code == 200
    restored_ids = {t["id"] for t in board_check.json()["tasks"]}
    assert restored_ids == before_task_ids
    assert mutated_id not in restored_ids


def test_json_backup_download_and_restore_both_modes(app, data_dir: Path):
    with TestClient(app) as admin_c:
        assert admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code == 200

        # Add a custom user, custom task type, custom holiday, and a snapshot so we verify everything round-trips
        custom_user = admin_c.post(
            "/api/users",
            json={
                "username": "restore_tester",
                "display_name": "Restore Tester",
                "password": "restore_pw",
                "role": "user",
                "color": "#00aaff",
            },
        ).json()["user"]
        custom_type = admin_c.post(
            "/api/task-types",
            json={"name_ja": "監査", "name_zh": "审计", "color": "#a855f7", "sort_order": 9},
        ).json()["task_type"]
        assert admin_c.put("/api/holidays", json={"holidays": ["2028-04-29", "2028-05-03"]}).status_code == 200
        custom_task = admin_c.post(
            "/api/tasks",
            json={
                "kind": "task",
                "name": "Pre-Backup Task",
                "type_id": custom_type["id"],
                "owner_id": custom_user["id"],
                "start_date": "2028-07-10",
                "duration_days": 2,
                "note": "Must survive restore",
            },
        ).json()["task"]
        snap = admin_c.post("/api/snapshots", json={"memo": "Before JSON backup"}).json()["snapshot"]

        # Export full portable JSON
        json_r = admin_c.get("/api/backup/json")
        assert json_r.status_code == 200, json_r.text
        backup_payload = json_r.json()
        assert backup_payload["format_version"] == 1
        assert "exported_at" in backup_payload
        assert all("password_hash" in u for u in backup_payload["users"])
        assert backup_payload["holidays"] == ["2028-04-29", "2028-05-03"]

        # Mutate everything: delete task, delete type, delete user, change holidays, push another snapshot
        assert admin_c.delete(f"/api/tasks/{custom_task['id']}").status_code == 200
        assert admin_c.delete(f"/api/task-types/{custom_type['id']}").status_code == 200
        assert admin_c.delete(f"/api/users/{custom_user['id']}").status_code == 200
        assert admin_c.put("/api/holidays", json={"holidays": ["2029-01-01"]}).status_code == 200
        assert admin_c.post("/api/snapshots", json={"memo": "Post-mutation snapshot"}).status_code in (200, 201)

        # Invalid JSON restore rejected cleanly
        bad_json = admin_c.post("/api/backup/restore/json", json={"format_version": 999, "bad": True})
        assert_error_code(bad_json, "INVALID_BACKUP", 400)

        backups_dir = data_dir / "backups"
        before_files = set(p.name for p in backups_dir.glob("*")) if backups_dir.exists() else set()

        # Restore via direct application/json body
        res_body = admin_c.post("/api/backup/restore/json", json=backup_payload)
        assert res_body.status_code == 200, res_body.text
        assert res_body.json() == {"ok": True}

        # Verify pre-restore safety backup created
        after_files = set(p.name for p in backups_dir.glob("*")) if backups_dir.exists() else set()
        assert len(after_files - before_files) >= 1

        # Verify restored data (tasks, users, types, snapshots, holidays.json)
        board = admin_c.get("/api/board").json()
        assert any(t["id"] == custom_task["id"] and t["note"] == "Must survive restore" for t in board["tasks"])
        assert any(u["username"] == "restore_tester" for u in board["users"])
        assert any(tt["id"] == custom_type["id"] for tt in board["task_types"])
        assert board["holidays"] == ["2028-04-29", "2028-05-03"]
        assert json.loads((data_dir / "holidays.json").read_text(encoding="utf-8")) == ["2028-04-29", "2028-05-03"]

        snaps = admin_c.get("/api/snapshots").json()["snapshots"]
        assert any(s["id"] == snap["id"] and s["memo"] == "Before JSON backup" for s in snaps)
        assert not any(s["memo"] == "Post-mutation snapshot" for s in snaps)

        # Verify restored user's password hash works for login!
        with TestClient(app) as restored_user_c:
            login_r = restored_user_c.post(
                "/api/auth/login", json={"username": "restore_tester", "password": "restore_pw"}
            )
            assert login_r.status_code == 200, f"Restored user failed to log in: {login_r.text}"

        # Also test multipart file upload restore mode
        assert admin_c.put("/api/holidays", json={"holidays": []}).status_code == 200
        res_file = admin_c.post(
            "/api/backup/restore/json",
            files={
                "file": (
                    "backup.json",
                    json.dumps(backup_payload).encode("utf-8"),
                    "application/json",
                )
            },
        )
        assert res_file.status_code == 200, res_file.text
        assert admin_c.get("/api/holidays").json()["holidays"] == ["2028-04-29", "2028-05-03"]


def test_backup_files_path_traversal_protection(admin_client: TestClient, data_dir: Path):
    # Ensure a sensitive file exists in data_dir outside data/backups/
    secret_file = data_dir / "wbs.db"
    assert secret_file.exists()

    traversal_paths = [
        "/api/backup/files/..%2Fwbs.db",
        "/api/backup/files/..%2F..%2Fetc%2Fpasswd",
        "/api/backup/files/..%5Cwbs.db",
        "/api/backup/files/subdir/file.db",
        "/api/backup/files/nonexistent-backup-file.db",
    ]
    for path in traversal_paths:
        resp = admin_client.get(path)
        assert resp.status_code in (400, 404, 422), (
            f"Path traversal attempt {path} returned unexpected {resp.status_code}"
        )
        assert not resp.content.startswith(b"SQLite format 3\x00"), (
            f"Path traversal leaked SQLite DB on {path}!"
        )
