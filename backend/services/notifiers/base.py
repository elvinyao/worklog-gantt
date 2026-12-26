from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

from backend.core.errors import AppError


class NotifierPlugin(ABC):
    plugin_type: str
    display_name: str
    # Config keys that are never sent back to the browser (the API reports `<key>_set` instead)
    # and that an update leaves untouched when it sends an empty value.
    secret_fields: tuple[str, ...] = ()
    # True when the plugin delivers one message per task owner (`send_to`) instead of one post.
    per_owner: bool = False
    # Config keys a stored secret is tied to: when one changes, the secret must be sent again
    # (otherwise a kept password could be pointed at another server).
    secret_bound_fields: tuple[str, ...] = ()

    def default_config(self) -> dict[str, Any]:
        """Config of a newly created channel."""
        return self.validate_config({}, require_complete=False)

    def send_to(
        self, messages: list[dict[str, str]], config: dict[str, Any]
    ) -> list[tuple[bool, str]]:  # pragma: no cover - only per-owner plugins implement it
        """Deliver `[{to, subject, text}]`, one result per message. Per-owner plugins only."""
        raise NotImplementedError

    @abstractmethod
    def validate_config(self, config: dict[str, Any], *, require_complete: bool = False) -> dict[str, Any]:
        """Validate and normalize plugin configuration."""

    @abstractmethod
    def send(self, text: str, config: dict[str, Any]) -> tuple[bool, str]:
        """Deliver `text` using `config`. Returns (ok, error_detail)."""


NOTIFIER_REGISTRY: dict[str, NotifierPlugin] = {}


def register_notifier(plugin: NotifierPlugin) -> None:
    NOTIFIER_REGISTRY[plugin.plugin_type] = plugin


def get_notifier(plugin_type: str) -> NotifierPlugin:
    plugin = NOTIFIER_REGISTRY.get(plugin_type)
    if plugin is None:
        raise AppError(400, "INVALID_NOTIFICATION_CONFIG", f"Unknown notification plugin: {plugin_type!r}")
    return plugin


def list_plugins() -> list[dict[str, Any]]:
    return [
        {"plugin_type": p.plugin_type, "display_name": p.display_name, "per_owner": p.per_owner}
        for p in NOTIFIER_REGISTRY.values()
    ]
