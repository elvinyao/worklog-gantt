"""Outbound-request guard shared by everything that fetches an administrator-supplied URL.

Blocks loopback, link-local (cloud metadata), unspecified and multicast targets unless
ALLOW_PRIVATE_WEBHOOKS is on, and provides an opener that refuses HTTP redirects so an allowed
host cannot bounce the request to a blocked one.
"""

from __future__ import annotations

import ipaddress
import socket
import urllib.error
import urllib.parse
import urllib.request

from backend.core.config import get_allow_private_webhooks

BLOCKED_HOSTNAMES = {"localhost", "localhost.localdomain", "metadata.google.internal", "metadata"}


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "HTTP redirects are not allowed for this request",
            headers,
            fp,
        )


NO_REDIRECT_OPENER = urllib.request.build_opener(NoRedirectHandler())


def is_valid_http_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit(url)
    return parsed.scheme in ("http", "https") and bool(parsed.netloc) and bool(parsed.hostname)


def is_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    # ::ffff:127.0.0.1 reaches the same place as 127.0.0.1: judge the IPv4 address inside.
    mapped = getattr(ip_obj, "ipv4_mapped", None)
    if mapped is not None:
        ip_obj = mapped
    return bool(ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_unspecified or ip_obj.is_multicast)


def check_outbound_url(
    url: str,
    *,
    resolve_dns: bool = False,
    field: str = "URL",
    kind: str = "request",
) -> tuple[bool, str]:
    """Return (ok, reason). `field` and `kind` only shape the wording of the reason."""
    if not is_valid_http_url(url):
        return False, f"{field} must be a valid http:// or https:// URL"
    parsed = urllib.parse.urlsplit(url)
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return False, f"{field} has an invalid port"
    return check_outbound_host(
        parsed.hostname or "",
        port,
        resolve_dns=resolve_dns,
        field=field,
        kind=kind,
    )


def check_outbound_host(
    host: str,
    port: int,
    *,
    resolve_dns: bool = False,
    field: str = "host",
    kind: str = "request",
) -> tuple[bool, str]:
    """The same rule for a bare host and port (an SMTP server has no URL)."""
    host = str(host or "").strip().lower().rstrip(".")
    if not host:
        return False, f"{field} must include a hostname"
    if get_allow_private_webhooks():
        return True, ""

    if host in BLOCKED_HOSTNAMES or host.endswith(".localhost"):
        return False, f"Blocked {kind} destination host: {host}"

    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if is_blocked_ip(ip_obj):
            return False, f"Blocked {kind} destination IP: {host}"
        return True, ""

    if resolve_dns:
        try:
            infos = socket.getaddrinfo(host, port)
        except OSError:
            return True, ""
        for info in infos:
            sockaddr = info[4]
            try:
                resolved_ip = ipaddress.ip_address(str(sockaddr[0]))
            except (IndexError, ValueError):
                continue
            if is_blocked_ip(resolved_ip):
                return False, f"{kind.capitalize()} host {host} resolved to blocked address {resolved_ip}"
    return True, ""
