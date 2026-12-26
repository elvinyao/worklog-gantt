// UTC day integer math, working-day scheduler matching backend/scheduler.py,
// visible timeline building, graceful column clamping, and drag validation.

export const MS_PER_DAY = 86400000;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseIsoDay(iso) {
  if (typeof iso !== 'string') return null;
  const m = ISO_RE.exec(iso.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return Math.floor(ms / MS_PER_DAY);
}

export function formatIsoDay(dayNum) {
  const dt = new Date(dayNum * MS_PER_DAY);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getDayParts(dayNum) {
  const dt = new Date(dayNum * MS_PER_DAY);
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
    weekday: dt.getUTCDay(), // 0=Sun..6=Sat
  };
}

export function getTodayInTz(tz = 'Asia/Tokyo') {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = fmt.formatToParts(new Date());
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    if (y && m && d) {
      return Math.floor(Date.UTC(y, m - 1, d) / MS_PER_DAY);
    }
  } catch {
    // Fallback to browser local date
  }
  const now = new Date();
  return Math.floor(
    Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / MS_PER_DAY
  );
}

export function addMonthsDay(dayNum, deltaMonths) {
  const { year, month, day } = getDayParts(dayNum);
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const newY = Math.floor(totalMonths / 12);
  const newM = ((totalMonths % 12) + 12) % 12; // 0-based
  const maxDayInMonth = new Date(Date.UTC(newY, newM + 1, 0)).getUTCDate();
  const clampedD = Math.min(day, maxDayInMonth);
  return Math.floor(Date.UTC(newY, newM, clampedD) / MS_PER_DAY);
}

// Worked weekdays use the server's numbering: 0 = Monday ... 6 = Sunday.
export const DEFAULT_WORK_WEEK = [0, 1, 2, 3, 4];

