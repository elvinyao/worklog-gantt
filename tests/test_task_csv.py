"""CSV task import (G-09)."""

from __future__ import annotations

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

HEADER = "kind,parent,name,type,owner,status,progress,start_date,end_date,duration_days,milestone,note\n"


def _upload(client: TestClient, text: str | bytes, *, dry_run: bool = False, board: int | None = None):
    data = text if isinstance(text, bytes) else text.encode("utf-8")
    form = {"dry_run": "1"} if dry_run else {}
    url = "/api/tasks/import-csv" + (f"?board={board}" if board else "")
    return client.post(url, files={"file": ("tasks.csv", data, "text/csv")}, data=form)


def _new_board(client: TestClient, name: str = "Import") -> int:
    created = client.post("/api/boards", json={"name": name})
    assert created.status_code == 201, created.text
    return created.json()["board"]["id"]


def test_import_creates_groups_children_and_top_level_tasks(admin_client: TestClient):
    board = _new_board(admin_client)
    # 2027-06-07 is a Monday. The child is listed before its group, the group is shorter than
    # its children, one start date falls on a Saturday, and one end date is given instead of a
    # duration.
    csv_text = HEADER + (
        "task,Launch,Build,コード,member_a,in_progress,40,2027-06-08,,3,0,\n"
        "group,,Launch,,admin,,,2027-06-07,,1,,Go-live plan\n"
        'task,Launch,"Review, sign-off",Testing,メンバーB,todo,,2027-06-12,,1,1,"line one\nline two"\n'
        "task,,Loose task,调查,,done,,2027/6/9,2027-06-11,,,\n"
    )
    dry = _upload(admin_client, csv_text, dry_run=True, board=board)
    assert dry.status_code == 200, dry.text
    assert dry.json() == {"ok": True, "rows": 4, "groups": 1, "adjusted": 1, "error_count": 0, "errors": []}
    assert admin_client.get(f"/api/board?board={board}").json()["tasks"] == [], "a dry run writes nothing"

    before_rev = admin_client.get(f"/api/board?board={board}").json()["board_rev"]
    res = _upload(admin_client, csv_text, board=board)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["rows"] == 4 and len(body["created_ids"]) == 4
    assert body["board_rev"] == before_rev + 1

    state = admin_client.get(f"/api/board?board={board}").json()
    assert state["conflicts"] == {"out_of_bounds": [], "overflowing_groups": [], "overlaps": []}
    tasks = {t["name"]: t for t in state["tasks"]}
    users = {u["id"]: u["username"] for u in state["users"]}
    types = {t["id"]: t["name"] for t in state["task_types"]}

    group = tasks["Launch"]
    assert group["kind"] == "group" and group["note"] == "Go-live plan"
    # Widened to hold its children: Mon 06-07 .. Mon 06-14 (the Saturday start moved to Monday).
    assert (group["start_date"], group["duration_days"]) == ("2027-06-07", 6)

    build = tasks["Build"]
    assert build["parent_id"] == group["id"]
    assert (build["status"], build["progress"], build["duration_days"]) == ("in_progress", 40, 3)
    assert users[build["owner_id"]] == "member_a" and types[build["type_id"]] == "コード"

    review = tasks["Review, sign-off"]
    assert review["start_date"] == "2027-06-14" and review["is_milestone"] is True
    assert review["note"] == "line one\nline two"
    assert types[review["type_id"]] == "テスト", "a type is matched by any of its names"
    assert users[review["owner_id"]] == "member_b", "an owner is matched by display name too"

    loose = tasks["Loose task"]
    assert loose["parent_id"] is None
    assert (loose["start_date"], loose["duration_days"]) == ("2027-06-09", 3)
    assert (loose["status"], loose["progress"]) == ("done", 100)
    assert users[loose["owner_id"]] == "admin", "no owner means the importing administrator"
    assert group["row_index"] < loose["row_index"], "top-level rows keep the file order"

    # The other board is untouched, and the import is audited.
    assert all(t["name"] != "Launch" for t in admin_client.get("/api/board").json()["tasks"])
    logs = admin_client.get("/api/admin/audit-logs").json()["logs"]
    assert any(log["action"] == "import_tasks_csv" for log in logs)


