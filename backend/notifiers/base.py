from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

from backend.errors import AppError


class NotifierPlugin(ABC):
    plugin_type: str
    display_name: str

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


def list_plugins() -> list[dict[str, str]]:
    return [
        {"plugin_type": p.plugin_type, "display_name": p.display_name}
        for p in NOTIFIER_REGISTRY.values()
    ]
