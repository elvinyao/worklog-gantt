from __future__ import annotations

import re
import sqlite3
import threading
from collections.abc import Iterable
from datetime import date, datetime
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from backend.core.config import get_tz, now_iso_in_tz
from backend.core.db import (
    DB_LOCK,
    DEFAULT_BOARD_ID,
    DEFAULT_REMINDER_TEMPLATE,
    fetch_all_tasks,
    fetch_all_users,
    fetch_boards,
    get_connection,
    row_to_notification_channel,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_working_calendar
from backend.domain.scheduler import (
    HolidaySpec,
    WorkingCalendar,
    is_working_day,
    parse_date,
    shift_working_days,
    task_span,
)
from backend.services.notifiers import get_notifier

VALID_REMINDER_EVENTS = ("end_today", "before_end", "overdue", "start_today")
VALID_REMINDER_EVENTS_SET = set(VALID_REMINDER_EVENTS)

EVENT_LABELS: dict[str, str] = {
    "end_today": "終了日当日",
    "before_end": "終了間近",
    "overdue": "期限超過",
    "start_today": "開始日当日",
    "test": "テスト通知",
}

EVENT_SHORT_LABELS: dict[str, str] = {
    "overdue": "超過",
    "end_today": "当日",
    "before_end": "間近",
    "start_today": "開始",
    "test": "テスト",
}

EVENT_ORDER = ("overdue", "end_today", "before_end", "start_today")
_EVENT_RANK: dict[str, int] = {ev: idx for idx, ev in enumerate(EVENT_ORDER)}
FULLWIDTH_DASH = "－"

EVENT_ICONS: dict[str, str] = {
    "overdue": "🚨",
    "end_today": "📌",
    "before_end": "⏳",
    "start_today": "🚀",
    "test": "🧪",
}

DAILY_DIGEST_TASK_ID = "__daily_digest__"
DAILY_DIGEST_EVENT = "daily_digest"
MAX_SCHEDULED_DAILY_RETRIES = 3
SCHEDULED_RETRY_COOLDOWN_SECONDS = 300

STATUS_LABELS: dict[str, str] = {
    "todo": "未着手",
    "in_progress": "進行中",
    "done": "完了",
}

# Message language is a per-channel setting (`config.language`); the server has no "current
# user" when a scheduled digest goes out. Japanese stays the default for existing channels.
REMINDER_LANGUAGES = ("ja", "zh", "en")
DEFAULT_REMINDER_LANGUAGE = "ja"

_REMINDER_TEXT: dict[str, dict[str, str]] = {
    "ja": {
        "event.end_today": "終了日当日",
        "event.before_end": "終了間近",
        "event.overdue": "期限超過",
        "event.start_today": "開始日当日",
        "event.test": "テスト通知",
        "short.overdue": "超過",
        "short.end_today": "当日",
        "short.before_end": "間近",
        "short.start_today": "開始",
        "short.test": "テスト",
        "status.todo": "未着手",
        "status.in_progress": "進行中",
        "status.done": "完了",
        "progress": "進捗 {pct}%",
        "owner": "担当: {name}",
        "memo": "メモ: {text}",
        "links": "リンク: {text}",
        "duration": "{n}日",
        "title": "WBS リマインド",
        "board": "ボード",
        "open": "開く",
        "col_kind": "区分",
        "col_parent": "親タスク",
        "col_task": "タスク",
        "paren": "（{text}）",
        "range_sep": "〜",
    },
    "zh": {
        "event.end_today": "今天到期",
        "event.before_end": "即将到期",
        "event.overdue": "已逾期",
        "event.start_today": "今天开始",
        "event.test": "测试通知",
        "short.overdue": "逾期",
        "short.end_today": "今天",
        "short.before_end": "临近",
        "short.start_today": "开始",
        "short.test": "测试",
        "status.todo": "未开始",
        "status.in_progress": "进行中",
        "status.done": "已完成",
        "progress": "进度 {pct}%",
        "owner": "负责人: {name}",
        "memo": "备注: {text}",
        "links": "链接: {text}",
        "duration": "{n}天",
        "title": "WBS 提醒",
        "board": "看板",
        "open": "打开",
        "col_kind": "类别",
        "col_parent": "父任务",
        "col_task": "任务",
        "paren": "（{text}）",
        "range_sep": "〜",
    },
    "en": {
        "event.end_today": "Due today",
        "event.before_end": "Due soon",
        "event.overdue": "Overdue",
        "event.start_today": "Starts today",
        "event.test": "Test notification",
        "short.overdue": "Overdue",
        "short.end_today": "Today",
        "short.before_end": "Soon",
        "short.start_today": "Start",
        "short.test": "Test",
        "status.todo": "To do",
        "status.in_progress": "In progress",
        "status.done": "Done",
        "progress": "Progress {pct}%",
        "owner": "Owner: {name}",
        "memo": "Note: {text}",
        "links": "Links: {text}",
        "duration": "{n}d",
        "title": "WBS reminders",
        "board": "Board",
        "open": "Open",
        "col_kind": "Type",
        "col_parent": "Parent task",
        "col_task": "Task",
        "paren": " ({text})",
        "range_sep": "–",
    },
}

# Default single-reminder template per language. `DEFAULT_REMINDER_TEMPLATE` (Japanese) is what
# channels store; a channel still on that default renders the default of its own language.
LOCALIZED_DEFAULT_TEMPLATES: dict[str, str] = {
    "ja": DEFAULT_REMINDER_TEMPLATE,
    "zh": (
        "**[{event}] {task_name}**\n"
        "父任务: {parent_info} | 负责人: {owner_mention} | 期间: {start_date} 〜 {end_date}"
        " | 进度: {progress}{reminder_note_line}{links_line}"
    ),
    "en": (
        "**[{event}] {task_name}**\n"
        "Parent: {parent_info} | Owner: {owner_mention} | {start_date} – {end_date} | Progress: {progress}"
        "{reminder_note_line}{links_line}"
    ),
}


def normalize_reminder_language(value: Any) -> str:
    lang = str(value or "").strip().lower()
    return lang if lang in REMINDER_LANGUAGES else DEFAULT_REMINDER_LANGUAGE


def _rt(lang: str, key: str, **fmt: Any) -> str:
    table = _REMINDER_TEXT.get(lang) or _REMINDER_TEXT[DEFAULT_REMINDER_LANGUAGE]
    text = table.get(key)
    if text is None:
        return key.split(".", 1)[-1]
    return text.format(**fmt) if fmt else text


def _is_default_template(template_text: str | None) -> bool:
    raw = (template_text or "").strip()
    return not raw or any(raw == tpl.strip() for tpl in LOCALIZED_DEFAULT_TEMPLATES.values())


_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")
_REMINDER_DISPATCH_LOCK = threading.Lock()


def _escape_md_link_text(text: str) -> str:
    return text.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")


def _escape_md_table_cell(text: str) -> str:
    cleaned = re.sub(r"[\r\n]+", " ", str(text or "")).strip()
    return cleaned.replace("|", "\\|")


def _encode_md_link_url(url: str) -> str:
    """Percent-encode characters that break Markdown `[label](url)` link destinations or tables."""
    return (
        url.strip()
        .replace(" ", "%20")
        .replace("\t", "%09")
        .replace("\r", "")
        .replace("\n", "")
        .replace("(", "%28")
        .replace(")", "%29")
        .replace("<", "%3C")
        .replace(">", "%3E")
        .replace("|", "%7C")
    )


def _seal_daily_digest(
    channel_id: str,
    today_iso: str,
    reason: str,
    sent_keys: set[tuple[str, str, str]],
) -> None:
    """Record a daily digest sentinel so scheduled checks fire at most once per day per channel."""
    digest_key = (channel_id, DAILY_DIGEST_TASK_ID, DAILY_DIGEST_EVENT)
    if digest_key in sent_keys:
        return
    with DB_LOCK, get_connection() as conn:
        try:
            conn.execute(
                """
                INSERT INTO notification_logs (
                    channel_id, task_id, event_type, fire_date, status,
                    message_preview, error_detail, sent_at
                ) VALUES (?, ?, ?, ?, 'sent', ?, '', ?)
                """,
                (
                    channel_id,
                    DAILY_DIGEST_TASK_ID,
                    DAILY_DIGEST_EVENT,
                    today_iso,
                    reason,
                    now_iso_in_tz(),
                ),
            )
            conn.commit()
        except sqlite3.IntegrityError:
            pass
        sent_keys.add(digest_key)


def normalize_channel_board_ids(value: Any) -> list[int]:
    """Boards a channel reports on (`config.board_ids`). An empty list means every active board."""
    if not isinstance(value, list):
        return []
    ids: list[int] = []
    for item in value:
        if isinstance(item, int) and not isinstance(item, bool) and item > 0 and item not in ids:
            ids.append(item)
    return ids


def _build_board_url(board_url: str, board_id: int | None) -> str:
    """The configured board address pointing at one board (the default board needs no parameter)."""
    clean = str(board_url or "").strip()
    if not clean or board_id is None:
        return clean
    parts = urlsplit(clean)
    query_pairs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != "board"]
    if board_id != DEFAULT_BOARD_ID:
        query_pairs.append(("board", str(board_id)))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query_pairs), parts.fragment))


