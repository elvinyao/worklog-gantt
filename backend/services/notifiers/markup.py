"""Turn the reminder digest (a small Markdown subset) into what other services can show.

The digest is written for Mattermost: `###` headings, pipe tables, `- ` lists, `**bold**` and
`[label](url)` links. Slack, Teams cards and e-mail each understand a different subset, so the
text is parsed once into blocks and rendered per target.
"""

from __future__ import annotations

import html
import re
from typing import Any

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
_TABLE_RULE_RE = re.compile(r"^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$")
_LIST_RE = re.compile(r"^(\s*)[-*]\s+(.*)$")
# `[label](url)`: the label may hold escaped brackets, the destination never holds `)`.
_LINK_RE = re.compile(r"\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\)")
_BOLD_RE = re.compile(r"\*\*(.+?)\*\*")
_UNESCAPE_RE = re.compile(r"\\([\\\[\]|])")


def _split_row(line: str) -> list[str]:
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|") and not body.endswith("\\|"):
        body = body[:-1]
    return [c.strip() for c in re.split(r"(?<!\\)\|", body)]


def parse_blocks(text: str) -> list[dict[str, Any]]:
    """Blocks: heading {level,text}, table {header,rows}, list {items:[(depth,text)]}, para {text}."""
    blocks: list[dict[str, Any]] = []
    lines = str(text or "").replace("\r\n", "\n").split("\n")
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
            continue
        heading = _HEADING_RE.match(line)
        if heading:
            blocks.append({"type": "heading", "level": len(heading.group(1)), "text": heading.group(2)})
            i += 1
            continue
        if (
            line.lstrip().startswith("|")
            and i + 1 < len(lines)
            and _TABLE_RULE_RE.match(lines[i + 1].strip())
        ):
            header = _split_row(line)
            rows: list[list[str]] = []
            i += 2
            while i < len(lines) and lines[i].lstrip().startswith("|"):
                rows.append(_split_row(lines[i]))
                i += 1
            blocks.append({"type": "table", "header": header, "rows": rows})
            continue
        if _LIST_RE.match(line):
            items: list[tuple[int, str]] = []
            while i < len(lines) and (m := _LIST_RE.match(lines[i])):
                items.append((1 if len(m.group(1)) >= 2 else 0, m.group(2)))
                i += 1
            blocks.append({"type": "list", "items": items})
            continue
        para = [line]
        i += 1
        while (
            i < len(lines)
            and lines[i].strip()
            and not _HEADING_RE.match(lines[i])
            and not _LIST_RE.match(lines[i])
            and not lines[i].lstrip().startswith("|")
        ):
            para.append(lines[i])
            i += 1
        blocks.append({"type": "para", "text": "\n".join(para)})
    return blocks


def _inline(text: str, *, link: Any, bold: Any, plain: Any) -> str:
    """Render inline Markdown: `plain` escapes literal text, `link` and `bold` wrap their parts."""
    out: list[str] = []
    pos = 0
    for m in _LINK_RE.finditer(text):
        out.append(_inline_bold(text[pos : m.start()], bold=bold, plain=plain))
        out.append(link(_UNESCAPE_RE.sub(r"\1", m.group(1)), m.group(2)))
        pos = m.end()
    out.append(_inline_bold(text[pos:], bold=bold, plain=plain))
    return "".join(out)


def _inline_bold(text: str, *, bold: Any, plain: Any) -> str:
    out: list[str] = []
    pos = 0
    for m in _BOLD_RE.finditer(text):
        out.append(plain(_UNESCAPE_RE.sub(r"\1", text[pos : m.start()])))
        out.append(bold(plain(_UNESCAPE_RE.sub(r"\1", m.group(1)))))
        pos = m.end()
    out.append(plain(_UNESCAPE_RE.sub(r"\1", text[pos:])))
    return "".join(out)


def _row_text(cells: list[str], render: Any) -> str:
    return " · ".join(render(c) for c in cells if c.strip())


# ---------------------------------------------------------------- plain text


def to_plain(text: str) -> str:
    def render(s: str) -> str:
        return _inline(s, link=lambda label, url: f"{label} ({url})", bold=lambda s: s, plain=lambda s: s)

    out: list[str] = []
    for block in parse_blocks(text):
        if block["type"] == "heading":
            out.extend(["", render(block["text"])])
        elif block["type"] == "table":
            out.extend(f"- {_row_text(row, render)}" for row in block["rows"])
        elif block["type"] == "list":
            out.extend(f"{'  ' * depth}- {render(item)}" for depth, item in block["items"])
        else:
            out.extend(["", render(block["text"])])
    return "\n".join(out).strip()


# --------------------------------------------------------------------- Slack


