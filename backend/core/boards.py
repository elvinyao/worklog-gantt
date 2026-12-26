"""Which board a request is about.

Board-scoped endpoints take an optional `?board=<id>` query parameter. Requests without it (old
links, old clients, scripts written before multiple boards existed) address the default board.
Whether the board exists, and whether it may be written to, is checked inside the request's own
transaction (`require_board` / `check_expected_rev` in `backend.core.db`).
"""

from __future__ import annotations

from fastapi import Query

from backend.core.db import DEFAULT_BOARD_ID


def resolve_board_id(board: int | None = Query(default=None, ge=1, le=2**31 - 1)) -> int:
    return int(board) if board is not None else DEFAULT_BOARD_ID