def _build_task_board_url(board_url: str, task_id: str) -> str:
    clean = str(board_url or "").strip()
    if not clean:
        return ""
    parts = urlsplit(clean)
    query_pairs = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != "task"]
    query_pairs.append(("task", str(task_id)))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query_pairs), parts.fragment))


def evaluate_due_reminders(
    tasks: list[dict[str, Any]],
    holidays: HolidaySpec,
    today_iso: str,
    events: Iterable[str],
    days_before_end: int = 1,
) -> list[dict[str, Any]]:
    """Return due reminder dicts `{task, event_type, end_date}` for active reminder-enabled tasks."""
    today = parse_date(today_iso)
    hset: HolidaySpec = holidays if isinstance(holidays, WorkingCalendar) else set(holidays)
    event_set = set(events)

    target_before_end_iso: str | None = None
    if "before_end" in event_set and days_before_end >= 1 and is_working_day(today, hset):
        target_before_end_iso = shift_working_days(today, int(days_before_end), hset).isoformat()

    due: list[dict[str, Any]] = []
    for task in tasks:
        if task.get("archived_at") is not None:
            continue
        if not task.get("reminder_enabled", True):
            continue

        status = task.get("status", "todo")
        _, e_date = task_span(task, hset)
        e_iso = e_date.isoformat()
        s_iso = task["start_date"]

        if "overdue" in event_set and status != "done" and e_iso < today_iso:
            due.append({"task": task, "event_type": "overdue", "end_date": e_iso})
        if "end_today" in event_set and status != "done" and e_iso == today_iso:
            due.append({"task": task, "event_type": "end_today", "end_date": e_iso})
        if (
            "before_end" in event_set
            and status != "done"
            and target_before_end_iso
            and e_iso == target_before_end_iso
        ):
            due.append({"task": task, "event_type": "before_end", "end_date": e_iso})
        if "start_today" in event_set and status == "todo" and s_iso == today_iso:
            due.append({"task": task, "event_type": "start_today", "end_date": e_iso})

    return due


