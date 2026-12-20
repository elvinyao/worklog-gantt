"""Tests for cron parser edge cases, non-working-day snapping, and recurring rules API."""

from __future__ import annotations

from datetime import date

import pytest
from backend.core.errors import AppError
from backend.domain.recurring import parse_cron, preview_occurrences
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

# ---------------------------------------------------------------------------
# Cron parser & occurrence snapping unit tests
# ---------------------------------------------------------------------------


def test_cron_parser_patterns_dow_0_7_and_or_semantics():
    # Step syntax */2 on dom, list + range on month
    c_step = parse_cron("0 9 */2 1,3-4 *")
    assert 1 in c_step.doms and 3 in c_step.doms and 2 not in c_step.doms
    assert c_step.months == frozenset({1, 3, 4})

    # dow 0 and 7 both map to Sunday (0)
    c_sun0 = parse_cron("0 9 * * 0")
    c_sun7 = parse_cron("0 9 * * 7")
    assert c_sun0.dows == frozenset({0})
    assert c_sun7.dows == frozenset({0})
    # 2028-06-04 is Sunday, 2028-06-05 is Monday
    assert c_sun7.matches_date(date(2028, 6, 4)) is True
    assert c_sun7.matches_date(date(2028, 6, 5)) is False

    # Range with step on dow (1-5/2 => Mon=1, Wed=3, Fri=5)
    c_mwf = parse_cron("30 8 * * 1-5/2")
    assert c_mwf.dows == frozenset({1, 3, 5})
    assert c_mwf.matches_date(date(2028, 6, 5)) is True  # Mon
    assert c_mwf.matches_date(date(2028, 6, 6)) is False  # Tue
    assert c_mwf.matches_date(date(2028, 6, 7)) is True  # Wed

    # Standard Vixie cron OR semantics when BOTH dom and dow are restricted
    c_or = parse_cron("0 9 15 * 1")  # 15th of month OR any Monday
    assert c_or.matches_date(date(2028, 6, 15)) is True  # Thu 15th (dom match)
    assert c_or.matches_date(date(2028, 6, 5)) is True  # Mon 5th (dow match)
    assert c_or.matches_date(date(2028, 6, 6)) is False  # Tue 6th (neither)


@pytest.mark.parametrize(
    "bad_expr",
    [
        "",
        "* * *",
        "* * * * * *",
        "60 9 * * *",
        "0 24 * * *",
        "0 9 0 * *",
        "0 9 32 * *",
        "0 9 * 13 *",
        "0 9 * * 8",
        "0 9 */0 * *",
        "0 9 10-5 * *",
        "0 9 abc * *",
    ],
)
def test_cron_parser_rejects_invalid_expressions(bad_expr: str):
    with pytest.raises(AppError) as exc:
        parse_cron(bad_expr)
    assert exc.value.error_code == "INVALID_CRON"
    assert exc.value.status_code == 400


def test_preview_occurrences_snaps_weekend_and_holiday_to_next_working_day():
    # 2028-06-03 is Saturday; 2028-06-05 (Monday) is configured as a holiday
    holidays = {"2028-06-05"}
    occs = preview_occurrences(
        "0 9 3 6 *",  # June 3rd
        start_date=date(2028, 6, 1),
        horizon_days=10,
        holidays=holidays,
        duration_days=2,
    )
    assert len(occs) == 1
    assert occs[0]["occurrence_date"] == "2028-06-03"
    assert occs[0]["scheduled_start_date"] == "2028-06-06"  # skips Sat 6/3, Sun 6/4, Holiday Mon 6/5
    assert occs[0]["end_date"] == "2028-06-07"


# ---------------------------------------------------------------------------
# Recurring rules API & idempotent materialization tests
# ---------------------------------------------------------------------------


def test_recurring_rules_crud_idempotent_materialize_and_archive_future(app):
    with TestClient(app) as admin_c, TestClient(app) as user_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            user_c.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        board = admin_c.get("/api/board").json()
        admin_id = next(u["id"] for u in board["users"] if u["username"] == "admin")
        type_id = board["task_types"][0]["id"]

        # Preview works for logged-in user and rejects invalid cron
        prev_ok = user_c.post(
            "/api/recurring/preview",
            json={"cron_expr": "0 9 * * 1", "duration_days": 1, "horizon_days": 30},
        )
        assert prev_ok.status_code == 200
        assert len(prev_ok.json()["occurrences"]) >= 3

        prev_bad = user_c.post("/api/recurring/preview", json={"cron_expr": "bad cron", "duration_days": 1})
        assert_error_code(prev_bad, "INVALID_CRON", 400)

        # Normal user cannot create/materialize recurring rules
        assert_error_code(
            user_c.post(
                "/api/recurring",
                json={
                    "name": "No",
                    "owner_id": admin_id,
                    "duration_days": 1,
                    "cron_expr": "0 9 * * 1",
                },
            ),
            "FORBIDDEN",
            403,
        )
        assert_error_code(user_c.post("/api/recurring/materialize"), "FORBIDDEN", 403)

        # Admin creates weekly Monday rule with horizon=21 days -> auto-materializes immediately
        create_r = admin_c.post(
            "/api/recurring",
            json={
                "name": "Weekly Standup Prep",
                "type_id": type_id,
                "owner_id": admin_id,
                "duration_days": 1,
                "note": "Auto-generated",
                "cron_expr": "0 9 * * 1",
                "horizon_days": 21,
                "enabled": True,
            },
        )
        assert create_r.status_code == 200, create_r.text
        created_data = create_r.json()
        rule = created_data["rule"]
        assert len(rule["next_runs"]) >= 1
        created_tasks = created_data["created_tasks"]
        assert len(created_tasks) >= 2
        assert all(t["recurring_rule_id"] == rule["id"] and t["occurrence_date"] for t in created_tasks)

        # GET /api/recurring lists the rule with next_runs
        rules = admin_c.get("/api/recurring").json()["rules"]
        assert any(r["id"] == rule["id"] for r in rules)

        # Re-running materialize is 100% idempotent (0 duplicates created)
        mat_r = admin_c.post("/api/recurring/materialize")
        assert mat_r.status_code == 200
        assert mat_r.json()["created_count"] == 0

        # Archiving one occurrence must NOT cause materialize to re-spawn it!
        first_occ = created_tasks[0]
        assert admin_c.post(f"/api/tasks/{first_occ['id']}/archive").status_code == 200
        mat_after_arch = admin_c.post("/api/recurring/materialize")
        assert mat_after_arch.status_code == 200
        assert mat_after_arch.json()["created_count"] == 0

        # PATCH rule to extend horizon (21 -> 35 days) materializes additional occurrences
        patch_r = admin_c.patch(
            f"/api/recurring/{rule['id']}", json={"horizon_days": 35, "name": "Updated Prep"}
        )
        assert patch_r.status_code == 200, patch_r.text
        assert patch_r.json()["rule"]["name"] == "Updated Prep"
        rule_tasks_after = [t for t in patch_r.json()["tasks"] if t.get("recurring_rule_id") == rule["id"]]
        assert len(rule_tasks_after) > len(created_tasks) - 1

        # DELETE with archive_future=true deletes rule and archives future todo occurrences
        del_r = admin_c.delete(f"/api/recurring/{rule['id']}?archive_future=true")
        assert del_r.status_code == 200, del_r.text
        assert del_r.json()["ok"] is True
        remaining_for_rule = [t for t in del_r.json()["tasks"] if t.get("recurring_rule_id") == rule["id"]]
        assert remaining_for_rule == []
        assert not any(r["id"] == rule["id"] for r in admin_c.get("/api/recurring").json()["rules"])