export function normalizeWorkWeek(workWeek) {
  if (!Array.isArray(workWeek)) return [...DEFAULT_WORK_WEEK];
  const days = [...new Set(workWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return days.length ? days : [...DEFAULT_WORK_WEEK];
}

export function makeCalendarSet(holidays = [], specialWorkdays = [], workWeek = null) {
  const s = new Set(holidays || []);
  s.workdays = new Set(specialWorkdays || []);
  s.workWeek = new Set(normalizeWorkWeek(workWeek));
  return s;
}

// True on a weekday that is not part of the working week (Saturday and Sunday by default).
// Mirrors `_is_working()` in backend/domain/scheduler.py.
export function isWeekend(dayNum, holidaySet) {
  const wd = (new Date(dayNum * MS_PER_DAY).getUTCDay() + 6) % 7;
  const week = holidaySet?.workWeek;
  return week ? !week.has(wd) : wd >= 5;
}

export function isSpecialWorkday(dayNum, holidaySet) {
  const w = holidaySet?.workdays;
  if (!w || w.size === 0) return false;
  return w.has(formatIsoDay(dayNum));
}

export function isHoliday(dayNum, holidaySet) {
  if (!holidaySet || holidaySet.size === 0) return false;
  if (isSpecialWorkday(dayNum, holidaySet)) return false;
  return holidaySet.has(formatIsoDay(dayNum));
}

export function isWorkingDay(dayNum, holidaySet) {
  if (isSpecialWorkday(dayNum, holidaySet)) return true;
  return !isWeekend(dayNum, holidaySet) && !isHoliday(dayNum, holidaySet);
}

export function nextWorkingDay(dayNum, holidaySet) {
  let d = dayNum;
  for (let i = 0; i < 3660; i++) {
    if (isWorkingDay(d, holidaySet)) return d;
    d += 1;
  }
  return dayNum;
}

export function prevWorkingDay(dayNum, holidaySet) {
  let d = dayNum;
  for (let i = 0; i < 3660; i++) {
    if (isWorkingDay(d, holidaySet)) return d;
    d -= 1;
  }
  return dayNum;
}

export function shiftWorkingDays(startDay, delta, holidaySet) {
  let cur = isWorkingDay(startDay, holidaySet)
    ? startDay
    : nextWorkingDay(startDay, holidaySet);
  if (delta === 0) {
    return cur;
  }
  const step = delta > 0 ? 1 : -1;
  let remaining = Math.abs(delta);
  let guard = 0;
  while (remaining > 0 && guard < 36600) {
    cur += step;
    guard += 1;
    if (isWorkingDay(cur, holidaySet)) {
      remaining -= 1;
    }
  }
  return cur;
}

export function endDay(startDay, durationDays, holidaySet) {
  const dur = Math.max(1, Math.floor(Number(durationDays) || 1));
  return shiftWorkingDays(startDay, dur - 1, holidaySet);
}

export function endIso(startIso, durationDays, holidaySet) {
  const s = parseIsoDay(startIso);
  if (s === null) return '';
  return formatIsoDay(endDay(s, durationDays, holidaySet));
}

// Signed working-day delta matching backend working_day_diff(start, target)
export function workingDaysDelta(fromDay, toDay, holidaySet) {
  const a = isWorkingDay(fromDay, holidaySet) ? fromDay : nextWorkingDay(fromDay, holidaySet);
  const b = isWorkingDay(toDay, holidaySet) ? toDay : nextWorkingDay(toDay, holidaySet);
  if (a === b) return 0;
  const sign = b > a ? 1 : -1;
  const lo = b > a ? a : b;
  const hi = b > a ? b : a;
  let count = 0;
  for (let d = lo + 1; d <= hi; d++) {
    if (isWorkingDay(d, holidaySet)) count += 1;
  }
  return sign * count;
}

export function workingDaysInclusive(startDay, endDayInclusive, holidaySet) {
  if (endDayInclusive < startDay) return 0;
  let count = 0;
  for (let d = startDay; d <= endDayInclusive; d++) {
    if (isWorkingDay(d, holidaySet)) count += 1;
  }
  return count;
}

export function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart <= bEnd && bStart <= aEnd;
}

export function buildVisibleDays(rangeStart, rangeEnd, { hideWeekends, hideHolidays, holidaySet }) {
  const days = [];
  for (let d = rangeStart; d <= rangeEnd; d++) {
    const wknd = isWeekend(d, holidaySet);
    const specWork = isSpecialWorkday(d, holidaySet);
    const hol = !specWork && isHoliday(d, holidaySet);
    if (!specWork && hideWeekends && wknd) continue;
    if (!specWork && hideHolidays && hol) continue;
    const parts = getDayParts(d);
    days.push({
      dayNum: d,
      iso: formatIsoDay(d),
      year: parts.year,
      month: parts.month,
      day: parts.day,
      weekday: parts.weekday,
      isWeekend: wknd,
      isHoliday: hol,
      isSpecialWorkday: specWork,
      isOff: !specWork && (wknd || hol),
    });
  }
  return days;
}

// Gracefully map [startDay, endDayVal] onto visibleDays indices without ever producing NaN
export function mapSpanToColumns(startDay, endDayVal, visibleDays) {
  if (!visibleDays || visibleDays.length === 0) return null;
  if (!Number.isFinite(startDay) || !Number.isFinite(endDayVal)) return null;

  const firstVis = visibleDays[0].dayNum;
  const lastVis = visibleDays[visibleDays.length - 1].dayNum;

  // Completely outside current visible range
  if (endDayVal < firstVis || startDay > lastVis) {
    return null;
  }

  const clippedLeft = startDay < firstVis;
  const clippedRight = endDayVal > lastVis;

  // Binary search for first visible day >= startDay
  let lo = 0;
  let hi = visibleDays.length - 1;
  let startCol = 0;
  if (!clippedLeft) {
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (visibleDays[mid].dayNum >= startDay) {
        startCol = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
  }

  // Binary search for last visible day <= endDayVal
  lo = 0;
  hi = visibleDays.length - 1;
  let endCol = visibleDays.length - 1;
  if (!clippedRight) {
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (visibleDays[mid].dayNum <= endDayVal) {
        endCol = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  // Graceful clamp when entire task falls on hidden holiday/weekend days inside visible range
  if (startCol > endCol) {
    const clamped = Math.max(0, Math.min(visibleDays.length - 1, endCol >= 0 ? endCol : startCol));
    startCol = clamped;
    endCol = clamped;
  }

  return {
    startCol,
    endCol,
    colSpan: Math.max(1, endCol - startCol + 1),
    clippedLeft,
    clippedRight,
  };
}

export function findDayColumn(dayNum, visibleDays) {
  if (!visibleDays || visibleDays.length === 0) return -1;
  let lo = 0;
  let hi = visibleDays.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = visibleDays[mid].dayNum;
    if (v === dayNum) return mid;
    if (v < dayNum) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

export function findNearestColumnAtOrAfter(dayNum, visibleDays) {
  if (!visibleDays || visibleDays.length === 0) return 0;
  let lo = 0;
  let hi = visibleDays.length - 1;
  let ans = visibleDays.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (visibleDays[mid].dayNum >= dayNum) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

export function cloneTasks(tasks) {
  return tasks.map((t) => ({ ...t }));
}

// Build a non-jumping visual preview task list during `insert: true` vertical drags:
// keeps all row/lane assignments steady at base positions while moving ONLY the dragged
// task (and its children if it is a group) horizontally to the already-validated target dates.
export function buildInsertDragPreviewTasks(
  origTasks,
  holidaySet,
  { taskId, startDay, durationDays }
) {
  const tasks = cloneTasks(origTasks);
  const target = tasks.find((t) => t.id === taskId);
  if (!target || !Number.isFinite(startDay)) return tasks;

  const oldStart = parseIsoDay(target.start_date);
  target.start_date = formatIsoDay(startDay);
  if (Number.isInteger(durationDays) && durationDays >= 1) {
    target.duration_days = durationDays;
  }

  if (target.kind === 'group' && oldStart !== null) {
    const wDelta = workingDaysDelta(oldStart, startDay, holidaySet);
    if (wDelta !== 0) {
      for (const c of tasks) {
        if (c.parent_id !== target.id) continue;
        const cStart = parseIsoDay(c.start_date);
        if (cStart !== null) {
          c.start_date = formatIsoDay(shiftWorkingDays(cStart, wDelta, holidaySet));
        }
      }
    }
  }
  return tasks;
}

// Client-side drag/resize validation & preview matching backend/scheduler.py
// Returns blockingIds on constraint violation for silent amber container flash.
export function applyDragPreview(origTasks, holidaySet, moveSpec) {
  const { taskId, mode, startDay, durationDays, rowIndex, laneIndex, insert = false } = moveSpec;
  const useInsert = Boolean(insert) && mode === 'move';
  if (!Number.isInteger(durationDays) || durationDays < 1) {
    return { ok: false, error_code: 'INVALID_DURATION', blockingIds: [taskId] };
  }
  if (!Number.isFinite(startDay) || !isWorkingDay(startDay, holidaySet)) {
    return { ok: false, error_code: 'NON_WORKING_DAY', blockingIds: [] };
  }

  const tasks = cloneTasks(origTasks);
  const target = tasks.find((t) => t.id === taskId);
  if (!target) {
    return { ok: false, error_code: 'NOT_FOUND', blockingIds: [] };
  }

  const oldStart = parseIsoDay(target.start_date);
  const newStart = startDay;
  const newEnd = endDay(newStart, durationDays, holidaySet);

  target.start_date = formatIsoDay(newStart);
  target.duration_days = durationDays;

  let requestedRow = target.parent_id ? undefined : target.row_index;
  let requestedLane = target.parent_id ? target.lane_index : undefined;

  if (target.parent_id) {
    // Child task: parent is immutable
    if (Number.isInteger(laneIndex) && laneIndex >= 0) {
      requestedLane = laneIndex;
      if (useInsert) {
        for (const s of tasks) {
          if (s.parent_id === target.parent_id && s.id !== target.id && s.lane_index >= laneIndex) {
            s.lane_index += 1;
          }
        }
      }
      target.lane_index = laneIndex;
    }
    const parent = tasks.find((t) => t.id === target.parent_id);
    if (!parent) {
      return { ok: false, error_code: 'NOT_FOUND', blockingIds: [] };
    }
    const pStart = parseIsoDay(parent.start_date);
    const pEnd = endDay(pStart, parent.duration_days, holidaySet);
    if (newStart < pStart || newEnd > pEnd) {
      return { ok: false, error_code: 'OUTSIDE_PARENT', blockingIds: [parent.id] };
    }

    // Sibling overlap check in same lane
    const overlappingIds = [];
    for (const s of tasks) {
      if (s.parent_id !== target.parent_id || s.id === target.id) continue;
      if (s.lane_index !== target.lane_index) continue;
      const sStart = parseIsoDay(s.start_date);
      const sEnd = endDay(sStart, s.duration_days, holidaySet);
      if (rangesOverlap(newStart, newEnd, sStart, sEnd)) {
        overlappingIds.push(s.id);
      }
    }
    if (overlappingIds.length > 0) {
      return { ok: false, error_code: 'TASK_OVERLAP', blockingIds: overlappingIds };
    }

    // Expand group.lanes temporarily for preview if dragged into extra lane
    if (target.lane_index + 1 > parent.lanes) {
      parent.lanes = target.lane_index + 1;
    }
  } else {
    // Top-level group or temporary task
    if (Number.isInteger(rowIndex) && rowIndex >= 0) {
      requestedRow = rowIndex;
      if (useInsert) {
        for (const other of tasks) {
          if (other.parent_id === null && other.id !== target.id && other.row_index >= rowIndex) {
            other.row_index += 1;
          }
        }
      }
      target.row_index = rowIndex;
    }

    // Check top-level overlap on target.row_index
    const overlappingIds = [];
    for (const other of tasks) {
      if (other.parent_id !== null || other.id === target.id) continue;
      if (other.row_index !== target.row_index) continue;
      const oStart = parseIsoDay(other.start_date);
      const oEnd = endDay(oStart, other.duration_days, holidaySet);
      if (rangesOverlap(newStart, newEnd, oStart, oEnd)) {
        overlappingIds.push(other.id);
      }
    }
    if (overlappingIds.length > 0) {
      return { ok: false, error_code: 'TASK_OVERLAP', blockingIds: overlappingIds };
    }

    // Group children handling
    if (target.kind === 'group') {
      const children = tasks.filter((t) => t.parent_id === target.id);
      if (mode === 'move') {
        const wDelta = workingDaysDelta(oldStart, newStart, holidaySet);
        for (const c of children) {
          const cStart = parseIsoDay(c.start_date);
          const shiftedStart = shiftWorkingDays(cStart, wDelta, holidaySet);
          const shiftedEnd = endDay(shiftedStart, c.duration_days, holidaySet);
          c.start_date = formatIsoDay(shiftedStart);
          if (shiftedStart < newStart || shiftedEnd > newEnd) {
            return { ok: false, error_code: 'OUTSIDE_PARENT', blockingIds: [c.id] };
          }
        }
      } else {
        // Resize group: children stay put; reject if any child falls outside
        const outsideKids = [];
        for (const c of children) {
          const cStart = parseIsoDay(c.start_date);
          const cEnd = endDay(cStart, c.duration_days, holidaySet);
          if (cStart < newStart || cEnd > newEnd) {
            outsideKids.push(c.id);
          }
        }
        if (outsideKids.length > 0) {
          return { ok: false, error_code: 'OUTSIDE_PARENT', blockingIds: outsideKids };
        }
      }
    }
  }

  const outTasks = useInsert ? compactTasks(tasks) : tasks;

  return {
    ok: true,
    tasks: outTasks,
    spec: {
      taskId: target.id,
      mode,
      startDay: newStart,
      durationDays,
      rowIndex: target.parent_id ? undefined : requestedRow,
      laneIndex: target.parent_id ? requestedLane : undefined,
      insert: useInsert,
    },
    movePayload: {
      task_id: target.id,
      mode,
      start_date: target.start_date,
      duration_days: target.duration_days,
      row_index: target.parent_id ? undefined : requestedRow,
      lane_index: target.parent_id ? requestedLane : undefined,
      insert: useInsert,
    },
  };
}

// Binary-search flush-stop solver between lastValidSpec and targetSpec so fast
// drags snap cleanly against blocking parent edges or sibling bars.
export function findNearestValidMove(origTasks, holidaySet, lastValidSpec, targetSpec) {
  const direct = applyDragPreview(origTasks, holidaySet, targetSpec);
  if (direct.ok) {
    return { ok: true, result: direct, blocked: false, blockingIds: [] };
  }

  let blockingIds = direct.blockingIds || [];
  let bestResult = null;

  if (targetSpec.mode === 'move') {
    // Try keeping target row/lane first if lastValid startDay fits there;
    // otherwise keep lastValid row/lane and slide horizontally toward target.
    const sameHorizAtTargetRow = applyDragPreview(origTasks, holidaySet, {
      ...targetSpec,
      startDay: lastValidSpec.startDay,
    });

    const baseRowIndex = sameHorizAtTargetRow.ok
      ? targetSpec.rowIndex
      : lastValidSpec.rowIndex;
    const baseLaneIndex = sameHorizAtTargetRow.ok
      ? targetSpec.laneIndex
      : lastValidSpec.laneIndex;
    const baseInsert = sameHorizAtTargetRow.ok
      ? Boolean(targetSpec.insert)
      : Boolean(lastValidSpec.insert);

    if (sameHorizAtTargetRow.ok) {
      bestResult = sameHorizAtTargetRow;
    } else if (sameHorizAtTargetRow.blockingIds?.length) {
      blockingIds = sameHorizAtTargetRow.blockingIds;
    }

    const totalDelta = workingDaysDelta(
      lastValidSpec.startDay,
      targetSpec.startDay,
      holidaySet
    );
    if (totalDelta !== 0) {
      const sign = totalDelta > 0 ? 1 : -1;
      let lo = 0;
      let hi = Math.abs(totalDelta);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candStart = shiftWorkingDays(
          lastValidSpec.startDay,
          sign * mid,
          holidaySet
        );
        const res = applyDragPreview(origTasks, holidaySet, {
          ...targetSpec,
          startDay: candStart,
          rowIndex: baseRowIndex,
          laneIndex: baseLaneIndex,
          insert: baseInsert,
        });
        if (res.ok) {
          lo = mid;
          bestResult = res;
        } else {
          hi = mid - 1;
          if (res.blockingIds?.length) blockingIds = res.blockingIds;
        }
      }
    }
  } else if (targetSpec.mode === 'resize_right') {
    const fromDur = lastValidSpec.durationDays;
    const toDur = targetSpec.durationDays;
    if (fromDur !== toDur) {
      const sign = toDur > fromDur ? 1 : -1;
      let lo = 0;
      let hi = Math.abs(toDur - fromDur);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candDur = fromDur + sign * mid;
        const res = applyDragPreview(origTasks, holidaySet, {
          ...targetSpec,
          durationDays: candDur,
        });
        if (res.ok) {
          lo = mid;
          bestResult = res;
        } else {
          hi = mid - 1;
          if (res.blockingIds?.length) blockingIds = res.blockingIds;
        }
      }
    }
  } else if (targetSpec.mode === 'resize_left') {
    const fixedEnd = endDay(
      lastValidSpec.startDay,
      lastValidSpec.durationDays,
      holidaySet
    );
    const totalDelta = workingDaysDelta(
      lastValidSpec.startDay,
      targetSpec.startDay,
      holidaySet
    );
    if (totalDelta !== 0) {
      const sign = totalDelta > 0 ? 1 : -1;
      let lo = 0;
      let hi = Math.abs(totalDelta);
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candStart = shiftWorkingDays(
          lastValidSpec.startDay,
          sign * mid,
          holidaySet
        );
        const candDur = workingDaysInclusive(candStart, fixedEnd, holidaySet);
        const res = applyDragPreview(origTasks, holidaySet, {
          ...targetSpec,
          startDay: candStart,
          durationDays: candDur,
        });
        if (res.ok) {
          lo = mid;
          bestResult = res;
        } else {
          hi = mid - 1;
          if (res.blockingIds?.length) blockingIds = res.blockingIds;
        }
      }
    }
  }

  return {
    ok: Boolean(bestResult),
    result: bestResult,
    blocked: true,
    blockingIds,
    error_code: direct.error_code,
  };
}

// Keyboard scheduling helper for ArrowLeft/Right, Shift+ArrowLeft/Right, ArrowUp/Down
export function computeKeyboardMove(origTasks, holidaySet, taskId, action) {
  const target = origTasks.find((t) => t.id === taskId);
  if (!target) return { ok: false, blockingIds: [] };

  const curStart = parseIsoDay(target.start_date);
  if (curStart === null) return { ok: false, blockingIds: [] };
  const curDur = Math.max(1, Number(target.duration_days) || 1);

  if (action === 'move_left' || action === 'move_right') {
    const nextStart = shiftWorkingDays(
      curStart,
      action === 'move_right' ? 1 : -1,
      holidaySet
    );
    return applyDragPreview(origTasks, holidaySet, {
      taskId,
      mode: 'move',
      startDay: nextStart,
      durationDays: curDur,
      rowIndex: target.parent_id ? undefined : target.row_index,
      laneIndex: target.parent_id ? target.lane_index : undefined,
    });
  }

  if (action === 'resize_shorter' || action === 'resize_longer') {
    const nextDur = curDur + (action === 'resize_longer' ? 1 : -1);
    return applyDragPreview(origTasks, holidaySet, {
      taskId,
      mode: 'resize_right',
      startDay: curStart,
      durationDays: nextDur,
      rowIndex: target.parent_id ? undefined : target.row_index,
      laneIndex: target.parent_id ? target.lane_index : undefined,
    });
  }

  if (action === 'row_up' || action === 'row_down') {
    const dir = action === 'row_down' ? 1 : -1;
    let lastBlocking = [taskId];

    if (target.parent_id) {
      const siblings = origTasks.filter((t) => t.parent_id === target.parent_id);
      const sameLaneCount = siblings.filter((s) => s.lane_index === target.lane_index).length;
      if (dir < 0 && target.lane_index === 0 && sameLaneCount > 1) {
        return applyDragPreview(origTasks, holidaySet, {
          taskId,
          mode: 'move',
          startDay: curStart,
          durationDays: curDur,
          laneIndex: 0,
          insert: true,
        });
      }
      const maxLane = siblings.reduce((m, s) => Math.max(m, s.lane_index), 0);
      const soleInBottomLane = target.lane_index === maxLane && sameLaneCount === 1;
      const upperBound = dir > 0 && !soleInBottomLane ? maxLane + 1 : maxLane;

      for (let l = target.lane_index + dir; l >= 0 && l <= upperBound; l += dir) {
        const res = applyDragPreview(origTasks, holidaySet, {
          taskId,
          mode: 'move',
          startDay: curStart,
          durationDays: curDur,
          laneIndex: l,
        });
        if (res.ok) return res;
        if (res.blockingIds?.length) lastBlocking = res.blockingIds;
      }
      return { ok: false, blockingIds: lastBlocking };
    }

    // Top-level row_up / row_down
    const topItems = origTasks.filter((t) => !t.parent_id);
    const sameRowCount = topItems.filter((item) => item.row_index === target.row_index).length;
    if (dir < 0 && target.row_index === 0 && sameRowCount > 1) {
      return applyDragPreview(origTasks, holidaySet, {
        taskId,
        mode: 'move',
        startDay: curStart,
        durationDays: curDur,
        rowIndex: 0,
        insert: true,
      });
    }
    const maxRow = topItems.reduce((m, item) => Math.max(m, item.row_index), 0);
    const soleInBottomRow = target.row_index === maxRow && sameRowCount === 1;
    const upperBound = dir > 0 && !soleInBottomRow ? maxRow + 1 : maxRow;

    for (let r = target.row_index + dir; r >= 0 && r <= upperBound; r += dir) {
      const res = applyDragPreview(origTasks, holidaySet, {
        taskId,
        mode: 'move',
        startDay: curStart,
        durationDays: curDur,
        rowIndex: r,
      });
      if (res.ok) return res;
      if (res.blockingIds?.length) lastBlocking = res.blockingIds;
    }
    return { ok: false, blockingIds: lastBlocking };
  }

  return { ok: false, blockingIds: [] };
}

// Compute compact row/lane indices (mirrors backend norm())
export function compactTasks(tasks) {
  const cloned = cloneTasks(tasks);
  const topRows = [...new Set(cloned.filter((t) => !t.parent_id).map((t) => t.row_index))].sort(
    (a, b) => a - b
  );
  const rowMap = new Map();
  topRows.forEach((r, idx) => rowMap.set(r, idx));

  for (const t of cloned) {
    if (!t.parent_id) {
      t.row_index = rowMap.get(t.row_index) ?? 0;
    }
  }

  for (const g of cloned) {
    if (g.kind !== 'group') continue;
    const kids = cloned.filter((t) => t.parent_id === g.id);
    const laneSet = [...new Set(kids.map((k) => k.lane_index))].sort((a, b) => a - b);
    const laneMap = new Map();
    laneSet.forEach((l, idx) => laneMap.set(l, idx));
    for (const k of kids) {
      k.lane_index = laneMap.get(k.lane_index) ?? 0;
    }
    g.lanes = Math.max(1, laneSet.length);
  }

  return cloned;
}

// Client-side whole-row / whole-lane reorder preview (mirrors backend apply_reorder)
export function applyReorderPreview(origTasks, taskId, targetIndex) {
  const tasks = cloneTasks(origTasks);
  const target = tasks.find((t) => t.id === taskId);
  if (!target) return { ok: false };

  if (!target.parent_id) {
    const topRows = [...new Set(tasks.filter((t) => !t.parent_id).map((t) => t.row_index))].sort(
      (a, b) => a - b
    );
    const oldPos = topRows.indexOf(target.row_index);
    if (oldPos === -1) return { ok: false };
    const clamped = Math.max(0, Math.min(topRows.length - 1, targetIndex));
    const [moved] = topRows.splice(oldPos, 1);
    topRows.splice(clamped, 0, moved);
    const rowMap = new Map(topRows.map((origR, newR) => [origR, newR]));
    for (const t of tasks) {
      if (!t.parent_id) {
        t.row_index = rowMap.get(t.row_index) ?? 0;
      }
    }
    return {
      ok: true,
      tasks: compactTasks(tasks),
      oldIndex: oldPos,
      newIndex: clamped,
      reorderPayload: { task_id: taskId, target_index: clamped },
    };
  }

  const pid = target.parent_id;
  const lanes = [...new Set(tasks.filter((t) => t.parent_id === pid).map((t) => t.lane_index))].sort(
    (a, b) => a - b
  );
  const oldPos = lanes.indexOf(target.lane_index);
  if (oldPos === -1) return { ok: false };
  const clamped = Math.max(0, Math.min(lanes.length - 1, targetIndex));
  const [moved] = lanes.splice(oldPos, 1);
  lanes.splice(clamped, 0, moved);
  const laneMap = new Map(lanes.map((origL, newL) => [origL, newL]));
  for (const t of tasks) {
    if (t.parent_id === pid) {
      t.lane_index = laneMap.get(t.lane_index) ?? 0;
    }
  }
  return {
    ok: true,
    tasks: compactTasks(tasks),
    oldIndex: oldPos,
    newIndex: clamped,
    reorderPayload: { task_id: taskId, target_index: clamped },
  };
}
