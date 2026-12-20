from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterable
from datetime import date, datetime
from typing import Any

from backend.config import get_tz, now_iso_in_tz
from backend.db import (
    DB_LOCK,
    DEFAULT_REMINDER_TEMPLATE,
    fetch_all_tasks,
    fetch_all_users,
    get_connection,
    row_to_notification_channel,
)
from backend.holidays import load_holidays
from backend.notifiers import get_notifier
from backend.scheduler import is_working_day, parse_date, shift_working_days, task_span

VALID_REMINDER_EVENTS = ("end_today", "before_end", "overdue", "start_today")
VALID_REMINDER_EVENTS_SET = set(VALID_REMINDER_EVENTS)

EVENT_LABELS: dict[str, str] = {
    "end_today": "終了日当日",
    "before_end": "終了間近",
    "overdue": "期限超過",
    "start_today": "開始日当日",
    "test": "テスト通知",
}

STATUS_LABELS: dict[str, str] = {
    "todo": "未着手",
    "in_progress": "進行中",
    "done": "完了",
}

_PLACEHOLDER_RE = re.compile(r"\{([a-z_]+)\}")


def evaluate_due_reminders(
    tasks: list[dict[str, Any]],
    holidays: Iterable[str],
    today_iso: str,
    events: Iterable[str],
    days_before_end: int = 1,
) -> list[dict[str, Any]]:
    """Return due reminder dicts `{task, event_type, end_date}` for active reminder-enabled tasks."""
    today = parse_date(today_iso)
    hset = holidays if isinstance(holidays, set) else set(holidays)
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
        if "before_end" in event_set and status != "done" and target_before_end_iso and e_iso == target_before_end_iso:
            due.append({"task": task, "event_type": "before_end", "end_date": e_iso})
        if "start_today" in event_set and status == "todo" and s_iso == today_iso:
            due.append({"task": task, "event_type": "start_today", "end_date": e_iso})

    return due


def render_reminder_message(
    template_text: str,
    task: dict[str, Any],
    parent_task: dict[str, Any] | None,
    owner: dict[str, Any] | None,
    event_type: str,
    end_date_val: str | date,
    board_url: str = "",
) -> str:
    end_str = end_date_val.isoformat() if isinstance(end_date_val, date) else str(end_date_val)
    owner_name = owner["display_name"] if owner else ""
    chat_handle = (owner.get("chat_handle") or "").strip().lstrip("@") if owner else ""
    owner_mention = f"@{chat_handle}" if chat_handle else owner_name

    reminder_note = (task.get("reminder_note") or "").strip()
    reminder_note_line = f"\nメモ: {reminder_note}" if reminder_note else ""

    url_links: list[str] = []
    for cf in task.get("custom_fields") or []:
        if isinstance(cf, dict) and cf.get("type") == "url":
            val = str(cf.get("value") or "").strip()
            if val:
                label = str(cf.get("label") or "").strip() or val
                url_links.append(f"[{label}]({val})")
    links = ", ".join(url_links)
    links_line = f"\nリンク: {links}" if links else ""

    status_raw = str(task.get("status") or "todo")
    replacements = {
        "event": EVENT_LABELS.get(event_type, event_type),
        "task_name": str(task.get("name") or ""),
        "parent_name": str(parent_task["name"]) if parent_task else "-",
        "owner": owner_name,
        "owner_mention": owner_mention,
        "status": STATUS_LABELS.get(status_raw, status_raw),
        "start_date": str(task.get("start_date") or ""),
        "end_date": end_str,
        "duration": f"{task.get('duration_days', 1)}日",
        "reminder_note": reminder_note,
        "reminder_note_line": reminder_note_line,
        "links": links,
        "links_line": links_line,
        "board_url": str(board_url or "").strip(),
    }

    template = template_text or DEFAULT_REMINDER_TEMPLATE
    return _PLACEHOLDER_RE.sub(lambda m: replacements.get(m.group(1), m.group(0)), template)


def run_reminder_check(*, force: bool = False, today_override: str | None = None) -> dict[str, int]:
    """Evaluate enabled notification channels and dispatch due reminders idempotently."""
    now_dt = datetime.now(get_tz())
    today_iso = today_override or now_dt.date().isoformat()
    now_hhmm = now_dt.strftime("%H:%M")
    holidays = set(load_holidays())

    with get_connection() as conn:
        channel_rows = conn.execute(
            "SELECT * FROM notification_channels WHERE enabled = 1 ORDER BY id ASC"
        ).fetchall()
        if not channel_rows:
            return {"sent": 0, "failed": 0, "skipped": 0}
        channels = [row_to_notification_channel(r) for r in channel_rows]
        tasks = fetch_all_tasks(conn)
        users_by_id = {u["id"]: u for u in fetch_all_users(conn)}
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

    tasks_by_id = {t["id"]: t for t in tasks}
    sent = 0
    failed = 0
    skipped = 0

    for ch in channels:
        if not force and now_hhmm < ch["schedule_time"]:
            continue
        plugin = get_notifier(ch["plugin_type"])
        due_items = evaluate_due_reminders(
            tasks,
            holidays,
            today_iso,
            ch["events"],
            int(ch["days_before_end"]),
        )
        board_url = str((ch["config"] or {}).get("board_url") or "")

        for item in due_items:
            task = item["task"]
            event_type = item["event_type"]
            key = (ch["id"], task["id"], event_type)
            if key in sent_keys:
                skipped += 1
                continue

            parent_task = tasks_by_id.get(task["parent_id"]) if task.get("parent_id") else None
            owner = users_by_id.get(task["owner_id"])
            rendered = render_reminder_message(
                ch["template_text"],
                task,
                parent_task,
                owner,
                event_type,
                item["end_date"],
                board_url=board_url,
            )

            try:
                ok, err = plugin.send(rendered, ch["config"])
            except Exception as exc:
                ok, err = False, str(exc)
            log_status = "sent" if ok else "failed"
            preview = rendered[:500]
            sent_at = now_iso_in_tz()

            with DB_LOCK:
                with get_connection() as conn:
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
                                event_type,
                                today_iso,
                                log_status,
                                preview,
                                err[:500] if err else "",
                                sent_at,
                            ),
                        )
                        conn.commit()
                    except sqlite3.IntegrityError:
                        # Another concurrent run already logged a 'sent' delivery for this key today
                        skipped += 1
                        sent_keys.add(key)
                        continue

            if ok:
                sent += 1
                sent_keys.add(key)
            else:
                failed += 1

    return {"sent": sent, "failed": failed, "skipped": skipped}
