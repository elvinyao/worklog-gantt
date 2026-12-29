"""Custom fields shared by one board.

A board owns the definitions (`board_fields`: label, type, select options). A task stores only
`[{"field_id": ..., "value": ...}]`; for a select field the value is the option id, so renaming
an option renames it on every task. Everything outside this module keeps seeing the self-contained
shape `{id, label, type, value, options?}`: `hydrate()` builds it on read and `store()` takes it
on write. Snapshots, undo states, templates and JSON backups therefore stay readable on their own.
"""

from __future__ import annotations

import json
import re
import sqlite3
import uuid
from typing import Any

from backend.core.errors import AppError

MAX_BOARD_FIELDS = 100
MAX_SELECT_OPTIONS = 50
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
FIELD_TYPES = ("text", "url", "date", "datetime", "select")
_DEFAULT_OPTION_COLOR = "#dbeafe"


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def _parse_list(raw: Any) -> list[Any]:
    if isinstance(raw, list):
        return raw
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return []
    return parsed if isinstance(parsed, list) else []


def _public(field: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"id": field["id"], "label": field["label"], "type": field["type"]}
    if field["type"] == "select":
        out["options"] = [dict(o) for o in field["options"]]
    return out


def is_stored_entry(entry: Any) -> bool:
    return isinstance(entry, dict) and "field_id" in entry