def _format_owner_mention(owner: dict[str, Any] | None) -> str:
    if not owner:
        return ""
    chat_handle = (owner.get("chat_handle") or "").strip().lstrip("@")
    return f"@{chat_handle}" if chat_handle else str(owner.get("display_name") or "")


def _format_task_display_name(task: dict[str, Any]) -> str:
    raw = str(task.get("name") or "")
    return f"🚩 {raw}" if task.get("is_milestone") else raw


def _format_parent_info(
    parent_task: dict[str, Any] | None,
    users_by_id: dict[int, dict[str, Any]] | None,
    holidays: HolidaySpec | None,
    lang: str = DEFAULT_REMINDER_LANGUAGE,
) -> str:
    if not parent_task:
        return "-"
    p_name = str(parent_task.get("name") or "")
    parts: list[str] = []
    if holidays is not None and parent_task.get("start_date"):
        _, p_end = task_span(parent_task, holidays)
        parts.append(f"{parent_task['start_date']}{_rt(lang, 'range_sep')}{p_end.isoformat()}")
    p_prog = int(parent_task.get("progress", 0))
    parts.append(_rt(lang, "progress", pct=p_prog))
    if users_by_id is not None:
        p_owner = users_by_id.get(parent_task.get("owner_id", -1))
        if p_owner:
            parts.append(
                _rt(lang, "owner", name=p_owner.get("display_name") or p_owner.get("username") or "")
            )
    return f"{p_name}{_rt(lang, 'paren', text=' · '.join(parts))}" if parts else p_name


