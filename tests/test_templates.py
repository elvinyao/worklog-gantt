"""Tests for parent-child task templates (create, from-group capture, apply, validation, RBAC)."""

from __future__ import annotations

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code


def test_templates_create_validate_update_apply_and_from_group(app):
    with TestClient(app) as admin_c, TestClient(app) as user_c:
        assert (
            admin_c.post("/api/auth/login", json={"username": "admin", "password": "admin123"}).status_code
            == 200
        )
        assert (
            user_c.post("/api/auth/login", json={"username": "member_a", "password": "user123"}).status_code
            == 200
        )

        # Clear holidays for predictable working-day offset math in June 2028
        assert admin_c.put("/api/holidays", json={"holidays": []}).status_code == 200

        board = admin_c.get("/api/board").json()
        users = {u["username"]: u["id"] for u in board["users"]}
        type_ids = [tt["id"] for tt in board["task_types"]]

        # Normal user can list templates, gets 403 on write/apply
        assert user_c.get("/api/templates").status_code == 200
        assert_error_code(
            user_c.post(
                "/api/templates",
                json={"name": "Nope", "group_name": "G", "group_duration_days": 5, "children": []},
            ),
            "FORBIDDEN",
            403,
        )

        # Validation: child overflowing group_duration_days -> 400 TEMPLATE_INVALID
        bad_overflow = admin_c.post(
            "/api/templates",
            json={
                "name": "Overflow Tpl",
                "group_name": "G",
                "group_duration_days": 5,
                "children": [
                    {
                        "name": "Too Long",
                        "type_id": type_ids[0],
                        "offset_working_days": 3,
                        "duration_days": 3,  # 3 + 3 > 5
                        "lane_index": 0,
                    }
                ],
            },
        )
        assert_error_code(bad_overflow, "TEMPLATE_INVALID", 400)

        # Validation: overlapping children on same lane -> 400 TEMPLATE_INVALID
        bad_overlap = admin_c.post(
            "/api/templates",
            json={
                "name": "Overlap Tpl",
                "group_name": "G",
                "group_duration_days": 6,
                "children": [
                    {
                        "name": "C1",
                        "type_id": type_ids[0],
                        "offset_working_days": 0,
                        "duration_days": 3,
                        "lane_index": 0,
                    },
                    {
                        "name": "C2",
                        "type_id": type_ids[1],
                        "offset_working_days": 2,
                        "duration_days": 2,
                        "lane_index": 0,
                    },
                ],
            },
        )
        assert_error_code(bad_overlap, "TEMPLATE_INVALID", 400)

        # Create valid template with 3 children across 2 lanes (lanes 0 and 2 -> compacted to 0 and 1)
        create_r = admin_c.post(
            "/api/templates",
            json={
                "name": "Release Cycle",
                "group_name": "Release Sprint",
                "group_duration_days": 6,
                "default_owner_id": users["admin"],
                "note": "Standard release checklist",
                "children": [
                    {
                        "name": "Spec",
                        "type_id": type_ids[0],
                        "owner_id": users["member_a"],
                        "offset_working_days": 0,
                        "duration_days": 2,
                        "lane_index": 0,
                        "note": "Write spec",
                    },
                    {
                        "name": "Build",
                        "type_id": type_ids[2],
                        "owner_id": users["member_b"],
                        "offset_working_days": 2,
                        "duration_days": 3,
                        "lane_index": 0,
                        "note": "Implement",
                    },
                    {
                        "name": "QA",
                        "type_id": type_ids[3],
                        "owner_id": None,  # inherits group owner
                        "offset_working_days": 4,
                        "duration_days": 2,
                        "lane_index": 2,
                        "note": "Verify",
                    },
                ],
            },
        )
        assert create_r.status_code == 200, create_r.text
        tpl = create_r.json()["template"]
        assert tpl["name"] == "Release Cycle"
        assert sorted({c["lane_index"] for c in tpl["children"]}) == [0, 1]

        # Apply template starting on Saturday 2028-06-03 -> snaps to Monday 2028-06-05!
        board_before = admin_c.get("/api/board").json()
        rev_before = board_before["board_rev"]
        top_before = {t["id"]: t["row_index"] for t in board_before["tasks"] if t.get("parent_id") is None}
        apply_r = admin_c.post(
            f"/api/templates/{tpl['id']}/apply",
            json={
                "start_date": "2028-06-03",
                "group_name": "Release v2.0",
                "owner_id": users["member_c"],
                "expected_rev": rev_before,
            },
        )
        assert apply_r.status_code == 200, apply_r.text
        applied = apply_r.json()
        assert applied["board_rev"] == rev_before + 1
        assert len(applied["created_ids"]) == 4  # 1 group + 3 children

        group = applied["group"]
        assert group["name"] == "Release v2.0"
        assert group["row_index"] == 0
        assert group["start_date"] == "2028-06-05"
        assert group["duration_days"] == 6
        assert group["owner_id"] == users["member_c"]
        assert group["lanes"] == 2
        top_after = {t["id"]: t["row_index"] for t in applied["tasks"] if t.get("parent_id") is None}
        for tid, old_r in top_before.items():
            assert top_after[tid] == old_r + 1

        kids = [t for t in applied["tasks"] if t.get("parent_id") == group["id"]]
        kids_by_name = {k["name"]: k for k in kids}
        assert kids_by_name["Spec"]["start_date"] == "2028-06-05"  # offset 0 (Mon)
        assert kids_by_name["Spec"]["lane_index"] == 0
        assert kids_by_name["Build"]["start_date"] == "2028-06-07"  # offset 2 (Wed)
        assert kids_by_name["Build"]["lane_index"] == 0
        assert kids_by_name["QA"]["start_date"] == "2028-06-09"  # offset 4 (Fri)
        assert kids_by_name["QA"]["lane_index"] == 1
        assert kids_by_name["QA"]["owner_id"] == users["member_c"]  # inherited override owner

        # Capture template from existing group via /api/templates/from-group/{group_id}
        cap_r = admin_c.post(
            f"/api/templates/from-group/{group['id']}",
            json={"name": "Captured Release"},
        )
        assert cap_r.status_code == 200, cap_r.text
        captured = cap_r.json()["template"]
        assert captured["name"] == "Captured Release"
        assert captured["group_name"] == "Release v2.0"
        assert captured["group_duration_days"] == 6
        cap_by_name = {c["name"]: c for c in captured["children"]}
        assert cap_by_name["Spec"]["offset_working_days"] == 0
        assert cap_by_name["Build"]["offset_working_days"] == 2
        assert cap_by_name["QA"]["offset_working_days"] == 4
        assert cap_by_name["QA"]["lane_index"] == 1

        # Cannot capture from non-group task -> 400 TEMPLATE_INVALID
        spec_id = kids_by_name["Spec"]["id"]
        bad_cap = admin_c.post(f"/api/templates/from-group/{spec_id}")
        assert_error_code(bad_cap, "TEMPLATE_INVALID", 400)

        # PATCH and DELETE template
        upd = admin_c.patch(f"/api/templates/{tpl['id']}", json={"name": "Release Cycle v2"})
        assert upd.status_code == 200
        assert upd.json()["template"]["name"] == "Release Cycle v2"

        assert admin_c.delete(f"/api/templates/{tpl['id']}").status_code == 200
        assert admin_c.delete(f"/api/templates/{captured['id']}").status_code == 200
        assert admin_c.get("/api/templates").json()["templates"] == []