def _slack_escape(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def to_slack_mrkdwn(text: str) -> str:
    """Slack `mrkdwn`: `*bold*`, `<url|label>`, no headings or tables."""

    def render(s: str) -> str:
        return _inline(
            s,
            # `<!channel|x>` or `<@U123|x>` would ping people: only real web links become links.
            link=lambda label, url: (
                f"<{url}|{_slack_escape(label).replace('|', '/')}>"
                if url.lower().startswith(("http://", "https://")) and ">" not in url and "|" not in url
                else _slack_escape(label)
            ),
            bold=lambda s: f"*{s}*",
            plain=_slack_escape,
        )

    out: list[str] = []
    for block in parse_blocks(text):
        if block["type"] == "heading":
            # A link next to a heading stays a link; the rest of the line is bold.
            parts = _LINK_RE.split(block["text"], maxsplit=1)
            title = parts[0].strip()
            rest = render(block["text"][len(parts[0]) :]) if len(parts) > 1 else ""
            out.extend(
                ["", f"*{_slack_escape(_UNESCAPE_RE.sub(r'\1', title))}*" + (f"  {rest}" if rest else "")]
            )
        elif block["type"] == "table":
            out.extend(f"• {_row_text(row, render)}" for row in block["rows"])
        elif block["type"] == "list":
            out.extend(f"{'    ' * depth}• {render(item)}" for depth, item in block["items"])
        else:
            out.extend(["", render(block["text"])])
    return "\n".join(out).strip()


# --------------------------------------------------------------------- Teams


def to_teams_card(text: str) -> dict[str, Any]:
    """An Adaptive Card message for a Teams incoming webhook (Workflows or the older connector).

    Card text blocks understand bold, links and `- ` lists, not headings or tables.
    """
    body: list[dict[str, Any]] = []
    for block in parse_blocks(text):
        if block["type"] == "heading":
            body.append(
                {
                    "type": "TextBlock",
                    "text": block["text"],
                    "weight": "Bolder",
                    "size": "Medium" if block["level"] <= 3 else "Default",
                    "wrap": True,
                    "spacing": "Medium",
                }
            )
        elif block["type"] == "table":
            rows = [" · ".join(c for c in row if c.strip()) for row in block["rows"]]
            body.append({"type": "TextBlock", "text": "\r".join(f"- {r}" for r in rows), "wrap": True})
        elif block["type"] == "list":
            body.append(
                {
                    "type": "TextBlock",
                    "text": "\r".join(f"- {item}" for _depth, item in block["items"]),
                    "wrap": True,
                }
            )
        else:
            body.append({"type": "TextBlock", "text": block["text"], "wrap": True})
    return {
        "type": "message",
        "attachments": [
            {
                "contentType": "application/vnd.microsoft.card.adaptive",
                "contentUrl": None,
                "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "type": "AdaptiveCard",
                    "version": "1.4",
                    "body": body,
                },
            }
        ],
    }


# ---------------------------------------------------------------------- HTML


def _safe_href(url: str) -> str:
    return url if re.match(r"^https?://", url, re.IGNORECASE) else "#"


def to_html(text: str) -> str:
    """A self-contained HTML fragment for e-mail (inline styles only; no scripts, no remote assets)."""

    def render(s: str) -> str:
        return _inline(
            s,
            link=lambda label, url: (
                f'<a href="{html.escape(_safe_href(url), quote=True)}">{html.escape(label)}</a>'
            ),
            bold=lambda s: f"<strong>{s}</strong>",
            plain=html.escape,
        )

    cell = 'style="border:1px solid #d0d5dd;padding:4px 8px;text-align:left;vertical-align:top"'
    out: list[str] = ['<div style="font-family:sans-serif;font-size:14px;line-height:1.5">']
    for block in parse_blocks(text):
        if block["type"] == "heading":
            size = "16px" if block["level"] <= 3 else "14px"
            out.append(
                f'<p style="font-size:{size};font-weight:bold;margin:16px 0 4px">{render(block["text"])}</p>'
            )
        elif block["type"] == "table":
            out.append('<table style="border-collapse:collapse;margin:4px 0 12px">')
            out.append("<tr>" + "".join(f"<th {cell}>{render(c)}</th>" for c in block["header"]) + "</tr>")
            for row in block["rows"]:
                out.append("<tr>" + "".join(f"<td {cell}>{render(c)}</td>" for c in row) + "</tr>")
            out.append("</table>")
        elif block["type"] == "list":
            out.append('<ul style="margin:4px 0 12px;padding-left:20px">')
            out.extend(f"<li>{render(item)}</li>" for _depth, item in block["items"])
            out.append("</ul>")
        else:
            out.append(f'<p style="margin:4px 0">{render(block["text"]).replace(chr(10), "<br>")}</p>')
    out.append("</div>")
    return "\n".join(out)