def render_reminder_message(
    template_text: str,
    task: dict[str, Any],
    parent_task: dict[str, Any] | None,
    owner: dict[str, Any] | None,
    event_type: str,
    end_date_val: str | date,
    board_url: str = "",
    *,
    users_by_id: dict[int, dict[str, Any]] | None = None,
    holidays: HolidaySpec | None = None,
    lang: str = DEFAULT_REMINDER_LANGUAGE,
) -> str:
    lang = normalize_reminder_language(lang)
    end_str = end_date_val.isoformat() if isinstance(end_date_val, date) else str(end_date_val)
    owner_name = owner["display_name"] if owner else ""
    owner_mention = _format_owner_mention(owner)
    display_name = _format_task_display_name(task)
    parent_info = _format_parent_info(parent_task, users_by_id, holidays, lang)

    clean_board_url = str(board_url or "").strip()
    raw_task_id = str(task.get("id") or "")
    task_url = (
        _encode_md_link_url(_build_task_board_url(clean_board_url, raw_task_id))
        if clean_board_url and raw_task_id and raw_task_id != "sample_task"
        else ""
    )
    task_link = f"[{_escape_md_link_text(display_name)}]({task_url})" if task_url else f"**{display_name}**"

    reminder_note = (task.get("reminder_note") or "").strip()
    reminder_note_line = f"\n{_rt(lang, 'memo', text=reminder_note)}" if reminder_note else ""

    url_links: list[str] = []
    for cf in task.get("custom_fields") or []:
        if isinstance(cf, dict) and cf.get("type") == "url":
            val = str(cf.get("value") or "").strip()
            if val:
                label = _escape_md_link_text(str(cf.get("label") or "").strip() or val)
                url_links.append(f"[{label}]({_encode_md_link_url(val)})")
    links = ", ".join(url_links)
    links_line = f"\n{_rt(lang, 'links', text=links)}" if links else ""

    status_raw = str(task.get("status") or "todo")
    progress_pct = int(task.get("progress", 0))
    replacements = {
        "event": _rt(lang, f"event.{event_type}"),
        "task_name": display_name,
        "task_link": task_link,
        "task_url": task_url or clean_board_url,
        "parent_name": str(parent_task["name"]) if parent_task else "-",
        "parent_info": parent_info,
        "owner": owner_name,
        "owner_mention": owner_mention,
        "status": _rt(lang, f"status.{status_raw}"),
        "progress": f"{progress_pct}%",
        "start_date": str(task.get("start_date") or ""),
        "end_date": end_str,
        "duration": _rt(lang, "duration", n=task.get("duration_days", 1)),
        "reminder_note": reminder_note,
        "reminder_note_line": reminder_note_line,
        "links": links,
        "links_line": links_line,
        "board_url": clean_board_url,
    }

    template = (
        LOCALIZED_DEFAULT_TEMPLATES[lang] if _is_default_template(template_text) else str(template_text)
    )
    return _PLACEHOLDER_RE.sub(lambda m: replacements.get(m.group(1), m.group(0)), template)