class BoardFields:
    """The field definitions of one board, loaded once and kept in step with what it writes."""

    def __init__(self, conn: sqlite3.Connection, board_id: int) -> None:
        self.conn = conn
        self.board_id = board_id
        self.fields: dict[str, dict[str, Any]] = {}
        rows = conn.execute(
            """
            SELECT id, label, type, options_json, position FROM board_fields
            WHERE board_id = ? ORDER BY position ASC, id ASC
            """,
            (board_id,),
        ).fetchall()
        self._next_position = 0
        # By position, not by name: a restored database file is migrated on a plain connection.
        for field_id, label, ftype, options_json, position in rows:
            self.fields[str(field_id)] = {
                "id": str(field_id),
                "label": label,
                "type": ftype,
                "options": [o for o in _parse_list(options_json) if isinstance(o, dict)],
            }
            self._next_position = max(self._next_position, int(position) + 1)

    # -- read ---------------------------------------------------------------------------------

    def public(self) -> list[dict[str, Any]]:
        return [_public(f) for f in self.fields.values()]

    def hydrate(self, stored: list[Any]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for entry in stored:
            if not isinstance(entry, dict):
                continue
            if not is_stored_entry(entry):
                out.append(entry)  # written before fields were shared and not converted yet
                continue
            field = self.fields.get(str(entry["field_id"]))
            if field is None:
                continue  # the field was deleted from the board
            item = _public(field)
            value = entry.get("value") or ""
            if field["type"] == "select":
                option = next((o for o in field["options"] if o.get("id") == value), None)
                value = option["label"] if option else ""
            item["value"] = value
            out.append(item)
        return out

    # -- write --------------------------------------------------------------------------------

    def _by_label(self, label: str) -> dict[str, Any] | None:
        return next((f for f in self.fields.values() if f["label"] == label), None)

    def _save(self, field: dict[str, Any]) -> None:
        self.conn.execute(
            "UPDATE board_fields SET label = ?, options_json = ? WHERE id = ? AND board_id = ?",
            (field["label"], json.dumps(field["options"], ensure_ascii=False), field["id"], self.board_id),
        )

    def _create(
        self, label: str, ftype: str, options: list[dict[str, Any]] | None, *, limited: bool = False
    ) -> dict[str, Any]:
        if limited and len(self.fields) >= MAX_BOARD_FIELDS:
            raise AppError(
                400, "INVALID_CUSTOM_FIELD", f"A board can have at most {MAX_BOARD_FIELDS} custom fields"
            )
        field = {
            "id": _new_id("fld"),
            "label": label,
            "type": ftype,
            "options": _unique_option_ids(options or [])[:MAX_SELECT_OPTIONS] if ftype == "select" else [],
        }
        self.conn.execute(
            """
            INSERT INTO board_fields (id, board_id, label, type, options_json, position)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                field["id"],
                self.board_id,
                label,
                ftype,
                json.dumps(field["options"], ensure_ascii=False),
                self._next_position,
            ),
        )
        self._next_position += 1
        self.fields[field["id"]] = field
        return field

    def _add_options(self, field: dict[str, Any], options: list[dict[str, Any]] | None) -> None:
        """Add the options the field does not have yet (told apart by label), up to the limit."""
        changed = False
        for opt in options or []:
            if len(field["options"]) >= MAX_SELECT_OPTIONS:
                break
            if any(o.get("label") == opt.get("label") for o in field["options"]):
                continue
            item = dict(opt)
            if not item.get("id") or any(o.get("id") == item["id"] for o in field["options"]):
                item["id"] = _new_id("opt")
            field["options"].append(item)
            changed = True
        if changed:
            self._save(field)

    def _find_option(
        self, field: dict[str, Any], entry: dict[str, Any], adopt: bool
    ) -> dict[str, Any] | None:
        """The field's option an entry's value means. An entry that comes back from this board
        (restore, undo) follows its option's id through a rename; one that never was on the
        board (`adopt`) has only the label to go by."""
        value = entry.get("value") or ""
        by_label = next((o for o in field["options"] if o.get("label") == value), None)
        if adopt:
            return by_label
        incoming = next((o for o in (entry.get("options") or []) if o.get("label") == value), None)
        if incoming is not None:
            by_id = next((o for o in field["options"] if o.get("id") == incoming.get("id")), None)
            if by_id is not None:
                return by_id
        return by_label

    def _fits(self, field: dict[str, Any], entry: dict[str, Any], adopt: bool) -> bool:
        """False only when the entry's value would need one option more than a field may have."""
        if field["type"] != "select" or not entry.get("value"):
            return True
        if self._find_option(field, entry, adopt) is not None:
            return True
        return len(field["options"]) < MAX_SELECT_OPTIONS

    def _resolve_edit(self, entry: dict[str, Any], label: str) -> dict[str, Any]:
        """An administrator's edit: what the entry says about a field it names becomes the field."""
        ftype = entry["type"]
        options = entry.get("options") or []
        field = self.fields.get(str(entry.get("id") or ""))
        if field is not None:
            if field["type"] != ftype:
                raise AppError(
                    400, "INVALID_CUSTOM_FIELD", "The type of an existing custom field cannot change"
                )
            other = self._by_label(label)
            if other is not None and other is not field:
                raise AppError(409, "CUSTOM_FIELD_NAME_TAKEN", f"Custom field name already in use: {label!r}")
            wanted = _unique_option_ids(options) if ftype == "select" else []
            if field["label"] != label or field["options"] != wanted:
                field["label"] = label
                field["options"] = wanted
                self._save(field)
            return field
        field = self._by_label(label)
        if field is None:
            return self._create(label, ftype, options, limited=True)
        if field["type"] != ftype:
            raise AppError(409, "CUSTOM_FIELD_NAME_TAKEN", f"Custom field name already in use: {label!r}")
        # Typed again by name instead of picked: the same field, plus any option it lacks.
        self._add_options(field, options)
        return field

    def _resolve_merge(
        self, entry: dict[str, Any], label: str, used: set[str], adopt: bool
    ) -> dict[str, Any] | None:
        """Data coming back (restore, undo, template, upgrade): fit it to the board as it is now."""
        ftype = entry["type"]

        def usable(field: dict[str, Any]) -> bool:
            return field["type"] == ftype and field["id"] not in used and self._fits(field, entry, adopt)

        field = self.fields.get(str(entry.get("id") or ""))
        if field is None or not usable(field):
            n = 1
            while True:
                candidate = label if n == 1 else f"{label} ({n})"
                field = self._by_label(candidate)
                if field is None:
                    if not adopt and not entry.get("value"):
                        return None
                    return self._create(candidate, ftype, entry.get("options"))
                if usable(field):
                    break
                n += 1
        if adopt and ftype == "select":
            self._add_options(field, entry.get("options"))
        return field

    def _stored_value(self, field: dict[str, Any], entry: dict[str, Any], adopt: bool) -> str:
        value = entry.get("value") or ""
        if field["type"] != "select" or not value:
            return value
        option = self._find_option(field, entry, adopt)
        if option is None:
            if len(field["options"]) >= MAX_SELECT_OPTIONS:
                return ""
            incoming = next((o for o in (entry.get("options") or []) if o.get("label") == value), None)
            self._add_options(field, [incoming or {"label": value, "color": _DEFAULT_OPTION_COLOR}])
            option = next(o for o in field["options"] if o.get("label") == value)
        return str(option["id"])

    def store(
        self,
        entries: list[dict[str, Any]],
        *,
        edit: bool = False,
        adopt: bool = False,
        used: set[str] | None = None,
    ) -> list[dict[str, str]]:
        """Turn validated self-contained entries into what a task row stores.

        `edit=True` is an administrator editing a task: label and options of a named field are
        taken over, a new name creates a field. Otherwise the entries are fitted to the board,
        never renaming a field or removing an option. By default they are this board's own
        entries coming back (restore, undo): matched by id, then by label and type, and a field
        that is gone is created again only for an entry with a value. With `adopt` they come from
        elsewhere (a template, fields from before they were shared): the field is created even
        when empty, and all their options are added to it.
        """
        used = set() if used is None else used
        out: list[dict[str, str]] = []
        for entry in entries:
            label = (entry.get("label") or "").strip() or entry["type"]
            # An edit has just set the field's options, so the value's label names one exactly.
            by_label = adopt or edit
            if edit:
                field = self._resolve_edit(entry, label)
                if field["id"] in used:
                    raise AppError(400, "INVALID_CUSTOM_FIELD", f"Custom field used twice: {label!r}")
            else:
                field = self._resolve_merge(entry, label, used, adopt)
                if field is None:
                    continue
            used.add(field["id"])
            out.append({"field_id": field["id"], "value": self._stored_value(field, entry, by_label)})
        return out

    def store_loose(self, raw: Any, *, adopt: bool = False) -> list[dict[str, str]]:
        """`store()` for entries nobody validated (a snapshot, an older backup): what cannot be
        read as a field is skipped instead of failing the whole restore."""
        entries = [e for e in (_legacy_entry(item) for item in _parse_list(raw)) if e is not None]
        return self.store(entries, adopt=adopt)

    def delete(self, field_id: str) -> bool:
        if self.fields.pop(field_id, None) is None:
            return False
        self.conn.execute("DELETE FROM board_fields WHERE id = ? AND board_id = ?", (field_id, self.board_id))
        rows = self.conn.execute(
            "SELECT id, custom_fields_json FROM tasks WHERE board_id = ? AND custom_fields_json LIKE ?",
            (self.board_id, f"%{field_id}%"),
        ).fetchall()
        for task_id, stored in rows:
            kept = [e for e in _parse_list(stored) if not (is_stored_entry(e) and e["field_id"] == field_id)]
            self.conn.execute(
                "UPDATE tasks SET custom_fields_json = ? WHERE id = ? AND board_id = ?",
                (json.dumps(kept, ensure_ascii=False), task_id, self.board_id),
            )
        return True

    def usage(self, field_id: str) -> int:
        """How many tasks of the board (archived ones too) hold this field."""
        rows = self.conn.execute(
            "SELECT custom_fields_json FROM tasks WHERE board_id = ? AND custom_fields_json LIKE ?",
            (self.board_id, f"%{field_id}%"),
        ).fetchall()
        return sum(
            1
            for row in rows
            if any(is_stored_entry(e) and e["field_id"] == field_id for e in _parse_list(row[0]))
        )


def fetch_board_fields(conn: sqlite3.Connection, board_id: int) -> list[dict[str, Any]]:
    return BoardFields(conn, board_id).public()


def hydrate_tasks(conn: sqlite3.Connection, board_id: int, tasks: list[dict[str, Any]]) -> None:
    """Replace each task's stored field values with the self-contained entries, in place."""
    if not any(t.get("custom_fields") for t in tasks):
        return
    fields = BoardFields(conn, board_id)
    for task in tasks:
        task["custom_fields"] = fields.hydrate(task.get("custom_fields") or [])


def _legacy_entry(raw: Any) -> dict[str, Any] | None:
    """A per-task field as stored before fields were shared, tolerating what old data may hold."""
    if not isinstance(raw, dict) or raw.get("type") not in FIELD_TYPES:
        return None
    entry: dict[str, Any] = {
        "id": raw.get("id") if isinstance(raw.get("id"), str) else "",
        "label": raw.get("label") if isinstance(raw.get("label"), str) else "",
        "type": raw["type"],
        "value": raw.get("value").strip() if isinstance(raw.get("value"), str) else "",
    }
    if raw["type"] == "select":
        entry["options"] = clean_options(raw.get("options"))
    return entry


def _unique_option_ids(options: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Copies of the options, each with an id of its own: a task stores the id as its value."""
    seen: set[Any] = set()
    out: list[dict[str, Any]] = []
    for opt in options:
        item = dict(opt)
        if not item.get("id") or item["id"] in seen:
            item["id"] = _new_id("opt")
        seen.add(item["id"])
        out.append(item)
    return out


def clean_options(raw: Any) -> list[dict[str, str]]:
    """Select options as far as they can be read: a label each, no label or id twice."""
    options: list[dict[str, str]] = []
    for opt in raw if isinstance(raw, list) else []:
        if not isinstance(opt, dict) or not isinstance(opt.get("label"), str) or not opt["label"].strip():
            continue
        label = opt["label"].strip()
        if any(o["label"] == label for o in options):
            continue
        opt_id = opt.get("id") if isinstance(opt.get("id"), str) and opt.get("id") else _new_id("opt")
        if any(o["id"] == opt_id for o in options):
            opt_id = _new_id("opt")
        color = opt.get("color")
        color = (
            color.strip().lower() if isinstance(color, str) and _HEX_COLOR_RE.match(color.strip()) else None
        )
        options.append({"id": opt_id, "label": label, "color": color or _DEFAULT_OPTION_COLOR})
    return options


def share_task_fields(conn: sqlite3.Connection) -> int:
    """Move per-task field definitions into their board. Safe to run again: a task whose fields
    are already shared is left alone. Returns how many task rows were rewritten."""
    changed = 0
    boards: dict[int, BoardFields] = {}
    rows = conn.execute(
        """
        SELECT rowid, id, board_id, custom_fields_json FROM tasks
        WHERE custom_fields_json IS NOT NULL AND custom_fields_json NOT IN ('', '[]')
        ORDER BY board_id ASC, rowid ASC
        """
    ).fetchall()
    for _rowid, task_id, raw_board_id, stored in rows:
        entries = _parse_list(stored)
        if all(is_stored_entry(e) for e in entries):
            continue
        board_id = int(raw_board_id)
        fields = boards.get(board_id)
        if fields is None:
            fields = boards[board_id] = BoardFields(conn, board_id)
        used = {str(e["field_id"]) for e in entries if is_stored_entry(e)}
        out: list[dict[str, str]] = []
        for raw in entries:
            if is_stored_entry(raw):
                out.append({"field_id": str(raw["field_id"]), "value": str(raw.get("value") or "")})
                continue
            entry = _legacy_entry(raw)
            if entry is not None:
                out.extend(fields.store([entry], adopt=True, used=used))
        conn.execute(
            "UPDATE tasks SET custom_fields_json = ? WHERE id = ?",
            (json.dumps(out, ensure_ascii=False), task_id),
        )
        changed += 1
    return changed
