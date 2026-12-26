"""Incoming-webhook notifiers besides Mattermost: Slack, Microsoft Teams and a generic JSON webhook.

All three post one JSON document to an administrator-supplied address through the outbound
guard (`backend/core/netguard.py`): blocked internal targets, DNS re-checked on send, redirects
refused. They differ only in the body they build from the digest text.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

from backend.core.errors import AppError
from backend.core.netguard import NO_REDIRECT_OPENER, check_outbound_url, is_valid_http_url
from backend.services.notifiers.base import NotifierPlugin
from backend.services.notifiers.markup import to_plain, to_slack_mrkdwn, to_teams_card

_ORIG_URLOPEN = urllib.request.urlopen
REMINDER_LANGUAGES = ("ja", "zh", "en")


def post_json(webhook_url: str, payload: dict[str, Any], *, timeout: int = 10) -> tuple[bool, str]:
    """POST `payload` as JSON. Returns (ok, error_detail); never raises for network failures."""
    # Unit tests replace urlopen; a live call resolves DNS first and refuses redirects.
    is_live_http = urllib.request.urlopen is _ORIG_URLOPEN
    ok_target, reason = check_outbound_url(
        webhook_url, resolve_dns=is_live_http, field="webhook_url", kind="webhook"
    )
    if not ok_target:
        return False, reason
    req = urllib.request.Request(
        webhook_url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json; charset=utf-8", "User-Agent": "wbs-gantt/1.0"},
        method="POST",
    )
    try:
        ctx = (
            NO_REDIRECT_OPENER.open(req, timeout=timeout)
            if is_live_http
            else urllib.request.urlopen(req, timeout=timeout)
        )
        with ctx as resp:
            status = getattr(resp, "status", 200)
            if status and 200 <= int(status) < 300:
                return True, ""
            return False, f"HTTP {status}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}: {exc.reason or 'Request failed'}"
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        return False, str(exc)


def validate_common_config(config: Any) -> dict[str, str]:
    """`board_url` and `language`, which every channel has."""
    if not isinstance(config, dict):
        raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "Notification config must be an object")
    board_url = str(config.get("board_url") or "").strip()
    if board_url and not is_valid_http_url(board_url):
        raise AppError(
            400, "INVALID_NOTIFICATION_CONFIG", "board_url must be a valid http:// or https:// URL"
        )
    language = str(config.get("language") or "ja").strip().lower()
    if language not in REMINDER_LANGUAGES:
        raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "language must be one of ja, zh, en")
    return {"board_url": board_url, "language": language}


class _JsonWebhookNotifier(NotifierPlugin):
    def validate_config(self, config: dict[str, Any], *, require_complete: bool = False) -> dict[str, Any]:
        common = validate_common_config(config)
        webhook_url = str(config.get("webhook_url") or "").strip()
        if require_complete and not webhook_url:
            raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "webhook_url is required when enabled")
        if webhook_url:
            ok, reason = check_outbound_url(webhook_url, field="webhook_url", kind="webhook")
            if not ok:
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", reason)
        return {"webhook_url": webhook_url, **common}

    def build_payload(self, text: str, config: dict[str, Any]) -> dict[str, Any]:
        raise NotImplementedError

    def send(self, text: str, config: dict[str, Any]) -> tuple[bool, str]:
        webhook_url = str((config or {}).get("webhook_url") or "").strip()
        if not webhook_url:
            return False, f"Missing {self.display_name} webhook_url"
        return post_json(webhook_url, self.build_payload(text, config or {}))


class SlackWebhookNotifier(_JsonWebhookNotifier):
    plugin_type = "slack"
    display_name = "Slack"

    def build_payload(self, text: str, config: dict[str, Any]) -> dict[str, Any]:
        return {"text": to_slack_mrkdwn(text)}


class TeamsWebhookNotifier(_JsonWebhookNotifier):
    plugin_type = "teams"
    display_name = "Microsoft Teams"

    def build_payload(self, text: str, config: dict[str, Any]) -> dict[str, Any]:
        return to_teams_card(text)


class GenericWebhookNotifier(_JsonWebhookNotifier):
    """For anything else (n8n, Zapier, a chat tool with a compatible hook): Markdown and plain text."""

    plugin_type = "webhook"
    display_name = "Webhook (JSON)"

    def build_payload(self, text: str, config: dict[str, Any]) -> dict[str, Any]:
        return {"source": "wbs-gantt", "text": text, "plain_text": to_plain(text)}
