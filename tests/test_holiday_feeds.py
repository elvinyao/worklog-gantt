"""Configurable holiday feed: country presets, custom iCal address, category filter (backlog I-03)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from tests.conftest import assert_error_code

US_ICS = """BEGIN:VCALENDAR
VERSION:2.0
X-WR-CALNAME:Holidays in United States
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270101
SUMMARY:New Year's Day
DESCRIPTION:Public holiday
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270214
SUMMARY:Valentine's Day
DESCRIPTION:Observance\\nTo hide observances, go to settings
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270416
SUMMARY:Emancipation Day
DESCRIPTION:Public holiday in District of Columbia
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270704
SUMMARY:Independence Day
END:VEVENT
END:VCALENDAR
"""


class _Resp:
    def __init__(self, body: str):
        self._body = body.encode("utf-8")
        self.status = 200

    def read(self, *_args: Any) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *_exc: Any):
        return False


@pytest.fixture()
def fetched(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Serve US_ICS for every fetch and record the requested URLs."""
    import backend.domain.holidays as hol_mod

    urls: list[str] = []

    def _fake(req, timeout=15):
        urls.append(req.full_url)
        return _Resp(US_ICS)

    monkeypatch.setattr(hol_mod.urllib.request, "urlopen", _fake)
    return urls


def _dates(resp_json: dict[str, Any]) -> list[str]:
    return [e["date"] for e in resp_json["statutory"]]


def test_defaults_and_presets_are_reported(admin_client: TestClient):
    hol = admin_client.get("/api/holidays").json()
    sc = hol["sync_config"]
    assert sc["ical_preset"] == "JP"
    assert sc["ical_url"] == ""
    assert "Public holiday" in sc["public_categories"] and "祝日" in sc["public_categories"]
    assert hol["feed_presets"][0] == "JP"
    assert {"US", "GB", "CN", "DE"} <= set(hol["feed_presets"])


def test_country_preset_picks_its_feed_and_keeps_nationwide_days_only(
    admin_client: TestClient, fetched: list[str], monkeypatch: pytest.MonkeyPatch
):
    # The environment override belongs to the default (Japan) preset only.
    monkeypatch.setenv("GOOGLE_HOLIDAYS_ICS_URL", "https://example.invalid/jp.ics")

    resp = admin_client.post("/api/holidays/sync", json={"ical_preset": "us"})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "en.usa%23holiday" in fetched[-1]
    # nationwide + no-category events; the observance and the regional day are left out
    assert _dates(body) == ["2027-01-01", "2027-07-04"]
    assert body["sync_config"]["ical_preset"] == "US"

    # the choice is remembered: the next plain sync (old path too) uses the same feed
    again = admin_client.post("/api/holidays/sync-google")
    assert again.status_code == 200
    assert "en.usa%23holiday" in fetched[-1]

    back = admin_client.post("/api/holidays/sync", json={"ical_preset": "JP"})
    assert back.status_code == 200
    assert fetched[-1] == "https://example.invalid/jp.ics"


def test_category_filter_is_configurable(admin_client: TestClient, fetched: list[str]):
    regional = admin_client.post(
        "/api/holidays/sync",
        json={
            "ical_preset": "US",
            "public_categories": ["Public holiday", "public holiday in district of columbia"],
        },
    ).json()
    assert _dates(regional) == ["2027-01-01", "2027-04-16", "2027-07-04"]

    # an empty list means "every event in the feed is a holiday"
    everything = admin_client.post("/api/holidays/sync", json={"public_categories": []}).json()
    assert _dates(everything) == ["2027-01-01", "2027-02-14", "2027-04-16", "2027-07-04"]
    assert everything["sync_config"]["public_categories"] == []

    # extra keywords still add single observances on top of the category filter
    extra = admin_client.post(
        "/api/holidays/sync",
        json={"public_categories": ["Public holiday"], "extra_observances": ["Valentine"]},
    ).json()
    assert _dates(extra) == ["2027-01-01", "2027-02-14", "2027-07-04"]


def test_custom_feed_address(admin_client: TestClient, fetched: list[str]):
    url = "https://calendar.example.com/team/holidays.ics?key=secret-token"
    resp = admin_client.post("/api/holidays/sync", json={"ical_preset": "custom", "ical_url": url})
    assert resp.status_code == 200, resp.text
    assert fetched[-1] == url
    assert resp.json()["sync_config"]["ical_url"] == url

    # custom without an address, unknown preset, non-http address: rejected, nothing fetched
    count = len(fetched)
    for bad in (
        {"ical_preset": "custom", "ical_url": ""},
        {"ical_preset": "ZZ"},
        {"ical_preset": "custom", "ical_url": "ftp://example.com/h.ics"},
        {"ical_preset": "custom", "ical_url": "file:///etc/passwd"},
        {"ical_preset": "custom", "ical_url": "x" * 600},
        {"public_categories": "x" * 100},
    ):
        assert_error_code(admin_client.post("/api/holidays/sync", json=bad), "INVALID_HOLIDAYS", 400)
    assert len(fetched) == count
    assert admin_client.get("/api/holidays").json()["sync_config"]["ical_url"] == url