def render_daily_digest(
    due_items: list[dict[str, Any]],
    tasks_by_id: dict[str, dict[str, Any]],
    users_by_id: dict[int, dict[str, Any]],
    holidays: HolidaySpec,
    today_iso: str,
    *,
    board_url: str = "",
    template_text: str | None = None,
    lang: str = DEFAULT_REMINDER_LANGUAGE,
    board_name: str | None = None,
) -> str:
    """Render all due reminders for the day as a single Mattermost digest post.

    With `board_name` the result is one board's section of a multi-board digest: a board
    heading instead of the dated title (`render_multi_board_digest` adds the title once).

    Default layout (A2): per-owner sections with a compact 3-column Markdown table
    (`区分 | 親タスク | タスク`), grouped first by parent task (`－` when none) and
    then ordered by urgency (`overdue` -> `end_today` -> `before_end` -> `start_today`).
    """
    lang = normalize_reminder_language(lang)
    clean_board_url = str(board_url or "").strip()
    use_custom_template = not _is_default_template(template_text)

    if board_name is not None:
        header = f"#### 📋 {_escape_md_link_text(board_name)}"
    else:
        header = f"### 📅 {_rt(lang, 'title')} ({today_iso})"
    if clean_board_url:
        header += f"  [{_rt(lang, 'board')}]({_encode_md_link_url(clean_board_url)})"

    if use_custom_template:
        grouped: dict[str, list[dict[str, Any]]] = {}
        for item in due_items:
            grouped.setdefault(item["event_type"], []).append(item)

        lines: list[str] = [header]

        ordered_events = [ev for ev in EVENT_ORDER if ev in grouped] + [
            ev for ev in grouped if ev not in EVENT_ORDER
        ]
        for ev in ordered_events:
            ev_items = grouped[ev]
            icon = EVENT_ICONS.get(ev, "•")
            label = _rt(lang, f"event.{ev}")
            lines.append("")
            lines.append(f"#### {icon} {label}")
            for item in ev_items:
                task = item["task"]
                parent_task = tasks_by_id.get(task["parent_id"]) if task.get("parent_id") else None
                owner = users_by_id.get(task["owner_id"])
                task_url = (
                    _encode_md_link_url(_build_task_board_url(clean_board_url, str(task["id"])))
                    if clean_board_url
                    else ""
                )
                rendered_item = render_reminder_message(
                    template_text or DEFAULT_REMINDER_TEMPLATE,
                    task,
                    parent_task,
                    owner,
                    ev,
                    item["end_date"],
                    board_url=clean_board_url,
                    users_by_id=users_by_id,
                    holidays=holidays,
                    lang=lang,
                )
                item_lines = [ln for ln in rendered_item.splitlines() if ln.strip()]
                if item_lines:
                    first_ln = item_lines[0]
                    if task_url and task_url not in rendered_item:
                        first_ln = f"{first_ln}  [{_rt(lang, 'open')}]({task_url})"
                    lines.append(f"- {first_ln}")
                    for extra_ln in item_lines[1:]:
                        lines.append(f"  - {extra_ln}")
        return "\n".join(lines)

    # Default A2 layout: per-owner 3-column Markdown tables grouped by parent task then event urgency
    lines = [header]

    by_owner: dict[Any, list[dict[str, Any]]] = {}
    for item in due_items:
        owner_id = item["task"].get("owner_id")
        by_owner.setdefault(owner_id, []).append(item)

    def _owner_sort_key(oid: Any) -> tuple[int, int, str]:
        owner = users_by_id.get(oid) if isinstance(oid, int) else None
        return (0 if owner is not None else 1, oid if isinstance(oid, int) else 10**9, str(oid or ""))

    def _item_sort_key(item: dict[str, Any]) -> tuple[Any, ...]:
        task = item["task"]
        pid = task.get("parent_id")
        parent_task = tasks_by_id.get(pid) if pid else None
        ev = str(item.get("event_type") or "")
        ev_rank = _EVENT_RANK.get(ev, len(EVENT_ORDER))
        if parent_task is not None:
            parent_group_key: tuple[int, int, str, str] = (
                0,
                int(parent_task.get("row_index", 0)),
                str(parent_task.get("name") or ""),
                str(pid),
            )
        else:
            parent_group_key = (1, 10**9, "", "")
        return (
            parent_group_key,
            ev_rank,
            str(item.get("end_date") or ""),
            int(task.get("lane_index", 0)),
            int(task.get("row_index", 0)),
            str(task.get("name") or ""),
            str(task.get("id") or ""),
        )

    for oid in sorted(by_owner.keys(), key=_owner_sort_key):
        owner = users_by_id.get(oid) if isinstance(oid, int) else None
        owner_heading = _format_owner_mention(owner) or FULLWIDTH_DASH
        owner_items = sorted(by_owner[oid], key=_item_sort_key)

        lines.append("")
        lines.append(owner_heading)
        lines.append("")
        lines.append(f"| {_rt(lang, 'col_kind')} | {_rt(lang, 'col_parent')} | {_rt(lang, 'col_task')} |")
        lines.append("| :--- | :--- | :--- |")

        for item in owner_items:
            task = item["task"]
            ev = str(item.get("event_type") or "")
            icon = EVENT_ICONS.get(ev, "•")
            short_label = _rt(lang, f"short.{ev}")
            ev_cell = f"{icon} {short_label}"

            pid = task.get("parent_id")
            parent_task = tasks_by_id.get(pid) if pid else None
            parent_name = _escape_md_table_cell(str(parent_task.get("name") or "")) if parent_task else ""
            parent_cell = parent_name or FULLWIDTH_DASH

            display_name = _format_task_display_name(task)
            raw_task_id = str(task.get("id") or "")
            task_url = (
                _encode_md_link_url(_build_task_board_url(clean_board_url, raw_task_id))
                if clean_board_url and raw_task_id and raw_task_id != "sample_task"
                else ""
            )
            if task_url:
                safe_label = _escape_md_table_cell(_escape_md_link_text(display_name))
                task_cell = f"[{safe_label}]({task_url})"
            else:
                task_cell = _escape_md_table_cell(display_name)

            rem_note = _escape_md_table_cell(str(task.get("reminder_note") or ""))
            if rem_note:
                task_cell = f"{task_cell}{_rt(lang, 'paren', text=rem_note)}"

            lines.append(f"| {ev_cell} | {parent_cell} | {task_cell} |")

    return "\n".join(lines)