def test_import_into_existing_group_and_minimal_columns(admin_client: TestClient):
    board = _new_board(admin_client)
    first = _upload(
        admin_client, "name,start_date,kind,duration_days\nPhase 1,2027-06-07,group,5\n", board=board
    )
    assert first.status_code == 200, first.text

    ok = _upload(admin_client, "Name,Start Date,Parent\nStep A,2027-06-08,Phase 1\n", board=board)
    assert ok.status_code == 200, ok.text
    tasks = {t["name"]: t for t in admin_client.get(f"/api/board?board={board}").json()["tasks"]}
    assert tasks["Step A"]["parent_id"] == tasks["Phase 1"]["id"]
    assert tasks["Step A"]["duration_days"] == 1 and tasks["Step A"]["type_id"] is None

    # A child outside a group that is already on the board is refused: the board is not reshaped.
    outside = _upload(admin_client, "name,start_date,parent\nLate,2027-07-20,Phase 1\n", board=board)
    assert_error_code(outside, "INVALID_CSV", 400)
    assert outside.json()["errors"][0]["row"] == 2


def test_import_is_all_or_nothing_and_reports_rows(admin_client: TestClient):
    board = _new_board(admin_client)
    csv_text = HEADER + (
        "task,,Good,,,,,2027-06-07,,2,,\n"
        "task,,,,,,,2027-06-07,,2,,\n"
        "task,,Bad owner,,nobody,,,2027-06-07,,2,,\n"
        "task,Missing group,Orphan type,Nope,,later,150,June 7,,0,maybe,\n"
        "robot,,Bad kind,,,,,2027-06-07,,2,,\n"
    )
    dry = _upload(admin_client, csv_text, dry_run=True, board=board)
    assert dry.status_code == 200
    report = dry.json()
    assert report["ok"] is False and report["error_count"] == 4
    assert [e["row"] for e in report["errors"]] == [3, 4, 5, 6]
    assert "name is empty" in report["errors"][0]["message"]
    assert "unknown owner" in report["errors"][1]["message"]
    for needle in (
        "unknown task type",
        "status must be",
        "progress must be",
        "start_date must be",
        "milestone",
    ):
        assert needle in report["errors"][2]["message"]

    real = _upload(admin_client, csv_text, board=board)
    assert_error_code(real, "INVALID_CSV", 400)
    assert real.json()["error_count"] == 4
    assert admin_client.get(f"/api/board?board={board}").json()["tasks"] == []

    # Rows that are fine on their own but point at a parent that does not exist.
    orphan = _upload(admin_client, "name,start_date,parent\nChild,2027-06-07,Ghost\n", board=board)
    assert_error_code(orphan, "INVALID_CSV", 400)
    assert "was not found" in orphan.json()["errors"][0]["message"]


def test_import_edge_cases_found_in_review(admin_client: TestClient):
    board = _new_board(admin_client)

    # Numbers and dates that used to crash or slip through, with the row number a spreadsheet
    # shows (the blank line counts).
    bad = _upload(
        admin_client,
        "name,start_date,end_date,duration_days,progress\n"
        "A,2027-06-07,,inf,\n"
        "\n"
        "B,2027-06-07,,2,1e999\n"
        "C,27/6/7,,,\n"
        "D,2027-06-07,2199-12-31,,\n"
        "E,2027-06-07,,2.5,\n",
        dry_run=True,
        board=board,
    )
    assert bad.status_code == 200, bad.text
    assert [e["row"] for e in bad.json()["errors"]] == [2, 4, 5, 6, 7]
    assert "start_date must be" in bad.json()["errors"][2]["message"]
    assert "longer than" in bad.json()["errors"][3]["message"]

    # A milestone written on a weekend (start = end = Saturday) is one working day on Monday.
    ok = _upload(admin_client, "name,start_date,end_date\nWeekend,2027-06-12,2027-06-13\n", board=board)
    assert ok.status_code == 200, ok.text
    weekend = admin_client.get(f"/api/board?board={board}").json()["tasks"][0]
    assert (weekend["start_date"], weekend["duration_days"]) == ("2027-06-14", 1)

    # Two groups with one name: each child goes to the group written above it.
    twins = _upload(
        admin_client,
        "kind,parent,name,start_date,duration_days\n"
        "group,,Sprint,2027-07-05,5\n"
        "task,Sprint,First half,2027-07-05,2\n"
        "group,,Sprint,2027-07-12,5\n"
        "task,Sprint,Second half,2027-07-12,2\n",
        board=board,
    )
    assert twins.status_code == 200, twins.text
    tasks = admin_client.get(f"/api/board?board={board}").json()["tasks"]
    by_id = {t["id"]: t for t in tasks}
    first = next(t for t in tasks if t["name"] == "First half")
    second = next(t for t in tasks if t["name"] == "Second half")
    assert first["parent_id"] != second["parent_id"]
    assert by_id[first["parent_id"]]["start_date"] == "2027-07-05"
    assert by_id[second["parent_id"]]["start_date"] == "2027-07-12"
    # ...and now the board holds two groups called Sprint, so a bare reference is ambiguous.
    vague = _upload(admin_client, "name,start_date,parent\nX,2027-07-06,Sprint\n", board=board)
    assert "more than once" in vague.json()["errors"][0]["message"]

    # The export writes usernames and type names: they win over a display name or translation
    # of someone / something else that reads the same.
    made = admin_client.post(
        "/api/users",
        json={"username": "zed", "display_name": "member_a", "password": "longenough1"},
    )
    assert made.status_code == 200, made.text
    clash = _upload(admin_client, "name,start_date,owner\nMine,2027-08-02,member_a\n", board=board)
    assert clash.status_code == 200, clash.text
    state = admin_client.get(f"/api/board?board={board}").json()
    owner = next(t for t in state["tasks"] if t["name"] == "Mine")["owner_id"]
    assert {u["id"]: u["username"] for u in state["users"]}[owner] == "member_a"

    # Wrong delimiter and repeated columns are named instead of a bare "missing column".
    semi = _upload(admin_client, "name;start_date\nX;2027-06-07\n", board=board)
    assert "comma-separated" in semi.json()["detail"]
    twice = _upload(admin_client, "name,name,start_date\nX,Y,2027-06-07\n", board=board)
    assert "more than once" in twice.json()["detail"]

    # A dry run reads only: a stale revision does not refuse it, the real import does.
    rev = admin_client.get(f"/api/board?board={board}").json()["board_rev"]
    files = {"file": ("t.csv", b"name,start_date\nZ,2027-06-07\n", "text/csv")}
    url = f"/api/tasks/import-csv?board={board}"
    assert_error_code(
        admin_client.post(url, files=files, headers={"X-Board-Rev": str(rev + 3)}), "BOARD_CONFLICT", 409
    )

    # Oversized uploads are refused before parsing.
    big = b"name,start_date\n" + b"x" * (5 * 1024 * 1024 + 10)
    assert _upload(admin_client, big, board=board).status_code == 413


