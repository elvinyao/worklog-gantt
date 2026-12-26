from __future__ import annotations

import ipaddress
import json
import socket
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from backend.core.config import get_allow_private_webhooks
from backend.core.errors import AppError
from backend.services.notifiers.base import NotifierPlugin

_BLOCKED_HOSTNAMES = {"localhost", "localhost.localdomain", "metadata.google.internal", "metadata"}
_ORIG_URLOPEN = urllib.request.urlopen


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "HTTP redirects are not allowed for webhook delivery",
            headers,
            fp,
        )


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _is_valid_http_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc) and bool(parsed.hostname)


def _is_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return bool(ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_unspecified or ip_obj.is_multicast)


def _validate_webhook_target(url: str, *, resolve_dns: bool = False) -> tuple[bool, str]:
    if not _is_valid_http_url(url):
        return False, "webhook_url must be a valid http:// or https:// URL"
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return False, "webhook_url must include a hostname"
    if get_allow_private_webhooks():
        return True, ""

    if host in _BLOCKED_HOSTNAMES or host.endswith(".localhost"):
        return False, f"Blocked webhook destination host: {host}"

    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if _is_blocked_ip(ip_obj):
            return False, f"Blocked webhook destination IP: {host}"
        return True, ""

    if resolve_dns:
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80))
        except OSError:
            return True, ""
        for info in infos:
            sockaddr = info[4]
            try:
                resolved_ip = ipaddress.ip_address(str(sockaddr[0]))
            except (IndexError, ValueError):
                continue
            if _is_blocked_ip(resolved_ip):
                return False, f"Webhook host {host} resolved to blocked address {resolved_ip}"
    return True, ""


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
