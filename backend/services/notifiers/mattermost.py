from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

from backend.core.errors import AppError
from backend.core.netguard import NO_REDIRECT_OPENER, check_outbound_url, is_valid_http_url
from backend.core.netguard import NoRedirectHandler as _NoRedirectHandler  # noqa: F401  (re-exported)
from backend.services.notifiers.base import NotifierPlugin

_ORIG_URLOPEN = urllib.request.urlopen
_NO_REDIRECT_OPENER = NO_REDIRECT_OPENER
_is_valid_http_url = is_valid_http_url


def _validate_webhook_target(url: str, *, resolve_dns: bool = False) -> tuple[bool, str]:
    return check_outbound_url(url, resolve_dns=resolve_dns, field="webhook_url", kind="webhook")


class MattermostWebhookNotifier(NotifierPlugin):
    plugin_type = "mattermost"
    display_name = "Mattermost"

    def validate_config(self, config: dict[str, Any], *, require_complete: bool = False) -> dict[str, Any]:
        if not isinstance(config, dict):
            raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "Notification config must be an object")

        webhook_url = str(config.get("webhook_url") or "").strip()
        channel = str(config.get("channel") or "").strip()
        username = str(config.get("username") or "").strip()
        icon_emoji = str(config.get("icon_emoji") or "").strip()
        board_url = str(config.get("board_url") or "").strip()
        language = str(config.get("language") or "ja").strip().lower()
        if language not in ("ja", "zh", "en"):
            raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "language must be one of ja, zh, en")

        if require_complete and not webhook_url:
            raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "webhook_url is required when enabled")
        if webhook_url:
            ok, reason = _validate_webhook_target(webhook_url, resolve_dns=False)
            if not ok:
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", reason)
        if board_url and not _is_valid_http_url(board_url):
            raise AppError(
                400,
                "INVALID_NOTIFICATION_CONFIG",
                "board_url must be a valid http:// or https:// URL",
            )

        return {
            "webhook_url": webhook_url,
            "channel": channel,
            "username": username,
            "icon_emoji": icon_emoji,
            "board_url": board_url,
            "language": language,
        }

    def send(self, text: str, config: dict[str, Any]) -> tuple[bool, str]:
        webhook_url = str((config or {}).get("webhook_url") or "").strip()
        if not webhook_url:
            return False, "Missing or invalid Mattermost webhook_url"
        # Respect monkeypatched urlopen in unit tests while resolving DNS for live calls
        is_live_http = urllib.request.urlopen is _ORIG_URLOPEN
        ok_target, reason = _validate_webhook_target(webhook_url, resolve_dns=is_live_http)
        if not ok_target:
            return False, reason

        payload: dict[str, Any] = {"text": text}
        for key in ("channel", "username", "icon_emoji"):
            val = str((config or {}).get(key) or "").strip()
            if val:
                payload[key] = val

        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            webhook_url,
            data=data,
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "User-Agent": "worklog-gantt/1.0",
            },
            method="POST",
        )
        try:
            ctx = (
                _NO_REDIRECT_OPENER.open(req, timeout=10)
                if is_live_http
                else urllib.request.urlopen(req, timeout=10)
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