def test_import_file_level_refusals(admin_client: TestClient, user_client: TestClient):
    assert_error_code(_upload(admin_client, ""), "INVALID_CSV", 400)
    assert_error_code(_upload(admin_client, "name,owner\nX,admin\n"), "INVALID_CSV", 400)
    too_many = "name,start_date\n" + "".join(f"T{i},2027-06-07\n" for i in range(1001))
    assert_error_code(_upload(admin_client, too_many), "INVALID_CSV", 400)
    assert_error_code(
        _upload(admin_client, b"name,start_date\n\xff\xfe\x00bad,2027-06-07\n"), "INVALID_CSV", 400
    )
    assert admin_client.post("/api/tasks/import-csv", json={"csv_text": "x"}).status_code == 400
    assert _upload(user_client, "name,start_date\nX,2027-06-07\n").status_code == 403
    assert _upload(admin_client, "name,start_date\nX,2027-06-07\n", board=999).status_code == 404

    # Shift_JIS files, as Excel writes them on Japanese Windows, are read too.
    sjis = "name,start_date\n設計レビュー,2027-06-07\n".encode("cp932")
    board = _new_board(admin_client, "SJIS")
    assert _upload(admin_client, sjis, board=board).status_code == 200
    assert admin_client.get(f"/api/board?board={board}").json()["tasks"][0]["name"] == "設計レビュー"

    # An archived board is read-only.
    assert admin_client.post(f"/api/boards/{board}/archive").status_code == 200
    assert_error_code(
        _upload(admin_client, "name,start_date\nX,2027-06-07\n", board=board), "BOARD_ARCHIVED", 409
    )


def test_import_checks_the_board_revision(admin_client: TestClient):
    board = _new_board(admin_client)
    rev = admin_client.get(f"/api/board?board={board}").json()["board_rev"]
    stale = admin_client.post(
        f"/api/tasks/import-csv?board={board}",
        files={"file": ("t.csv", b"name,start_date\nX,2027-06-07\n", "text/csv")},
        headers={"X-Board-Rev": str(rev + 5)},
    )
    assert_error_code(stale, "BOARD_CONFLICT", 409)


def test_formula_guard_from_the_export_is_removed_again(admin_client: TestClient):
    board = _new_board(admin_client)
    res = _upload(admin_client, "name,start_date,note\n'=SUM(A1),2027-06-07,'-5 days\n", board=board)
    assert res.status_code == 200, res.text
    task = admin_client.get(f"/api/board?board={board}").json()["tasks"][0]
    assert (task["name"], task["note"]) == ("=SUM(A1)", "-5 days")
