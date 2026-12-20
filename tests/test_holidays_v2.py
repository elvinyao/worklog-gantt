"""Tests for structured holidays, legacy compat, CSV UTF-8/Shift_JIS import, and Google iCal sync."""

from __future__ import annotations

import json
import urllib.error
from pathlib import Path

from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

SAMPLE_ICS = """BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//Japanese Holidays//EN
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270101
SUMMARY:元日
DESCRIPTION:祝日
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270111
SUMMARY:成人の日
DESCRIPTION:Public holiday
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270203
SUMMARY:節分
DESCRIPTION:行事
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270503
SUMMARY:憲法記念日\\, テスト
DESCRIPTION:祝日
END:VEVENT
END:VCALENDAR
"""


class _FakeUrlopenResp:
    def __init__(self, body: bytes, status: int = 200):
        self._body = body
        self.status = status

    def read(self) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def test_default_structured_jp_holidays_and_legacy_file_compat(admin_client: TestClient, data_dir: Path):
    hol = admin_client.get("/api/holidays").json()
    assert set(hol.keys()) >= {"holidays", "holiday_names", "statutory", "company"}
    assert "2026-01-01" in hol["holidays"]
    assert hol["holiday_names"].get("2026-01-01") == "元日"
    assert any(e["date"] == "2026-12-29" for e in hol["company"])

    # Board endpoint mirrors structured holiday fields
    board = admin_client.get("/api/board").json()
    assert board["holidays"] == hol["holidays"]
    assert board["holiday_names"] == hol["holiday_names"]
    assert board["statutory"] == hol["statutory"]
    assert board["company"] == hol["company"]

    # Structured PUT saves statutory & company cleanly
    put_s = admin_client.put(
        "/api/holidays",
        json={
            "statutory": [{"date": "2028-01-01", "name": "元日"}],
            "company": [{"date": "2028-12-30", "name": "年末休暇"}],
        },
    )
    assert put_s.status_code == 200, put_s.text
    s_data = put_s.json()
    assert s_data["holidays"] == ["2028-01-01", "2028-12-30"]
    assert s_data["holiday_names"] == {"2028-01-01": "元日", "2028-12-30": "年末休暇"}

    # External legacy flat array file is transparently read as company entries
    hol_file = data_dir / "holidays.json"
    hol_file.write_text(json.dumps(["2028-08-14", "2028-08-15"]), encoding="utf-8")
    after_legacy = admin_client.get("/api/holidays").json()
    assert after_legacy["holidays"] == ["2028-08-14", "2028-08-15"]
    assert after_legacy["statutory"] == []
    assert after_legacy["company"] == [
        {"date": "2028-08-14", "name": ""},
        {"date": "2028-08-15", "name": ""},
    ]


def test_holidays_csv_import_utf8_and_shift_jis(admin_client: TestClient):
    # Reset holidays first
    assert admin_client.put("/api/holidays", json={"statutory": [], "company": []}).status_code == 200

    # 1. Cabinet Office style Shift_JIS (cp932) CSV with YYYY/M/D -> auto-detects `statutory`
    sjis_csv = (
        "国民の祝日・休日月日,国民の祝日・休日名称\r\n2028/1/1,元日\r\n2028/2/11,建国記念の日\r\n".encode(
            "cp932"
        )
    )
    r_sjis = admin_client.post(
        "/api/holidays/import-csv",
        files={"file": ("syukujitsu.csv", sjis_csv, "text/csv")},
    )
    assert r_sjis.status_code == 200, r_sjis.text
    d1 = r_sjis.json()
    assert d1["target"] == "statutory"
    assert d1["imported_count"] == 2
    assert d1["statutory"] == [
        {"date": "2028-01-01", "name": "元日"},
        {"date": "2028-02-11", "name": "建国記念の日"},
    ]

    # 2. UTF-8 with BOM CSV using YYYY-MM-DD -> auto-detects `company` and preserves `statutory`
    utf8_csv = "\ufeffdate,name\n2028-08-14,夏季休暇\n2028-12-29,年末休暇\n".encode("utf-8")
    r_utf8 = admin_client.post(
        "/api/holidays/import-csv",
        files={"file": ("company.csv", utf8_csv, "text/csv")},
    )
    assert r_utf8.status_code == 200, r_utf8.text
    d2 = r_utf8.json()
    assert d2["target"] == "company"
    assert d2["imported_count"] == 2
    assert len(d2["statutory"]) == 2
    assert d2["company"] == [
        {"date": "2028-08-14", "name": "夏季休暇"},
        {"date": "2028-12-29", "name": "年末休暇"},
    ]
    assert d2["holiday_names"]["2028-08-14"] == "夏季休暇"

    # 3. JSON body csv_text with explicit target override
    r_json = admin_client.post(
        "/api/holidays/import-csv",
        json={"csv_text": "2028-05-01,創立記念日\n", "target": "company"},
    )
    assert r_json.status_code == 200
    assert any(e["date"] == "2028-05-01" and e["name"] == "創立記念日" for e in r_json.json()["company"])

    # 4. Invalid CSV -> 400 INVALID_CSV
    bad = admin_client.post("/api/holidays/import-csv", json={"csv_text": "header\nnot-a-date,Oops\n"})
    assert_error_code(bad, "INVALID_CSV", 400)


def test_holidays_google_sync_success_and_502_preserves_existing(admin_client: TestClient, monkeypatch):
    # Seed distinct statutory + company holidays beforehand
    assert (
        admin_client.put(
            "/api/holidays",
            json={
                "statutory": [{"date": "2026-01-01", "name": "Old Statutory"}],
                "company": [{"date": "2027-12-29", "name": "Company Break"}],
            },
        ).status_code
        == 200
    )

    monkeypatch.setenv("GOOGLE_HOLIDAYS_ICS_URL", "http://127.0.0.1.invalid/basic.ics")

    # Monkeypatch urllib.request.urlopen to return our fixture ICS
    import backend.domain.holidays as hol_mod

    monkeypatch.setattr(
        hol_mod.urllib.request,
        "urlopen",
        lambda req, timeout=15: _FakeUrlopenResp(SAMPLE_ICS.encode("utf-8")),
    )

    ok_r = admin_client.post("/api/holidays/sync-google")
    assert ok_r.status_code == 200, ok_r.text
    synced = ok_r.json()
    assert synced["synced_count"] == 3
    # Non-holiday observance (節分 / 行事) filtered out; comma unescaped; company preserved!
    assert synced["statutory"] == [
        {"date": "2027-01-01", "name": "元日"},
        {"date": "2027-01-11", "name": "成人の日"},
        {"date": "2027-05-03", "name": "憲法記念日, テスト"},
    ]
    assert synced["company"] == [{"date": "2027-12-29", "name": "Company Break"}]

    # Simulate network failure -> 502 HOLIDAY_SYNC_FAILED and previous data remains intact
    def _fail_urlopen(req, timeout=15):
        raise urllib.error.URLError("simulated network timeout")

    monkeypatch.setattr(hol_mod.urllib.request, "urlopen", _fail_urlopen)
    fail_r = admin_client.post("/api/holidays/sync-google")
    assert_error_code(fail_r, "HOLIDAY_SYNC_FAILED", 502)

    after_fail = admin_client.get("/api/holidays").json()
    assert after_fail["statutory"] == synced["statutory"]
    assert after_fail["company"] == synced["company"]