def test_custom_feed_cannot_reach_internal_targets(admin_client: TestClient, fetched: list[str]):
    for target in (
        "http://127.0.0.1:8000/api/backup/json",
        "http://localhost/h.ics",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/h.ics",
        "http://[::ffff:127.0.0.1]/h.ics",
        "http://metadata.google.internal/computeMetadata/v1/",
    ):
        resp = admin_client.post("/api/holidays/sync", json={"ical_preset": "custom", "ical_url": target})
        assert_error_code(resp, "INVALID_HOLIDAYS", 400)
    assert fetched == []
    # the rejected address was not saved either
    assert admin_client.get("/api/holidays").json()["sync_config"]["ical_preset"] == "JP"


def test_custom_feed_address_is_hidden_from_members(
    admin_client: TestClient, user_client: TestClient, fetched: list[str]
):
    url = "https://calendar.example.com/private.ics?token=abc"
    assert (
        admin_client.post("/api/holidays/sync", json={"ical_preset": "custom", "ical_url": url}).status_code
        == 200
    )
    for path in ("/api/holidays", "/api/board"):
        assert admin_client.get(path).json()["sync_config"]["ical_url"] == url
        member_view = user_client.get(path).json()["sync_config"]
        assert member_view["ical_url"] == ""
        assert member_view["ical_preset"] == "custom"
    assert_error_code(user_client.post("/api/holidays/sync", json={"ical_preset": "US"}), "FORBIDDEN", 403)


def test_failed_sync_keeps_previous_source(admin_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    import backend.domain.holidays as hol_mod

    before = admin_client.get("/api/holidays").json()
    monkeypatch.setattr(
        hol_mod.urllib.request, "urlopen", lambda req, timeout=15: _Resp("BEGIN:VCALENDAR\nEND:VCALENDAR\n")
    )
    resp = admin_client.post("/api/holidays/sync", json={"ical_preset": "US"})
    assert_error_code(resp, "HOLIDAY_SYNC_FAILED", 502)
    after = admin_client.get("/api/holidays").json()
    assert after["sync_config"] == before["sync_config"]
    assert after["statutory"] == before["statutory"]


def test_holidays_file_written_before_feeds_were_configurable_still_loads(
    admin_client: TestClient, data_dir: Path
):
    import json

    path = data_dir / "holidays.json"
    old = {
        "sync_config": {
            "statutory_source": "google",
            "google_extra_observances": ["大晦日"],
            "last_synced_at": "",
        },
        "statutory": [{"date": "2027-01-01", "name": "元日"}],
        "company": [],
    }
    path.write_text(json.dumps(old, ensure_ascii=False), encoding="utf-8")
    sc = admin_client.get("/api/holidays").json()["sync_config"]
    assert sc["ical_preset"] == "JP"
    assert sc["google_extra_observances"] == ["大晦日"]
    assert "祝日" in sc["public_categories"]


def test_live_fetch_checks_where_the_feed_host_resolves_and_refuses_redirects(
    admin_client: TestClient, monkeypatch: pytest.MonkeyPatch
):
    """With the real urlopen in place the guard resolves the host name before anything is fetched."""
    import socket
    import urllib.error
    import urllib.request

    import backend.core.netguard as netguard

    resolved: list[str] = []

    def _resolve_to_loopback(host, port, *_args, **_kwargs):
        resolved.append(host)
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))]

    monkeypatch.setattr(netguard.socket, "getaddrinfo", _resolve_to_loopback)
    resp = admin_client.post(
        "/api/holidays/sync",
        json={"ical_preset": "custom", "ical_url": "https://calendar.example.test/h.ics"},
    )
    assert_error_code(resp, "INVALID_HOLIDAYS", 400)
    assert resolved == ["calendar.example.test"]

    ok, reason = netguard.check_outbound_url("https://calendar.example.test/h.ics", resolve_dns=True)
    assert not ok and "127.0.0.1" in reason

    # the opener used for custom feeds turns a redirect into an error instead of following it
    handler = netguard.NoRedirectHandler()
    with pytest.raises(urllib.error.HTTPError):
        handler.redirect_request(
            urllib.request.Request("https://calendar.example.test/h.ics"),
            None,
            302,
            "Found",
            {},
            "http://127.0.0.1/internal",
        )
