from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from backend.core.errors import AppError
from backend.services.notifiers.base import NotifierPlugin


def _is_valid_http_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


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

        if require_complete and not webhook_url:
            raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "webhook_url is required when enabled")
        if webhook_url and not _is_valid_http_url(webhook_url):
            raise AppError(
                400,
                "INVALID_NOTIFICATION_CONFIG",
                "webhook_url must be a valid http:// or https:// URL",
            )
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
        }

    def send(self, text: str, config: dict[str, Any]) -> tuple[bool, str]:
        webhook_url = str((config or {}).get("webhook_url") or "").strip()
        if not webhook_url or not _is_valid_http_url(webhook_url):
            return False, "Missing or invalid Mattermost webhook_url"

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
            with urllib.request.urlopen(req, timeout=10) as resp:
                status = getattr(resp, "status", 200)
                if status and 200 <= int(status) < 300:
                    return True, ""
                body = resp.read(200).decode("utf-8", errors="replace")
                return False, f"HTTP {status}: {body}"
        except urllib.error.HTTPError as exc:
            try:
                err_body = exc.read(200).decode("utf-8", errors="replace")
            except Exception:
                err_body = ""
            return False, f"HTTP {exc.code}: {err_body or exc.reason}"
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
            return False, str(exc)
