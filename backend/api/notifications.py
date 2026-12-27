from __future__ import annotations

import json
import re
import uuid
from typing import Any

from fastapi import APIRouter, Body, Depends, Request

from backend.core.auth import require_admin
from backend.core.config import now_iso_in_tz, today_in_tz
from backend.core.db import (
    DB_LOCK,
    fetch_active_board_ids,
    fetch_all_tasks,
    fetch_all_users,
    get_connection,
    record_audit_log,
    redact_channel_secrets,
    row_to_notification_channel,
    row_to_notification_log,
)
from backend.core.errors import AppError
from backend.domain.holidays import load_working_calendar
from backend.domain.reminders import (
    DEFAULT_REMINDER_TEMPLATE,
    VALID_REMINDER_EVENTS_SET,
    digest_subject,
    normalize_channel_board_ids,
    normalize_reminder_language,
    render_daily_digest,
    render_reminder_message,
    run_reminder_check,
)
from backend.domain.scheduler import HolidaySpec, end_date, next_working_day, parse_date
from backend.domain.schemas import (
    NotificationChannelCreateRequest,
    NotificationChannelUpdateRequest,
    NotificationPreviewRequest,
    NotificationTestRequest,
)
from backend.services.notifiers import NOTIFIER_REGISTRY, get_notifier, list_plugins


def _channel_tasks(conn: Any, channel: dict[str, Any]) -> list[dict[str, Any]]:
    """Active tasks of the boards a channel reports on (sample data for preview and test)."""
    wanted = normalize_channel_board_ids((channel["config"] or {}).get("board_ids"))
    tasks: list[dict[str, Any]] = []
    for board_id in fetch_active_board_ids(conn):
        if not wanted or board_id in wanted:
            tasks.extend(fetch_all_tasks(conn, board_id))
    return tasks


router = APIRouter(prefix="/api/notifications", tags=["notifications"])

MAX_NOTIFICATION_CHANNELS = 10
MAX_CHANNEL_NAME_LEN = 60


def _public_channel(row: Any) -> dict[str, Any]:
    """A channel as the browser gets it: stored secrets (the SMTP password) are never sent back."""
    channel = row_to_notification_channel(row)
    # A restored backup may hold a channel of a plugin this release does not have: list it anyway.
    plugin = NOTIFIER_REGISTRY.get(channel["plugin_type"])
    return redact_channel_secrets(channel, plugin.secret_fields if plugin else ())


_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def _select_sample_task(
    tasks: list[dict[str, Any]],
    users_by_id: dict[int, dict[str, Any]],
    holidays: HolidaySpec,
    task_id: str | None,
    admin: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any] | None, dict[str, Any] | None, str]:
    tasks_by_id = {t["id"]: t for t in tasks}
    if task_id is not None:
        task = tasks_by_id.get(task_id)
        if task is None:
            raise AppError(404, "NOT_FOUND", f"Task {task_id} not found")
        parent = tasks_by_id.get(task["parent_id"]) if task.get("parent_id") else None
        owner = users_by_id.get(task["owner_id"])
        e_iso = end_date(parse_date(task["start_date"]), int(task["duration_days"]), holidays).isoformat()
        return task, parent, owner, e_iso

    # Prefer a child task so {parent_name} shows a real parent name in preview
    sample = next((t for t in tasks if t.get("parent_id") is not None), None) or (tasks[0] if tasks else None)
    if sample is not None:
        parent = tasks_by_id.get(sample["parent_id"]) if sample.get("parent_id") else None
        owner = users_by_id.get(sample["owner_id"])
        e_iso = end_date(parse_date(sample["start_date"]), int(sample["duration_days"]), holidays).isoformat()
        return sample, parent, owner, e_iso

    today_w = next_working_day(today_in_tz(), holidays)
    e_iso = end_date(today_w, 3, holidays).isoformat()
    synthetic = {
        "id": "sample_task",
        "kind": "task",
        "parent_id": None,
        "name": "サンプルタスク",
        "owner_id": admin["id"],
        "status": "in_progress",
        "start_date": today_w.isoformat(),
        "duration_days": 3,
        "reminder_enabled": True,
        "reminder_note": "確認をお願いします",
        "custom_fields": [
            {"id": "cf_1", "label": "Jira", "type": "url", "value": "https://example.com/issue/1"}
        ],
    }
    return synthetic, None, users_by_id.get(admin["id"], admin), e_iso


