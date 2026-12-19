from __future__ import annotations

import re
from typing import Any

from pydantic import BaseModel

from backend.errors import AppError

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
VALID_ROLES = {"admin", "user"}
VALID_STATUSES = {"todo", "in_progress", "done"}
VALID_KINDS = {"group", "task"}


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


class TaskMoveRequest(BaseModel):
    task_id: str
    mode: str
    start_date: str
    duration_days: Any
    row_index: int | None = None
    lane_index: int | None = None


class SnapshotCreateRequest(BaseModel):
    memo: str = ""


class UserCreateRequest(BaseModel):
    username: str
    display_name: str
    password: str
    role: str = "user"
    color: str = "#0e9bd8"


class UserPatchRequest(BaseModel):
    display_name: str | None = None
    role: str | None = None
    color: str | None = None
    password: str | None = None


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
    holidays: Any
