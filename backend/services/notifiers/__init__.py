from __future__ import annotations

from backend.services.notifiers.base import (
    NOTIFIER_REGISTRY,
    NotifierPlugin,
    get_notifier,
    list_plugins,
    register_notifier,
)
from backend.services.notifiers.email import SmtpEmailNotifier
from backend.services.notifiers.mattermost import MattermostWebhookNotifier
from backend.services.notifiers.webhooks import (
    GenericWebhookNotifier,
    SlackWebhookNotifier,
    TeamsWebhookNotifier,
)

register_notifier(MattermostWebhookNotifier())
register_notifier(SlackWebhookNotifier())
register_notifier(TeamsWebhookNotifier())
register_notifier(GenericWebhookNotifier())
register_notifier(SmtpEmailNotifier())

__all__ = [
    "NOTIFIER_REGISTRY",
    "NotifierPlugin",
    "MattermostWebhookNotifier",
    "register_notifier",
    "get_notifier",
    "list_plugins",
]