@router.get("/plugins")
def get_plugins(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    return {"plugins": list_plugins()}


@router.get("/channels")
def list_channels(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM notification_channels ORDER BY id ASC").fetchall()
        return {"channels": [_public_channel(r) for r in rows]}


@router.post("/channels", status_code=201)
def create_channel(
    request: Request,
    body: NotificationChannelCreateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    plugin = get_notifier(str(body.plugin_type or "").strip())
    name = (body.name or "").strip() or plugin.display_name
    if len(name) > MAX_CHANNEL_NAME_LEN:
        raise AppError(
            400,
            "INVALID_NOTIFICATION_CONFIG",
            f"Channel name is limited to {MAX_CHANNEL_NAME_LEN} characters",
        )
    channel_id = f"ch_{uuid.uuid4().hex[:12]}"
    config = plugin.validate_config({"language": normalize_reminder_language(body.language)})
    config["board_ids"] = []
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        count = conn.execute("SELECT COUNT(*) FROM notification_channels").fetchone()[0]
        if count >= MAX_NOTIFICATION_CHANNELS:
            raise AppError(
                400,
                "CHANNEL_LIMIT",
                f"At most {MAX_NOTIFICATION_CHANNELS} notification channels can be configured",
            )
        conn.execute(
            """
            INSERT INTO notification_channels (
                id, plugin_type, name, enabled, config_json, schedule_time,
                days_before_end, events_json, template_text, updated_at
            ) VALUES (?, ?, ?, 0, ?, ?, 1, ?, ?, ?)
            """,
            (
                channel_id,
                plugin.plugin_type,
                name,
                json.dumps(config, ensure_ascii=False),
                "09:00",
                json.dumps(["end_today", "before_end", "overdue"]),
                DEFAULT_REMINDER_TEMPLATE,
                now_iso_in_tz(),
            ),
        )
        record_audit_log(
            conn,
            admin,
            request,
            "create_notification_channel",
            target_id=channel_id,
            target_name=name,
            detail={"plugin_type": plugin.plugin_type},
        )
        conn.commit()
        row = conn.execute("SELECT * FROM notification_channels WHERE id = ?", (channel_id,)).fetchone()
        return {"channel": _public_channel(row)}


@router.delete("/channels/{channel_id}")
def delete_channel(
    channel_id: str,
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, bool]:
    with DB_LOCK, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM notification_channels WHERE id = ?", (channel_id,)).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Notification channel {channel_id} not found")
        if conn.execute("SELECT COUNT(*) FROM notification_channels").fetchone()[0] <= 1:
            raise AppError(400, "LAST_CHANNEL", "The last notification channel cannot be deleted; disable it")
        conn.execute("DELETE FROM notification_channels WHERE id = ?", (channel_id,))
        # The delivery history of a removed channel goes with it (it is keyed by channel id).
        conn.execute("DELETE FROM notification_logs WHERE channel_id = ?", (channel_id,))
        record_audit_log(
            conn,
            admin,
            request,
            "delete_notification_channel",
            target_id=channel_id,
            target_name=row["name"],
            detail={"plugin_type": row["plugin_type"]},
        )
        conn.commit()
    return {"ok": True}


@router.put("/channels/{channel_id}")
def update_channel(
    channel_id: str,
    request: Request,
    body: NotificationChannelUpdateRequest,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    fields = body.model_fields_set
    now_iso = now_iso_in_tz()

    with DB_LOCK, get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM notification_channels WHERE id = ?",
            (channel_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Notification channel {channel_id} not found")
        current = row_to_notification_channel(row)
        plugin = get_notifier(current["plugin_type"])

        name = current["name"]
        if "name" in fields and body.name is not None:
            name = body.name.strip()
            if not name:
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "Channel name cannot be empty")
            if len(name) > MAX_CHANNEL_NAME_LEN:
                raise AppError(
                    400,
                    "INVALID_NOTIFICATION_CONFIG",
                    f"Channel name is limited to {MAX_CHANNEL_NAME_LEN} characters",
                )

        enabled = current["enabled"]
        if "enabled" in fields and body.enabled is not None:
            enabled = bool(body.enabled)

        schedule_time = current["schedule_time"]
        if "schedule_time" in fields and body.schedule_time is not None:
            st = str(body.schedule_time).strip()
            if not _HHMM_RE.match(st):
                raise AppError(
                    400,
                    "INVALID_NOTIFICATION_CONFIG",
                    f"Invalid schedule_time {st!r}, expected HH:MM (00:00-23:59)",
                )
            schedule_time = st

        days_before_end = current["days_before_end"]
        if "days_before_end" in fields and body.days_before_end is not None:
            dbe = body.days_before_end
            if isinstance(dbe, bool) or not isinstance(dbe, int) or dbe < 1 or dbe > 30:
                raise AppError(
                    400,
                    "INVALID_NOTIFICATION_CONFIG",
                    "days_before_end must be an integer between 1 and 30",
                )
            days_before_end = dbe

        events = current["events"]
        if "events" in fields and body.events is not None:
            if not isinstance(body.events, list):
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "events must be a list")
            cleaned_events: list[str] = []
            for ev in body.events:
                if not isinstance(ev, str) or ev not in VALID_REMINDER_EVENTS_SET:
                    raise AppError(400, "INVALID_NOTIFICATION_CONFIG", f"Unknown reminder event: {ev!r}")
                if ev not in cleaned_events:
                    cleaned_events.append(ev)
            events = cleaned_events

        template_text = current["template_text"]
        if "template_text" in fields and body.template_text is not None:
            if not isinstance(body.template_text, str) or not body.template_text.strip():
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "template_text cannot be empty")
            template_text = body.template_text

        merged_config = dict(current["config"])
        if "config" in fields and body.config is not None:
            if not isinstance(body.config, dict):
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "config must be an object")
            incoming = dict(body.config)
            secret_given = False
            for key in plugin.secret_fields:
                secret_given = secret_given or bool(incoming.get(key)) or incoming.get(f"{key}_clear") is True
                # The browser never holds a stored secret: an empty value means "unchanged".
                # `<key>_clear: true` removes it.
                if incoming.pop(f"{key}_clear", False) is True:
                    incoming[key] = ""
                elif not incoming.get(key):
                    incoming.pop(key, None)
                incoming.pop(f"{key}_set", None)
            merged_config.update(incoming)
        else:
            secret_given = True
        validated_config = plugin.validate_config(merged_config, require_complete=enabled)
        # Compared after validation, so an empty port that falls back to the stored default, or a
        # host typed in another case, does not count as a change.
        has_secret = any(current["config"].get(key) for key in plugin.secret_fields)
        moved = [
            key
            for key in getattr(plugin, "secret_bound_fields", ())
            if str(validated_config.get(key, "")).lower() != str(current["config"].get(key, "")).lower()
        ]
        if has_secret and moved and not secret_given:
            raise AppError(
                400,
                "INVALID_NOTIFICATION_CONFIG",
                "Enter the password again when the server, port or user name changes",
            )
        # Which boards the channel reports on is the same for every plugin, so it is kept here
        # rather than in each plugin's own validation. Empty = every active board.
        known_board_ids = {int(r[0]) for r in conn.execute("SELECT id FROM boards")}
        if "config" in fields and isinstance(body.config, dict) and "board_ids" in body.config:
            raw_board_ids = body.config["board_ids"] or []
            board_ids = normalize_channel_board_ids(raw_board_ids)
            if not isinstance(raw_board_ids, list) or len(board_ids) != len(raw_board_ids):
                raise AppError(400, "INVALID_NOTIFICATION_CONFIG", "board_ids must be a list of board ids")
            if any(bid not in known_board_ids for bid in board_ids):
                raise AppError(
                    400, "INVALID_NOTIFICATION_CONFIG", "board_ids names a board that does not exist"
                )
        else:
            # Not part of this request: keep the stored choice, minus boards that are gone
            # (a restore can remove boards), so an unrelated save is never refused over it.
            stored = normalize_channel_board_ids(current["config"].get("board_ids"))
            board_ids = [bid for bid in stored if bid in known_board_ids]
        validated_config["board_ids"] = board_ids

        conn.execute(
            """
                UPDATE notification_channels
                SET name = ?, enabled = ?, config_json = ?, schedule_time = ?,
                    days_before_end = ?, events_json = ?, template_text = ?, updated_at = ?
                WHERE id = ?
                """,
            (
                name,
                1 if enabled else 0,
                json.dumps(validated_config, ensure_ascii=False),
                schedule_time,
                days_before_end,
                json.dumps(events, ensure_ascii=False),
                template_text,
                now_iso,
                channel_id,
            ),
        )
        record_audit_log(
            conn,
            admin,
            request,
            "update_notification_channel",
            target_id=channel_id,
            target_name=name,
            detail={"enabled": enabled},
        )
        conn.commit()
        updated = conn.execute(
            "SELECT * FROM notification_channels WHERE id = ?",
            (channel_id,),
        ).fetchone()
        return {"channel": _public_channel(updated)}


