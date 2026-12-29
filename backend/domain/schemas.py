from __future__ import annotations

import re
import urllib.parse
import uuid
from datetime import date, datetime
from typing import Any

from pydantic import BaseModel, Field

from backend.core.errors import AppError

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_DATETIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$")
VALID_ROLES = {"admin", "user"}
VALID_STATUSES = {"todo", "in_progress", "done"}
VALID_KINDS = {"group", "task"}
VALID_CUSTOM_FIELD_TYPES = {"text", "date", "datetime", "url", "select"}
MAX_CUSTOM_FIELDS = 50
MAX_SELECT_OPTIONS = 50
MAX_SELECT_LABEL_LEN = 100
DEFAULT_SELECT_OPTION_COLOR = "#dbeafe"


def validate_hex_color(value: str) -> str:
    if not isinstance(value, str) or not _HEX_COLOR_RE.match(value.strip()):
        raise AppError(400, "INVALID_INPUT", f"Invalid hex color: {value!r}")
    return value.strip().lower()


def validate_status(value: str) -> str:
    if value not in VALID_STATUSES:
        raise AppError(400, "INVALID_INPUT", f"Invalid status: {value!r}")
    return value


def validate_progress(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise AppError(400, "INVALID_INPUT", f"Progress must be an integer 0..100: {value!r}")
    if value < 0 or value > 100:
        raise AppError(400, "INVALID_INPUT", f"Progress must be between 0 and 100: {value!r}")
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


MAX_EMAIL_LEN = 254
# Deliberately loose: one @, no spaces, separators or control characters.
_EMAIL_RE = re.compile(r"^[^@\s<>,;:\"\\\x00-\x1f]+@[^@\s<>,;:\"\\\x00-\x1f]+$")


def normalize_email(value: Any, *, field: str = "email") -> str:
    """'' or a syntactically usable address; anything else is `400 INVALID_INPUT`."""
    if value is None:
        return ""
    if not isinstance(value, str):
        raise AppError(400, "INVALID_INPUT", f"{field} must be a string")
    email = value.strip()
    if not email:
        return ""
    # ASCII only: most relays refuse other addresses, and that would fail on every run.
    if len(email) > MAX_EMAIL_LEN or not email.isascii() or not _EMAIL_RE.match(email):
        raise AppError(400, "INVALID_INPUT", f"{field} is not a valid e-mail address")
    return email


def _validate_select_options(raw_options: Any, field_idx: int) -> list[dict[str, str]]:
    if raw_options is None:
        return []
    if not isinstance(raw_options, list):
        raise AppError(400, "INVALID_CUSTOM_FIELD", f"Custom field #{field_idx + 1} options must be a list")
    if len(raw_options) > MAX_SELECT_OPTIONS:
        raise AppError(
            400,
            "INVALID_CUSTOM_FIELD",
            f"Custom field #{field_idx + 1} allows at most {MAX_SELECT_OPTIONS} options",
        )

    cleaned_opts: list[dict[str, str]] = []
    seen_labels: set[str] = set()
    for opt_idx, opt in enumerate(raw_options):
        if not isinstance(opt, dict):
            raise AppError(
                400,
                "INVALID_CUSTOM_FIELD",
                f"Option #{opt_idx + 1} in custom field #{field_idx + 1} must be an object",
            )
        raw_opt_label = opt.get("label")
        if not isinstance(raw_opt_label, str):
            raise AppError(
                400,
                "INVALID_CUSTOM_FIELD",
                f"Option #{opt_idx + 1} in custom field #{field_idx + 1} must have a string label",
            )
        opt_label = raw_opt_label.strip()
        if not opt_label or len(opt_label) > MAX_SELECT_LABEL_LEN:
            raise AppError(
                400,
                "INVALID_CUSTOM_FIELD",
                f"Option label must be 1..{MAX_SELECT_LABEL_LEN} characters",
            )
        if opt_label in seen_labels:
            raise AppError(
                400,
                "INVALID_CUSTOM_FIELD",
                f"Duplicate select option label: {opt_label!r}",
            )
        seen_labels.add(opt_label)

        raw_opt_id = opt.get("id")
        if raw_opt_id is not None and not isinstance(raw_opt_id, str):
            raise AppError(400, "INVALID_CUSTOM_FIELD", f"Option #{opt_idx + 1} id must be a string")
        opt_id = (raw_opt_id or "").strip() or f"opt_{uuid.uuid4().hex[:8]}"

        raw_color = opt.get("color")
        if raw_color is None or (isinstance(raw_color, str) and not raw_color.strip()):
            opt_color = DEFAULT_SELECT_OPTION_COLOR
        elif isinstance(raw_color, str) and _HEX_COLOR_RE.match(raw_color.strip()):
            opt_color = raw_color.strip().lower()
        else:
            raise AppError(
                400,
                "INVALID_CUSTOM_FIELD",
                f"Invalid select option hex color: {raw_color!r}",
            )

        cleaned_opts.append({"id": opt_id, "label": opt_label, "color": opt_color})

    return cleaned_opts


def validate_custom_fields(raw: Any) -> list[dict[str, Any]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise AppError(400, "INVALID_CUSTOM_FIELD", "custom_fields must be a list")
    if len(raw) > MAX_CUSTOM_FIELDS:
        raise AppError(400, "INVALID_CUSTOM_FIELD", f"At most {MAX_CUSTOM_FIELDS} custom fields are allowed")

    cleaned: list[dict[str, Any]] = []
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

        options: list[dict[str, str]] | None = None
        if ftype == "select":
            options = _validate_select_options(item.get("options"), idx)
            if val and (len(val) > MAX_SELECT_LABEL_LEN or val not in {o["label"] for o in options}):
                raise AppError(
                    400,
                    "INVALID_CUSTOM_FIELD",
                    f"Select custom field value {val!r} does not match any option label",
                )
        elif val:
            if ftype == "date":
                if not _DATE_RE.match(val):
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid date custom field value: {val!r}")
                try:
                    date.fromisoformat(val)
                except ValueError as exc:
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Invalid calendar date: {val!r}") from exc
            elif ftype == "datetime":
                if not _DATETIME_RE.match(val):
                    raise AppError(
                        400,
                        "INVALID_CUSTOM_FIELD",
                        f"Invalid datetime custom field value: {val!r}",
                    )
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

        entry: dict[str, Any] = {"id": fid, "label": label, "type": ftype, "value": val}
        if options is not None:
            entry["options"] = options
        cleaned.append(entry)

    return cleaned


# Fields a non-admin member may send to PATCH /api/tasks/{id} for a task they own (decision D-1).
MEMBER_EDITABLE_TASK_FIELDS = frozenset({"status", "progress", "note", "custom_fields", "expected_rev"})


def _field_definition(field: dict[str, Any]) -> tuple[Any, ...]:
    options = tuple((o.get("id"), o.get("label"), o.get("color")) for o in (field.get("options") or []))
    return (field.get("id"), field.get("label"), field.get("type"), options)


def same_custom_field_definitions(before: list[dict[str, Any]], after: list[dict[str, Any]]) -> bool:
    """True when two validated custom-field lists differ only in their values."""
    return [_field_definition(f) for f in before] == [_field_definition(f) for f in after]


def member_custom_fields_allowed(
    before: list[dict[str, Any]], after: list[dict[str, Any]], board_fields: list[dict[str, Any]]
) -> bool:
    """What a member may send as the custom fields of a task they own: the fields the task has,
    unchanged except for their values and in the same order, followed by any fields the board
    already has, exactly as the board defines them. Nothing is removed, renamed or created."""
    if not same_custom_field_definitions(before, after[: len(before)]):
        return False
    offered = {_field_definition(f) for f in board_fields}
    taken = {f.get("id") for f in before}
    for field in after[len(before) :]:
        if field.get("id") in taken or _field_definition(field) not in offered:
            return False
        taken.add(field.get("id"))
    return True


class ExpectedRevRequest(BaseModel):
    expected_rev: int | None = None


class LoginRequest(BaseModel):
    username: str
    password: str


class SetupRequest(BaseModel):
    username: str
    display_name: str = ""
    password: str
    seed_demo: bool = False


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
    progress: Any = 0
    is_milestone: bool = False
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
    progress: Any = None
    is_milestone: bool | None = None
    note: str | None = None
    start_date: str | None = None
    duration_days: Any = None
    shift_children: bool = False
    reminder_enabled: bool | None = None
    reminder_note: str | None = None
    custom_fields: Any = None
    expected_rev: int | None = None


class TaskHierarchyRequest(BaseModel):
    kind: str
    parent_id: str | None = None
    expected_rev: int | None = None


class TaskBulkUpdateRequest(BaseModel):
    task_ids: list[Any] = Field(max_length=5000)
    owner_id: int | None = None
    status: str | None = None
    shift_days: Any = None
    expected_rev: int | None = None


class TaskBulkArchiveRequest(BaseModel):
    task_ids: list[Any] = Field(max_length=5000)
    expected_rev: int | None = None


class DependencyCreateRequest(BaseModel):
    predecessor_id: str
    successor_id: str
    lag_days: Any = 0
    expected_rev: int | None = None


class DependencyPatchRequest(BaseModel):
    lag_days: Any = 0
    expected_rev: int | None = None


class TaskMoveRequest(BaseModel):
    task_id: str
    mode: str
    start_date: str
    duration_days: Any
    row_index: int | None = None
    lane_index: int | None = None
    insert: bool = False
    expected_rev: int | None = None


class TaskReorderRequest(BaseModel):
    task_id: str
    target_index: Any
    expected_rev: int | None = None


class BoardStateRequest(BaseModel):
    """Undo / redo: the active task list to put back (see backend/api/undo.py)."""

    tasks: list[Any]
    expected_rev: int | None = None
    direction: str = "undo"


class SnapshotCreateRequest(BaseModel):
    memo: str = ""


class UserCreateRequest(BaseModel):
    username: str
    display_name: str
    password: str
    role: str = "user"
    color: str = "#0e9bd8"
    chat_handle: str = ""
    email: str = ""


class UserPatchRequest(BaseModel):
    display_name: str | None = None
    role: str | None = None
    color: str | None = None
    password: str | None = None
    chat_handle: str | None = None
    email: str | None = None


class BoardCreateRequest(BaseModel):
    name: str


class BoardPatchRequest(BaseModel):
    name: str


class TaskTypeCreateRequest(BaseModel):
    name: str | None = None
    names: dict[str, Any] | None = None  # optional per-language names: {"ja": ..., "zh": ..., "en": ...}
    # Accepted from clients written for releases before 0.3 (mapped to `name` / `names`).
    name_ja: str | None = None
    name_zh: str | None = None
    color: str
    sort_order: int | None = None


class TaskTypePatchRequest(BaseModel):
    name: str | None = None
    names: dict[str, Any] | None = None
    name_ja: str | None = None
    name_zh: str | None = None
    color: str | None = None
    sort_order: int | None = None


class HolidaysUpdateRequest(BaseModel):
    holidays: Any = None
    statutory: Any = None
    company: Any = None
    sync_config: Any = None
    work_week: Any = None  # worked weekdays, 0 = Monday ... 6 = Sunday


class GoogleHolidaysSyncRequest(BaseModel):
    extra_observances: Any = None
    ical_preset: Any = None
    ical_url: Any = None
    public_categories: Any = None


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


class NotificationChannelCreateRequest(BaseModel):
    plugin_type: str
    name: str = ""
    language: str | None = None


class ShareLinkCreateRequest(BaseModel):
    kind: str
    label: str = ""
    owner_id: Any = None
    expires_in_days: Any = None


class NotificationPreviewRequest(BaseModel):
    task_id: str | None = None
    event_type: str | None = None
    template_text: str | None = None
    reminder_note: str | None = None
    language: str | None = None


class NotificationTestRequest(BaseModel):
    task_id: str | None = None
    event_type: str | None = None
