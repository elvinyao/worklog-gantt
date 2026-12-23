"""Shared pytest fixtures for WBS Gantt Kanban test suite."""

from __future__ import annotations

import importlib
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT_DIR = str(Path(__file__).resolve().parent.parent)
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)


def _fresh_app():
    """Reload backend modules so env vars like DATA_DIR take effect cleanly."""
    for mod_name in list(sys.modules):
        if mod_name == "backend" or mod_name.startswith("backend."):
            sys.modules.pop(mod_name, None)
    main_mod = importlib.import_module("backend.main")
    return main_mod.app


@pytest.fixture()
def data_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Isolated DATA_DIR per test so workspace stays clean."""
    d = tmp_path / "data"
    d.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("DATA_DIR", str(d))
    monkeypatch.setenv("TZ", "Asia/Tokyo")
    monkeypatch.setenv("ADMIN_USERNAME", "admin")
    monkeypatch.setenv("ADMIN_PASSWORD", "admin123")
    monkeypatch.setenv("SEED_DEMO_DATA", "true")
    monkeypatch.setenv("BACKUP_RETENTION_DAYS", "7")
    monkeypatch.setenv("SESSION_TTL_DAYS", "30")
    monkeypatch.setenv("TRUST_PROXY_HEADERS", "false")
    monkeypatch.setenv("COOKIE_SECURE", "auto")
    monkeypatch.setenv("ALLOW_PRIVATE_WEBHOOKS", "false")
    return d


@pytest.fixture()
def app(data_dir: Path):
    """Fresh FastAPI application bound to the test's isolated DATA_DIR."""
    return _fresh_app()


@pytest.fixture()
def client(app) -> Iterator[TestClient]:
    """Unauthenticated TestClient with FastAPI lifespan initialized."""
    with TestClient(app) as tc:
        yield tc


@pytest.fixture()
def admin_client(app) -> Iterator[TestClient]:
    """TestClient authenticated as seeded admin (`admin` / `admin123`)."""
    with TestClient(app) as tc:
        resp = tc.post(
            "/api/auth/login",
            json={"username": "admin", "password": "admin123"},
        )
        assert resp.status_code == 200, f"Admin login failed: {resp.text}"
        yield tc


@pytest.fixture()
def user_client(app) -> Iterator[TestClient]:
    """TestClient authenticated as seeded normal user (`member_a` / `user123`)."""
    with TestClient(app) as tc:
        resp = tc.post(
            "/api/auth/login",
            json={"username": "member_a", "password": "user123"},
        )
        assert resp.status_code == 200, f"User login failed: {resp.text}"
        yield tc


def assert_error_code(resp, expected_code: str, expected_status: int | tuple[int, ...] | None = None):
    """Assert HTTP status (if given) and structured top-level error_code."""
    if expected_status is not None:
        if isinstance(expected_status, tuple):
            assert resp.status_code in expected_status, (
                f"Expected status in {expected_status}, got {resp.status_code}: {resp.text}"
            )
        else:
            assert resp.status_code == expected_status, (
                f"Expected status {expected_status}, got {resp.status_code}: {resp.text}"
            )
    body = resp.json()
    assert body.get("error_code") == expected_code, (
        f"Expected error_code={expected_code!r}, got body={body!r}"
    )
    assert "detail" in body and body["detail"], f"Missing detail in error body: {body!r}"
