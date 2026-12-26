"""Release hygiene (R-01 ~ R-04): version sources agree, schema versioning, upgrade safety, health."""

from __future__ import annotations

import io
import re
import sqlite3
import tomllib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from tests.conftest import _fresh_app

ROOT = Path(__file__).resolve().parent.parent


def _meta(db_file: Path, key: str) -> str | None:
    conn = sqlite3.connect(db_file)
    try:
        row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row[0] if row else None
    finally:
        conn.close()


def _set_meta(db_file: Path, key: str, value: str | None) -> None:
    conn = sqlite3.connect(db_file)
    try:
        if value is None:
            conn.execute("DELETE FROM meta WHERE key = ?", (key,))
        else:
            conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, value))
        conn.commit()
    finally:
        conn.close()


def _boot(data_dir: Path) -> None:
    """Start and stop the app once so the database under data_dir is initialised."""
    with TestClient(_fresh_app()) as tc:
        assert tc.get("/api/health").status_code == 200


def _pre_upgrade_backups(data_dir: Path) -> list[Path]:
    return sorted((data_dir / "backups").glob("pre-upgrade-*.db"))


def test_version_sources_agree():
    import backend

    pyproject = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    assert pyproject["project"]["version"] == backend.__version__

    changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    released = re.findall(r"^## \[(\d+\.\d+\.\d+)\]", changelog, flags=re.MULTILINE)
    assert released, "CHANGELOG.md has no release heading"
    assert released[0] == backend.__version__, "newest CHANGELOG entry must match backend.__version__"


def test_fresh_database_is_stamped_without_backup(data_dir: Path):
    _boot(data_dir)
    import backend
    from backend.core.db import SCHEMA_VERSION

    assert _meta(data_dir / "wbs.db", "schema_version") == str(SCHEMA_VERSION)
    assert _meta(data_dir / "wbs.db", "app_version") == backend.__version__
    assert _pre_upgrade_backups(data_dir) == []


def test_legacy_database_gets_pre_upgrade_backup_once(data_dir: Path):
    _boot(data_dir)
    db_file = data_dir / "wbs.db"
    # Simulate a database written before schema versioning existed, with a live session in it.
    _set_meta(db_file, "schema_version", None)
    conn = sqlite3.connect(db_file)
    conn.execute(
        "INSERT INTO sessions (token, user_id, created_at, expires_at) "
        "SELECT 'tok-legacy', id, '2026-01-01T00:00:00', '2099-01-01T00:00:00' FROM users LIMIT 1"
    )
    task_count = conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
    conn.commit()
    conn.close()

    _boot(data_dir)
    from backend.core.db import SCHEMA_VERSION

    backups = _pre_upgrade_backups(data_dir)
    assert len(backups) == 1
    assert backups[0].name.startswith(f"pre-upgrade-s0-to-s{SCHEMA_VERSION}-")
    assert _meta(db_file, "schema_version") == str(SCHEMA_VERSION)

    # The rollback copy holds the pre-upgrade data, minus session tokens.
    copy = sqlite3.connect(backups[0])
    assert copy.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] == task_count
    assert copy.execute("SELECT COUNT(*) FROM sessions").fetchone()[0] == 0
    assert copy.execute("SELECT 1 FROM meta WHERE key = 'schema_version'").fetchone() is None
    copy.close()

    # Restarting on an up-to-date database does not create another copy.
    _boot(data_dir)
    assert len(_pre_upgrade_backups(data_dir)) == 1


def test_newer_database_is_refused_and_left_untouched(data_dir: Path):
    _boot(data_dir)
    db_file = data_dir / "wbs.db"
    _set_meta(db_file, "schema_version", "999")
    _set_meta(db_file, "app_version", "9.9.9")

    # Build the app first: _fresh_app() reloads backend.*, so the exception class must be
    # taken from the reloaded module.
    app = _fresh_app()
    from backend.core.db import SchemaVersionError

    with pytest.raises(SchemaVersionError) as excinfo, TestClient(app):
        pass
    assert "999" in str(excinfo.value) and "9.9.9" in str(excinfo.value)
    assert _meta(db_file, "schema_version") == "999"
    assert _meta(db_file, "app_version") == "9.9.9"
    assert _pre_upgrade_backups(data_dir) == []


