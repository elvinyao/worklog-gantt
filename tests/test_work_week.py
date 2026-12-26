"""Configurable working week (I-06): which weekdays count as working days."""

from __future__ import annotations

from datetime import date

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

SUN_TO_THU = [6, 0, 1, 2, 3]


def _ids(client: TestClient) -> tuple[int, int]:
    board = client.get("/api/board").json()
    return board["users"][0]["id"], board["task_types"][0]["id"]


def _task(client: TestClient, start: str, duration: int = 1):
    owner_id, type_id = _ids(client)
    return client.post(
        "/api/tasks",
        json={
            "kind": "task",
            "name": f"Work week {start}",
            "type_id": type_id,
            "owner_id": owner_id,
            "start_date": start,
            "duration_days": duration,
        },
    )


def test_default_week_is_monday_to_friday(admin_client: TestClient):
    assert admin_client.get("/api/board").json()["work_week"] == [0, 1, 2, 3, 4]
    assert admin_client.get("/api/holidays").json()["work_week"] == [0, 1, 2, 3, 4]
    # 2027-06-12 is a Saturday
    assert_error_code(_task(admin_client, "2027-06-12"), "NON_WORKING_DAY", 400)


def test_changed_week_drives_scheduling(admin_client: TestClient):
    from backend.domain.holidays import load_working_calendar
    from backend.domain.scheduler import end_date

    before = admin_client.get("/api/holidays").json()
    put = admin_client.put("/api/holidays", json={"work_week": SUN_TO_THU})
    assert put.status_code == 200, put.text
    after = put.json()
    assert after["work_week"] == [0, 1, 2, 3, 6]
    assert after["statutory"] == before["statutory"], "holidays are untouched by a week change"
    assert after["company"] == before["company"]
    assert admin_client.get("/api/board").json()["work_week"] == [0, 1, 2, 3, 6]

    # Friday and Saturday are off now, Sunday is worked (2027-06-10 is a Thursday).
    assert_error_code(_task(admin_client, "2027-06-11"), "NON_WORKING_DAY", 400)
    assert_error_code(_task(admin_client, "2027-06-12"), "NON_WORKING_DAY", 400)
    assert _task(admin_client, "2027-06-13").status_code in (200, 201)
    # 3 working days from Thursday: Thu 10, Sun 13, Mon 14
    assert end_date(date(2027, 6, 10), 3, load_working_calendar()) == date(2027, 6, 14)

    # Saving holidays without the week keeps it.
    keep = admin_client.put("/api/holidays", json={"company": before["company"]})
    assert keep.json()["work_week"] == [0, 1, 2, 3, 6]
    # ... including the legacy flat-list form, which has no place for a week of its own.
    flat = admin_client.put("/api/holidays", json={"holidays": ["2028-04-29"]})
    assert flat.status_code == 200, flat.text
    assert flat.json()["holidays"] == ["2028-04-29"]
    assert flat.json()["work_week"] == [0, 1, 2, 3, 6]
    # An explicit null is refused rather than silently ignored.
    assert_error_code(admin_client.put("/api/holidays", json={"work_week": None}), "INVALID_HOLIDAYS", 400)


def test_task_on_a_day_that_stops_being_worked_stays_usable(admin_client: TestClient):
    """Same rule as a holiday added on a task's start date: the task keeps its date and its
    working days are counted from the next worked day, so the board never becomes unloadable."""
    from backend.domain.holidays import load_working_calendar
    from backend.domain.scheduler import task_span

    created = _task(admin_client, "2027-06-11", 2)  # Friday + Monday
    assert created.status_code in (200, 201), created.text
    task = created.json()["task"]
    assert admin_client.put("/api/holidays", json={"work_week": SUN_TO_THU}).status_code == 200

    board = admin_client.get("/api/board")
    assert board.status_code == 200
    assert any(t["id"] == task["id"] and t["start_date"] == "2027-06-11" for t in board.json()["tasks"])
    # Fri 11 and Sat 12 are off: the two days are Sun 13 and Mon 14.
    assert task_span(task, load_working_calendar())[1] == date(2027, 6, 14)
    # It can still be edited.
    patched = admin_client.patch(f"/api/tasks/{task['id']}", json={"note": "still editable"})
    assert patched.status_code == 200, patched.text


def test_invalid_weeks_are_refused(admin_client: TestClient, user_client: TestClient):
    for bad in ([], [7], [-1], [True], ["1"], "weekdays", {"0": 1}):
        assert_error_code(admin_client.put("/api/holidays", json={"work_week": bad}), "INVALID_HOLIDAYS", 400)
    assert admin_client.get("/api/holidays").json()["work_week"] == [0, 1, 2, 3, 4]
    assert user_client.put("/api/holidays", json={"work_week": SUN_TO_THU}).status_code == 403


def test_week_round_trips_through_json_backup_and_snapshots(admin_client: TestClient):
    assert admin_client.put("/api/holidays", json={"work_week": SUN_TO_THU}).status_code == 200
    backup = admin_client.get("/api/backup/json").json()
    assert backup["holidays_structured"]["work_week"] == [0, 1, 2, 3, 6]

    snap = admin_client.post("/api/snapshots", json={"memo": "week"}).json()["snapshot"]
    detail = admin_client.get(f"/api/snapshots/{snap['id']}").json()
    assert detail["snapshot"]["payload"]["work_week"] == [0, 1, 2, 3, 6]

    assert admin_client.put("/api/holidays", json={"work_week": [0, 1, 2, 3, 4]}).status_code == 200
    restored = admin_client.post("/api/backup/restore/json", json=backup)
    assert restored.status_code == 200, restored.text
    admin_client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
    assert admin_client.get("/api/holidays").json()["work_week"] == [0, 1, 2, 3, 6]

    # A backup written before the setting existed restores the default week.
    del backup["holidays_structured"]["work_week"]
    assert admin_client.post("/api/backup/restore/json", json=backup).status_code == 200
    admin_client.post("/api/auth/login", json={"username": "admin", "password": "admin123"})
    assert admin_client.get("/api/holidays").json()["work_week"] == [0, 1, 2, 3, 4]