def render_multi_board_digest(
    sections: list[dict[str, Any]],
    users_by_id: dict[int, dict[str, Any]],
    holidays: HolidaySpec,
    today_iso: str,
    *,
    board_url: str = "",
    template_text: str | None = None,
    lang: str = DEFAULT_REMINDER_LANGUAGE,
) -> str:
    """One digest post for several boards.

    `sections` is a list of `{board_id, board_name, items, tasks_by_id}`. A single section renders
    exactly like the one-board digest (links carry the board); several get one dated title and a
    headed part per board.
    """
    lang = normalize_reminder_language(lang)
    if len(sections) == 1:
        only = sections[0]
        return render_daily_digest(
            only["items"],
            only["tasks_by_id"],
            users_by_id,
            holidays,
            today_iso,
            board_url=_build_board_url(board_url, only["board_id"]),
            template_text=template_text,
            lang=lang,
        )
    parts = [f"### 📅 {_rt(lang, 'title')} ({today_iso})"]
    for section in sections:
        parts.append(
            render_daily_digest(
                section["items"],
                section["tasks_by_id"],
                users_by_id,
                holidays,
                today_iso,
                board_url=_build_board_url(board_url, section["board_id"]),
                template_text=template_text,
                lang=lang,
                board_name=str(section["board_name"]),
            )
        )
    return "\n\n".join(parts)


def digest_subject(lang: str, today_iso: str) -> str:
    """Subject line of a digest e-mail."""
    return f"{_rt(normalize_reminder_language(lang), 'title')} ({today_iso})"


def run_reminder_check(*, force: bool = False, today_override: str | None = None) -> dict[str, int]:
    """Evaluate enabled notification channels and dispatch a single daily digest per channel."""
    with _REMINDER_DISPATCH_LOCK:
        return _run_reminder_check_locked(force=force, today_override=today_override)