def test_failed_migration_refuses_start_and_keeps_rollback_copy(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
):
    _boot(data_dir)
    db_file = data_dir / "wbs.db"
    _set_meta(db_file, "schema_version", None)

    app = _fresh_app()
    import backend.core.db as db_mod

    def broken(_conn: sqlite3.Connection) -> None:
        raise sqlite3.OperationalError("simulated migration failure")

    monkeypatch.setattr(db_mod, "run_migrations", broken)
    with pytest.raises(db_mod.SchemaVersionError) as excinfo, TestClient(app):
        pass

    backups = _pre_upgrade_backups(data_dir)
    assert len(backups) == 1
    assert backups[0].name in str(excinfo.value), "error must name the rollback copy"
    assert _meta(db_file, "schema_version") is None, "a failed migration must not stamp the new version"


def test_restart_loop_on_failed_migration_keeps_the_clean_rollback_copy(
    data_dir: Path, monkeypatch: pytest.MonkeyPatch
):
    """`restart: unless-stopped` retries a failing upgrade; the first copy must stay the only one."""
    _boot(data_dir)
    db_file = data_dir / "wbs.db"
    _set_meta(db_file, "schema_version", None)
    conn = sqlite3.connect(db_file)
    clean_tasks = conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0]
    conn.close()
    assert clean_tasks > 0

    first_copy: bytes | None = None
    for _attempt in range(7):
        app = _fresh_app()
        import backend.core.db as db_mod

        def half_migrate(conn: sqlite3.Connection) -> None:
            # Destroys data, commits, then fails with a non-SQLite error.
            conn.execute("DELETE FROM tasks")
            conn.commit()
            raise ValueError("malformed legacy row")

        monkeypatch.setattr(db_mod, "run_migrations", half_migrate)
        with pytest.raises(db_mod.SchemaVersionError) as excinfo, TestClient(app):
            pass
        backups = _pre_upgrade_backups(data_dir)
        assert len(backups) == 1, "retries must not pile up copies"
        assert backups[0].name in str(excinfo.value)
        if first_copy is None:
            first_copy = backups[0].read_bytes()
        assert backups[0].read_bytes() == first_copy, "retries must not replace the clean copy"

    copy = sqlite3.connect(_pre_upgrade_backups(data_dir)[0])
    assert copy.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] == clean_tasks
    copy.close()

    # Once an upgrade succeeds the marker is cleared, so a later upgrade takes a fresh copy.
    monkeypatch.undo()
    monkeypatch.setenv("DATA_DIR", str(data_dir))
    monkeypatch.setenv("ADMIN_PASSWORD", "admin123")
    _boot(data_dir)
    assert not (data_dir / "backups" / ".upgrade-in-progress").exists()
    _set_meta(db_file, "schema_version", None)
    _boot(data_dir)
    assert len(_pre_upgrade_backups(data_dir)) in (1, 2)
    newest = max(_pre_upgrade_backups(data_dir), key=lambda p: p.stat().st_mtime)
    copy = sqlite3.connect(newest)
    assert copy.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] == 0, "fresh copy reflects current data"
    copy.close()


@pytest.mark.parametrize("stamp", ["2-beta", "", "-3", "1.5"])
def test_unreadable_schema_version_is_refused(data_dir: Path, stamp: str):
    _boot(data_dir)
    db_file = data_dir / "wbs.db"
    _set_meta(db_file, "schema_version", stamp)

    app = _fresh_app()
    from backend.core.db import SchemaVersionError

    with pytest.raises(SchemaVersionError), TestClient(app):
        pass
    assert _meta(db_file, "schema_version") == stamp
    assert _pre_upgrade_backups(data_dir) == []


def test_refused_start_creates_nothing_in_data_dir(data_dir: Path):
    _boot(data_dir)
    db_file = data_dir / "wbs.db"
    _set_meta(db_file, "schema_version", "999")
    (data_dir / "holidays.json").unlink()
    for f in (data_dir / "backups").iterdir():
        f.unlink()
    (data_dir / "backups").rmdir()

    app = _fresh_app()
    from backend.core.db import SchemaVersionError

    with pytest.raises(SchemaVersionError), TestClient(app):
        pass
    assert not (data_dir / "holidays.json").exists()
    assert not (data_dir / "backups").exists()


