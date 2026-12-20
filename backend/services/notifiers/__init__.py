from __future__ import annotations

from backend.services.notifiers.base import (
    NOTIFIER_REGISTRY,
    NotifierPlugin,
    get_notifier,
    list_plugins,
    register_notifier,
)
from backend.services.notifiers.mattermost import MattermostWebhookNotifier

register_notifier(MattermostWebhookNotifier())

__all__ = [
    "NOTIFIER_REGISTRY",
    "NotifierPlugin",
    "MattermostWebhookNotifier",
    "register_notifier",
    "get_notifier",
    "list_plugins",
]