def _run_reminder_check_locked(*, force: bool = False, today_override: str | None = None) -> dict[str, int]:
    now_dt = datetime.now(get_tz())
    today_iso = today_override or now_dt.date().isoformat()
    now_hhmm = now_dt.strftime("%H:%M")
    holidays = load_working_calendar()

    with get_connection() as conn:
        channel_rows = conn.execute(
            "SELECT * FROM notification_channels WHERE enabled = 1 ORDER BY id ASC"
        ).fetchall()
        if not channel_rows:
            return {"sent": 0, "failed": 0, "skipped": 0}
        channels = [row_to_notification_channel(r) for r in channel_rows]
        # Archived boards send nothing. Each board keeps its own task list: ids of parents are
        # only looked up inside the board the task lives on.
        boards = fetch_boards(conn, include_archived=False)
        tasks_by_board = {b["id"]: fetch_all_tasks(conn, b["id"]) for b in boards}
        users_by_id = {u["id"]: u for u in fetch_all_users(conn)}
        emails_by_user = {
            int(r[0]): str(r[1] or "").strip() for r in conn.execute("SELECT id, email FROM users")
        }
        sent_keys = {
            (r[0], r[1], r[2])
            for r in conn.execute(
                """
                SELECT channel_id, task_id, event_type
                FROM notification_logs
                WHERE fire_date = ? AND status = 'sent' AND event_type != 'test'
                """,
                (today_iso,),
            ).fetchall()
        }
        failed_digest_rows = conn.execute(
            """
            SELECT channel_id, sent_at
            FROM notification_logs
            WHERE fire_date = ? AND task_id = ? AND event_type = ? AND status = 'failed'
            ORDER BY id ASC
            """,
            (today_iso, DAILY_DIGEST_TASK_ID, DAILY_DIGEST_EVENT),
        ).fetchall()
        failed_digests_by_channel: dict[str, list[str]] = {}
        for cid, f_sent_at in failed_digest_rows:
            failed_digests_by_channel.setdefault(str(cid), []).append(str(f_sent_at or ""))

    sent = 0
    failed = 0
    skipped = 0

    for ch in channels:
        if not force and now_hhmm < ch["schedule_time"]:
            continue
        try:
            plugin = get_notifier(ch["plugin_type"])
        except AppError:
            # A channel of a type this release does not know (restored from elsewhere) is left
            # alone; it must not stop the channels after it.
            continue
        wanted_boards = normalize_channel_board_ids((ch["config"] or {}).get("board_ids"))
        ch_boards = [b for b in boards if not wanted_boards or b["id"] in wanted_boards]
        board_of_task: dict[str, int] = {}
        due_items: list[dict[str, Any]] = []
        for board in ch_boards:
            board_due = evaluate_due_reminders(
                tasks_by_board[board["id"]],
                holidays,
                today_iso,
                ch["events"],
                int(ch["days_before_end"]),
            )
            for item in board_due:
                board_of_task[item["task"]["id"]] = board["id"]
            due_items.extend(board_due)
        # Scheduled runs fire at most once per day per channel (prevents fragmented follow-ups)
        digest_key = (ch["id"], DAILY_DIGEST_TASK_ID, DAILY_DIGEST_EVENT)
        if not force and digest_key in sent_keys:
            skipped += len(due_items)
            continue

        if not due_items:
            # Seal the scheduled window even when 0 tasks are due at schedule_time so tasks added
            # later in the day never trigger an unexpected mid-afternoon digest.
            if not force:
                _seal_daily_digest(
                    ch["id"],
                    today_iso,
                    f"Scheduled check sealed — no due tasks ({today_iso})",
                    sent_keys,
                )
            continue

        # Throttle/cap scheduled retries during webhook outages to avoid log spam
        if not force:
            ch_fails = failed_digests_by_channel.get(ch["id"], [])
            if len(ch_fails) >= MAX_SCHEDULED_DAILY_RETRIES:
                skipped += len(due_items)
                continue
            if ch_fails:
                try:
                    last_fail_dt = datetime.fromisoformat(ch_fails[-1])
                    if (now_dt - last_fail_dt).total_seconds() < SCHEDULED_RETRY_COOLDOWN_SECONDS:
                        skipped += len(due_items)
                        continue
                except ValueError:
                    pass

        pending_items: list[dict[str, Any]] = []
        for item in due_items:
            key = (ch["id"], item["task"]["id"], item["event_type"])
            if key in sent_keys:
                skipped += 1
            else:
                pending_items.append(item)

        if not pending_items:
            # Schedule window passed and all due tasks were already sent earlier today -> seal the day
            if not force:
                _seal_daily_digest(
                    ch["id"],
                    today_iso,
                    f"Scheduled check sealed ({today_iso})",
                    sent_keys,
                )
            continue

        board_url = str((ch["config"] or {}).get("board_url") or "")
        sections = [
            {
                "board_id": board["id"],
                "board_name": board["name"],
                "items": [i for i in pending_items if board_of_task[i["task"]["id"]] == board["id"]],
                "tasks_by_id": {t["id"]: t for t in tasks_by_board[board["id"]]},
            }
            for board in ch_boards
        ]
        lang = normalize_reminder_language((ch["config"] or {}).get("language"))

        def _render(
            items: list[dict[str, Any]],
            sections: list[dict[str, Any]] = sections,
            board_url: str = board_url,
            ch: dict[str, Any] = ch,
            lang: str = lang,
        ) -> str:
            wanted = {id(i) for i in items}
            return render_multi_board_digest(
                [
                    {**s, "items": [i for i in s["items"] if id(i) in wanted]}
                    for s in sections
                    if any(id(i) in wanted for i in s["items"])
                ],
                users_by_id,
                holidays,
                today_iso,
                board_url=board_url,
                template_text=ch.get("template_text"),
                lang=lang,
            )

        # One delivery per message that goes out: (its items, ok, error). A chat channel posts
        # one digest; a per-owner channel (e-mail) sends each owner only their own tasks.
        deliveries: list[tuple[list[dict[str, Any]], bool, str]] = []
        if getattr(plugin, "per_owner", False):
            by_owner: dict[Any, list[dict[str, Any]]] = {}
            for item in pending_items:
                by_owner.setdefault(item["task"].get("owner_id"), []).append(item)
            messages: list[dict[str, str]] = []
            message_items: list[list[dict[str, Any]]] = []
            for owner_id, owner_items in by_owner.items():
                address = emails_by_user.get(owner_id, "") if isinstance(owner_id, int) else ""
                if not address:
                    # Nobody to write to: not a failure, and not retried later today.
                    skipped += len(owner_items)
                    continue
                messages.append(
                    {"to": address, "subject": digest_subject(lang, today_iso), "text": _render(owner_items)}
                )
                message_items.append(owner_items)
            digest_text = messages[0]["text"] if messages else ""
            try:
                results = plugin.send_to(messages, ch["config"]) if messages else []
            except Exception as exc:
                results = [(False, str(exc))] * len(messages)
            # A plugin that answers for fewer messages than it was given did not deliver the rest.
            results = list(results) + [(False, "no result")] * (len(messages) - len(results))
            for owner_items, (m_ok, m_err) in zip(message_items, results, strict=False):
                deliveries.append((owner_items, bool(m_ok), str(m_err or "")))
        else:
            digest_text = _render(pending_items)
            try:
                ok, err = plugin.send(digest_text, ch["config"])
            except Exception as exc:
                ok, err = False, str(exc)
            deliveries.append((pending_items, bool(ok), str(err or "")))

        ok = all(d_ok for _items, d_ok, _err in deliveries)
        err = next((d_err for _items, d_ok, d_err in deliveries if not d_ok), "")
        log_status = "sent" if ok else "failed"
        digest_preview = digest_text[:500] or f"Scheduled check sealed — no recipients ({today_iso})"
        sent_at = now_iso_in_tz()

        with DB_LOCK, get_connection() as conn:
            # Record scheduled daily_digest sentinel ONLY on scheduled runs (not manual force=True),
            # so a manual check earlier in the day never suppresses the scheduled digest for new tasks,
            # while failed scheduled runs are tracked for retry capping/cooldown.
            if not force:
                try:
                    conn.execute(
                        """
                        INSERT INTO notification_logs (
                            channel_id, task_id, event_type, fire_date, status,
                            message_preview, error_detail, sent_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            ch["id"],
                            DAILY_DIGEST_TASK_ID,
                            DAILY_DIGEST_EVENT,
                            today_iso,
                            log_status,
                            digest_preview,
                            err[:500] if err else "",
                            sent_at,
                        ),
                    )
                    if ok:
                        sent_keys.add(digest_key)
                    else:
                        failed_digests_by_channel.setdefault(ch["id"], []).append(sent_at)
                except sqlite3.IntegrityError:
                    if ok:
                        sent_keys.add(digest_key)

            delivered = [
                (item, "sent" if d_ok else "failed", d_ok, d_err)
                for d_items, d_ok, d_err in deliveries
                for item in d_items
            ]
            for item, log_status, ok, err in delivered:
                task = item["task"]
                ev = item["event_type"]
                key = (ch["id"], task["id"], ev)
                s_str = str(task.get("start_date") or "")
                e_str = str(item["end_date"])
                span = s_str if s_str == e_str else f"{s_str} 〜 {e_str}"
                item_preview = f"[{EVENT_LABELS.get(ev, ev)}] {_format_task_display_name(task)} ({span})"
                try:
                    conn.execute(
                        """
                        INSERT INTO notification_logs (
                            channel_id, task_id, event_type, fire_date, status,
                            message_preview, error_detail, sent_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            ch["id"],
                            task["id"],
                            ev,
                            today_iso,
                            log_status,
                            item_preview[:500],
                            err[:500] if err else "",
                            sent_at,
                        ),
                    )
                except sqlite3.IntegrityError:
                    skipped += 1
                    sent_keys.add(key)
                    continue

                if ok:
                    sent += 1
                    sent_keys.add(key)
                else:
                    failed += 1
            conn.commit()

    return {"sent": sent, "failed": failed, "skipped": skipped}