@router.post("/channels/{channel_id}/preview")
def preview_channel_message(
    channel_id: str,
    body: NotificationPreviewRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, str]:
    holidays = load_working_calendar()
    with get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM notification_channels WHERE id = ?",
            (channel_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Notification channel {channel_id} not found")
        ch = row_to_notification_channel(row)
        tasks = _channel_tasks(conn, ch)
        users_by_id = {u["id"]: u for u in fetch_all_users(conn)}

    task, parent, owner, e_iso = _select_sample_task(
        tasks, users_by_id, holidays, body.task_id if body else None, admin
    )
    task_copy = dict(task)
    if body and body.reminder_note is not None:
        task_copy["reminder_note"] = body.reminder_note

    event_type = (body.event_type if body and body.event_type else None) or "end_today"
    template_text = (body.template_text if body and body.template_text is not None else None) or ch[
        "template_text"
    ]
    board_url = str((ch["config"] or {}).get("board_url") or "")

    rendered = render_reminder_message(
        template_text,
        task_copy,
        parent,
        owner,
        event_type,
        e_iso,
        board_url=board_url,
        users_by_id=users_by_id,
        holidays=holidays,
        lang=normalize_reminder_language(
            (body.language if body and body.language else None) or (ch["config"] or {}).get("language")
        ),
    )
    return {"rendered_text": rendered}


@router.post("/channels/{channel_id}/test")
def test_channel(
    channel_id: str,
    body: NotificationTestRequest | None = Body(default=None),
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    holidays = load_working_calendar()
    with get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM notification_channels WHERE id = ?",
            (channel_id,),
        ).fetchone()
        if row is None:
            raise AppError(404, "NOT_FOUND", f"Notification channel {channel_id} not found")
        ch = row_to_notification_channel(row)
        tasks = _channel_tasks(conn, ch)
        users_by_id = {u["id"]: u for u in fetch_all_users(conn)}

    plugin = get_notifier(ch["plugin_type"])
    validated_config = plugin.validate_config(ch["config"], require_complete=True)

    task, parent, owner, e_iso = _select_sample_task(
        tasks, users_by_id, holidays, body.task_id if body else None, admin
    )
    event_type = (body.event_type if body and body.event_type else None) or "test"
    board_url = str(validated_config.get("board_url") or "")
    tasks_by_id = {t["id"]: t for t in tasks}
    if parent is not None:
        tasks_by_id.setdefault(parent["id"], parent)
    tasks_by_id.setdefault(task["id"], task)
    rendered = render_daily_digest(
        [{"task": task, "event_type": event_type, "end_date": e_iso}],
        tasks_by_id,
        users_by_id,
        holidays,
        today_in_tz().isoformat(),
        board_url=board_url,
        template_text=ch["template_text"],
        lang=normalize_reminder_language(validated_config.get("language")),
    )

    try:
        if plugin.per_owner:
            # A test of a per-owner channel goes to the administrator who pressed the button.
            with get_connection() as conn:
                me = conn.execute("SELECT email FROM users WHERE id = ?", (admin["id"],)).fetchone()
            my_email = (me["email"] if me else "") or ""
            if not my_email:
                raise AppError(
                    400,
                    "EMAIL_REQUIRED",
                    "Set an e-mail address on your own account first: the test message is sent to you",
                )
            lang = normalize_reminder_language(validated_config.get("language"))
            subject = digest_subject(lang, today_in_tz().isoformat())
            ok, err = plugin.send_to(
                [{"to": my_email, "subject": subject, "text": rendered}], validated_config
            )[0]
        else:
            ok, err = plugin.send(rendered, validated_config)
    except AppError:
        raise
    except Exception as exc:
        ok, err = False, str(exc)
    with DB_LOCK, get_connection() as conn:
        conn.execute(
            """
                INSERT INTO notification_logs (
                    channel_id, task_id, event_type, fire_date, status,
                    message_preview, error_detail, sent_at
                ) VALUES (?, ?, 'test', ?, ?, ?, ?, ?)
                """,
            (
                channel_id,
                task["id"],
                today_in_tz().isoformat(),
                "sent" if ok else "failed",
                rendered[:500],
                err[:500] if err else "",
                now_iso_in_tz(),
            ),
        )
        conn.commit()

    if not ok:
        raise AppError(502, "NOTIFICATION_SEND_FAILED", err or "Failed to send test notification")
    return {"ok": True, "rendered_text": rendered}


@router.post("/run")
def run_notifications_now(
    request: Request,
    admin: dict[str, Any] = Depends(require_admin),
) -> dict[str, int]:
    result = run_reminder_check(force=True)
    with DB_LOCK, get_connection() as conn:
        record_audit_log(
            conn,
            admin,
            request,
            "run_notifications",
            detail=result,
        )
        conn.commit()
    return result


@router.get("/logs")
def get_notification_logs(_admin: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    with get_connection() as conn:
        rows = conn.execute("SELECT * FROM notification_logs ORDER BY id DESC LIMIT 50").fetchall()
        return {"logs": [row_to_notification_log(r) for r in rows]}
