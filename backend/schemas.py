from __future__ import annotations

import re
import urllib.parse
import uuid
from datetime import date, datetime
from typing import Any

from pydantic import BaseModel

from backend.errors import AppError

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DATETIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$")
VALID_ROLES = {"admin", "user"}
VALID_STATUSES = {"todo", "in_progress", "done"}
VALID_KINDS = {"group", "task"}
VALID_CUSTOM_FIELD_TYPES = {"text", "date", "datetime", "url"}
MAX_CUSTOM_FIELDS = 50


def validate_hex_color(value: str) -> str:
    if not isinstance(value, str) or not _HEX_COLOR_RE.match(value.strip()):
        raise AppError(400, "INVALID_INPUT", f"Invalid hex color: {value!r}")
    return value.strip().lower()


def validate_status(value: str) -> str:
    if value not in VALID_STATUSES:
        raise AppError(400, "INVALID_INPUT", f"Invalid status: {value!r}")
    return value


def validate_role(value: str) -> str:
    if value not in VALID_ROLES:
        raise AppError(400, "INVALID_INPUT", f"Invalid role: {value!r}")
    return value


def normalize_chat_handle(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise AppError(400, "INVALID_INPUT", "chat_handle must be a string")
    return value.strip().lstrip("@").strip()


def validate_custom_fields(raw: Any) -> list[dict[str, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise AppError(400, "INVALID_CUSTOM_FIELD", "custom_fields must be a list")
    if len(raw) > MAX_CUSTOM_FIELDS:
        raise AppError(400, "INVALID_CUSTOM_FIELD", f"At most {MAX_CUSTOM_FIELDS} custom fields are allowed")

    cleaned: list[dict[str, str]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise AppError(400, "INVALID_CUSTOM_FIELD", f"Custom field #{idx + 1} must be an object")

        ftype = item.get("type")
        if not isinstance(ftype, str) or ftype not in VALID_CUSTOM_FIELD_TYPES:
            raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid custom field type: {ftype!r}")

        raw_label = item.get("label", "")
        if raw_label is None:
            raw_label = ""
        if not isinstance(raw_label, str):
            raise AppError(400, "INVALID_CUSTOM_FIELD", f"Custom field #{idx + 1} label must be a string")
        label = raw_label.strip()

        raw_val = item.get("value", "")
        if raw_val is None:
            raw_val = ""
        if not isinstance(raw_val, str):
            raise AppError(400, "INVALID_CUSTOM_FIELD", f"Custom field #{idx + 1} value must be a string")
        val = raw_val.strip()

        if val:
            if ftype == "date":
                if not _DATE_RE.match(val):
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid date custom field value: {val!r}")
                try:
                    date.fromisoformat(val)
                except ValueError as exc:
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid calendar date: {val!r}") from exc
            elif ftype == "datetime":
                if not _DATETIME_RE.match(val):
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid datetime custom field value: {val!r}")
                try:
                    datetime.fromisoformat(val)
                except ValueError as exc:
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid datetime value: {val!r}") from exc
            elif ftype == "url":
                parsed = urllib.parse.urlsplit(val)
                if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
                    raise AppError(
                        400,
                        "INVALID_CUSTOM_FIELD",
                        f"URL custom field must start with http:// or https://: {val!r}",
                    )

        raw_id = item.get("id")
        if raw_id is not None and not isinstance(raw_id, str):
            raise AppError(400, "INVALID_CUSTOM_FIELD", f"Custom field #{idx + 1} id must be a string")
        fid = (raw_id or "").strip() or f"cf_{uuid.uuid4().hex[:8]}"

        cleaned.append({"id": fid, "label": label, "type": ftype, "value": val})

    return cleaned


class ExpectedRevRequest(BaseModel):
    expected_rev: int | None = None


class LoginRequest(BaseModel):
    username: str
    password: str


class UpdateMyColorRequest(BaseModel):
    color: str


class UpdateMyPasswordRequest(BaseModel):
    current_password: str
    new_password: str


class TaskCreateRequest(BaseModel):
    kind: str
    parent_id: str | None = None
    name: str
    type_id: int | None = None
    owner_id: int
    status: str = "todo"
    note: str = ""
    start_date: str | None = None
    duration_days: Any
    row_index: int | None = None
    lane_index: int | None = None
    reminder_enabled: bool = True
    reminder_note: str = ""
    custom_fields: Any = None
    expected_rev: int | None = None


class TaskPatchRequest(BaseModel):
    kind: str | None = None
    parent_id: str | None = None
    name: str | None = None
    type_id: int | None = None
    owner_id: int | None = None
    status: str | None = None
    note: str | None = None
    start_date: str | None = None
    duration_days: Any = None
    shift_children: bool = False
    reminder_enabled: bool | None = None
    reminder_note: str | None = None
    custom_fields: Any = None
    expected_rev: int | None = None


class TaskMoveRequest(BaseModel):
    task_id: str
    mode: str
    start_date: str
    duration_days: Any
    row_index: int | None = None
    lane_index: int | None = None
    expected_rev: int | None = None


class SnapshotCreateRequest(BaseModel):
    memo: str = ""


class UserCreateRequest(BaseModel):
    username: str
    display_name: str
    password: str
    role: str = "user"
    color: str = "#0e9bd8"
    chat_handle: str = ""


class UserPatchRequest(BaseModel):
    display_name: str | None = None
    role: str | None = None
    color: str | None = None
    password: str | None = None
    chat_handle: str | None = None


class TaskTypeCreateRequest(BaseModel):
    name_ja: str
    name_zh: str
    color: str
    sort_order: int | None = None


class TaskTypePatchRequest(BaseModel):
    name_ja: str | None = None
    name_zh: str | None = None
    color: str | None = None
    sort_order: int | None = None


class HolidaysUpdateRequest(BaseModel):
    holidays: Any = None
    statutory: Any = None
    company: Any = None


class RecurringPreviewRequest(BaseModel):
    cron_expr: str
    duration_days: Any = 1
    horizon_days: int = 90


class RecurringCreateRequest(BaseModel):
    name: str
    parent_id: str | None = None
    type_id: int | None = None
    owner_id: int
    duration_days: Any
    note: str = ""
    cron_expr: str
    horizon_days: int = 90
    enabled: bool = True


class RecurringPatchRequest(BaseModel):
    name: str | None = None
    parent_id: str | None = None
    type_id: int | None = None
    owner_id: int | None = None
    duration_days: Any = None
    note: str | None = None
    cron_expr: str | None = None
    horizon_days: int | None = None
    enabled: bool | None = None


class TemplateCreateRequest(BaseModel):
    name: str
    group_name: str
    group_duration_days: Any
    default_owner_id: int | None = None
    note: str = ""
    group_reminder_enabled: bool = True
    group_reminder_note: str = ""
    group_custom_fields: Any = None
    children: list[dict[str, Any]] = []


class TemplatePatchRequest(BaseModel):
    name: str | None = None
    group_name: str | None = None
    group_duration_days: Any = None
    default_owner_id: int | None = None
    note: str | None = None
    group_reminder_enabled: bool | None = None
    group_reminder_note: str | None = None
    group_custom_fields: Any = None
    children: list[dict[str, Any]] | None = None


class TemplateFromGroupRequest(BaseModel):
    name: str | None = None


class TemplateApplyRequest(BaseModel):
    start_date: str | None = None
    group_name: str | None = None
    owner_id: int | None = None
    expected_rev: int | None = None


class NotificationChannelUpdateRequest(BaseModel):
    name: str | None = None
    enabled: bool | None = None
    config: Any = None
    schedule_time: str | None = None
    days_before_end: Any = None
    events: Any = None
    template_text: str | None = None


class NotificationPreviewRequest(BaseModel):
    task_id: str | None = None
    event_type: str | None = None
    template_text: str | None = None
    reminder_note: str | None = None


class NotificationTestRequest(BaseModel):
    task_id: str | None = None
    event_type: str | None = None
