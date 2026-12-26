"""E-mail notifier: each task owner gets their own digest over SMTP (stdlib `smtplib`).

The SMTP password is the one deployment secret this app stores. It lives in the channel config,
is never returned by the API (`secret_fields`) and is only ever sent to the configured server.
"""

from __future__ import annotations

import re
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
from typing import Any

from backend.core.errors import AppError
from backend.core.netguard import check_outbound_host
from backend.domain.schemas import normalize_email
from backend.services.notifiers.base import NotifierPlugin
from backend.services.notifiers.markup import to_html, to_plain
from backend.services.notifiers.webhooks import validate_common_config

SMTP_SECURITY_MODES = ("starttls", "ssl", "none")
_DEFAULT_PORTS = {"starttls": 587, "ssl": 465, "none": 25}
SMTP_TIMEOUT_SECONDS = 15
_HOST_RE = re.compile(r"^[A-Za-z0-9.\-:\[\]]+$")


def _clean_header(value: str) -> str:
    return re.sub(r"[\r\n]+", " ", str(value or "")).strip()


class SmtpEmailNotifier(NotifierPlugin):
    plugin_type = "email"
    display_name = "E-mail (SMTP)"
    secret_fields = ("smtp_password",)
    per_owner = True
    # The stored password belongs to this server and account: changing either needs it again.
    secret_bound_fields = ("smtp_host", "smtp_port", "smtp_username")

    def validate_config(self, config: dict[str, Any], *, require_complete: bool = False) -> dict[str, Any]:
        common = validate_common_config(config)

        def bad(detail: str) -> AppError:
            return AppError(400, "INVALID_NOTIFICATION_CONFIG", detail)

        host = str(config.get("smtp_host") or "").strip()
        if host and not _HOST_RE.match(host):
            raise bad("smtp_host must be a host name or IP address")
        security = str(config.get("smtp_security") or "starttls").strip().lower()
        if security not in SMTP_SECURITY_MODES:
            raise bad("smtp_security must be one of starttls, ssl, none")
        raw_port = config.get("smtp_port")
        if raw_port in (None, ""):
            port = _DEFAULT_PORTS[security]
        else:
            try:
                port = int(raw_port)
            except (TypeError, ValueError) as exc:
                raise bad("smtp_port must be a number between 1 and 65535") from exc
            if isinstance(raw_port, bool) or not 1 <= port <= 65535:
                raise bad("smtp_port must be a number between 1 and 65535")
        username = str(config.get("smtp_username") or "").strip()
        password = str(config.get("smtp_password") or "")
        try:
            from_address = normalize_email(config.get("from_address"), field="from_address")
        except AppError as exc:
            raise bad(exc.detail) from exc
        from_name = _clean_header(str(config.get("from_name") or ""))[:80]

        if host:
            ok, reason = check_outbound_host(host, port, field="smtp_host", kind="mail server")
            if not ok:
                raise bad(reason)
        if password and security == "none" and require_complete:
            raise bad("A password is not sent without encryption: choose STARTTLS or SSL/TLS")
        if require_complete and not host:
            raise bad("smtp_host is required when enabled")
        if require_complete and not from_address:
            raise bad("from_address is required when enabled")

        return {
            "smtp_host": host,
            "smtp_port": port,
            "smtp_security": security,
            "smtp_username": username,
            "smtp_password": password,
            "from_address": from_address,
            "from_name": from_name,
            **common,
        }

    def send(self, text: str, config: dict[str, Any]) -> tuple[bool, str]:
        return False, "The e-mail channel sends one message per task owner"

    def _connect(self, config: dict[str, Any]) -> smtplib.SMTP:
        host = str(config.get("smtp_host") or "")
        port = int(config.get("smtp_port") or 0)
        security = str(config.get("smtp_security") or "starttls")
        ok, reason = check_outbound_host(host, port, resolve_dns=True, field="smtp_host", kind="mail server")
        if not ok:
            raise OSError(reason)
        context = ssl.create_default_context()
        if security == "ssl":
            client: smtplib.SMTP = smtplib.SMTP_SSL(host, port, timeout=SMTP_TIMEOUT_SECONDS, context=context)
        else:
            client = smtplib.SMTP(host, port, timeout=SMTP_TIMEOUT_SECONDS)
        try:
            if security == "starttls":
                client.starttls(context=context)
            username = str(config.get("smtp_username") or "")
            password = str(config.get("smtp_password") or "")
            if password and security == "none":
                # Also refused when saving; a restored backup can still carry such a config.
                raise OSError("A password is not sent without encryption: choose STARTTLS or SSL/TLS")
            if username:
                client.login(username, password)
        except Exception:
            client.close()
            raise
        return client

    def build_message(self, message: dict[str, str], config: dict[str, Any]) -> EmailMessage:
        from_address = str(config.get("from_address") or "")
        from_name = _clean_header(str(config.get("from_name") or ""))
        msg = EmailMessage()
        msg["Subject"] = _clean_header(message.get("subject") or "WBS Gantt")
        # formataddr quotes a display name with commas, colons or quotes; pasted together
        # by hand such a name would be read as several senders.
        msg["From"] = formataddr((from_name, from_address)) if from_name else from_address
        msg["To"] = _clean_header(message["to"])
        msg["Date"] = formatdate(localtime=True)
        msg["Message-ID"] = make_msgid(domain=from_address.rsplit("@", 1)[-1] or None)
        msg["Auto-Submitted"] = "auto-generated"
        msg.set_content(to_plain(message["text"]))
        msg.add_alternative(to_html(message["text"]), subtype="html")
        return msg

    def send_to(self, messages: list[dict[str, str]], config: dict[str, Any]) -> list[tuple[bool, str]]:
        if not messages:
            return []
        try:
            client = self._connect(config)
        except (smtplib.SMTPException, OSError, ValueError) as exc:
            return [(False, f"SMTP connection failed: {exc}")] * len(messages)
        results: list[tuple[bool, str]] = []
        try:
            for message in messages:
                try:
                    client.send_message(self.build_message(message, config))
                    results.append((True, ""))
                except Exception as exc:  # one bad message must not hide what was already delivered
                    results.append((False, f"{message['to']}: {exc}"))
        finally:
            try:
                client.quit()
            except (smtplib.SMTPException, OSError):
                client.close()
        return results