def test_json_backup_round_trips_forced_password_change(admin_client: TestClient):
    created = admin_client.post(
        "/api/users",
        json={
            "username": "newbie",
            "display_name": "Newbie",
            "password": "handed-out-pw-1",
            "role": "user",
            "color": "#0e9bd8",
        },
    )
    assert created.status_code == 200, created.text
    user_id = created.json()["user"]["id"]

    # The admin-facing response after a reset reports the flag too.
    patched = admin_client.patch(f"/api/users/{user_id}", json={"password": "handed-out-pw-2"})
    assert patched.status_code == 200, patched.text
    assert patched.json()["user"]["must_change_password"] is True

    exported = admin_client.get("/api/backup/json")
    assert exported.status_code == 200
    restored = admin_client.post("/api/backup/restore/json", json=exported.json())
    assert restored.status_code == 200, restored.text

    with TestClient(admin_client.app) as member:
        login = member.post("/api/auth/login", json={"username": "newbie", "password": "handed-out-pw-2"})
        assert login.status_code == 200, login.text
        blocked = member.get("/api/board")
        assert blocked.status_code == 403
        assert blocked.json()["error_code"] == "PASSWORD_CHANGE_REQUIRED"


def test_pre_upgrade_backups_are_pruned_to_newest_five(data_dir: Path):
    _boot(data_dir)
    backups_dir = data_dir / "backups"
    for i in range(7):
        (backups_dir / f"pre-upgrade-s0-to-s1-2026010{i}-000000.db").write_bytes(b"old")
    _set_meta(data_dir / "wbs.db", "schema_version", None)
    _boot(data_dir)

    remaining = _pre_upgrade_backups(data_dir)
    assert len(remaining) == 5
    assert any(p.stat().st_size > 3 for p in remaining), "the fresh copy must survive pruning"


def test_restore_rejects_backup_from_newer_release(admin_client: TestClient, data_dir: Path):
    exported = admin_client.get("/api/backup/db")
    assert exported.status_code == 200
    newer = data_dir / "newer.db"
    newer.write_bytes(exported.content)
    _set_meta(newer, "schema_version", "999")

    before = admin_client.get("/api/board").json()["board_rev"]
    resp = admin_client.post(
        "/api/backup/restore/db",
        files={"file": ("newer.db", io.BytesIO(newer.read_bytes()), "application/octet-stream")},
    )
    assert resp.status_code == 400, resp.text
    assert resp.json()["error_code"] == "INVALID_BACKUP"
    assert admin_client.get("/api/board").json()["board_rev"] == before
    assert not list((data_dir / "backups").glob("pre-restore-*")), "nothing may be replaced on rejection"


def test_health_reports_database_and_loops(app, data_dir: Path, monkeypatch: pytest.MonkeyPatch):
    import backend
    import backend.main as main_mod
    from backend.core.db import SCHEMA_VERSION

    with TestClient(app) as tc:
        body = tc.get("/api/health").json()
        assert body == {
            "status": "ok",
            "version": backend.__version__,
            "database": "ok",
            "schema_version": SCHEMA_VERSION,
            "loops": {"maintenance": "running", "reminders": "running"},
        }

        # A loop whose latest pass raised is reported but does not fail the probe.
        monkeypatch.setitem(main_mod._LOOP_LAST_FAILED, "reminders", True)
        resp = tc.get("/api/health")
        assert resp.status_code == 200
        assert resp.json()["status"] == "degraded"
        assert resp.json()["loops"]["reminders"] == "failing"
        monkeypatch.setitem(main_mod._LOOP_LAST_FAILED, "reminders", False)

        # A dead loop fails the probe.
        main_mod._LOOP_TASKS["maintenance"].cancel()
        for _ in range(50):
            if tc.get("/api/health").status_code == 503:
                break
        resp = tc.get("/api/health")
        assert resp.status_code == 503
        assert resp.json()["status"] == "error"
        assert resp.json()["loops"]["maintenance"] == "stopped"


def test_health_fails_when_database_is_unusable(app, data_dir: Path, monkeypatch: pytest.MonkeyPatch):
    import backend.main as main_mod

    with TestClient(app) as tc:
        assert tc.get("/api/health").status_code == 200

        def boom():
            raise sqlite3.OperationalError("disk I/O error")

        monkeypatch.setattr(main_mod, "get_connection", boom)
        resp = tc.get("/api/health")
        assert resp.status_code == 503
        assert resp.json()["database"] == "error"
        assert "disk I/O" not in resp.text, "health must not leak internal error text"
