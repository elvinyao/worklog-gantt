// Baseline: compare the live plan with one snapshot chosen as "the original plan". No DOM here.

import { endDay, formatIsoDay, parseIsoDay, workingDaysDelta } from './calendar.js';

// Where this browser remembers the chosen snapshot, per board.
export function baselineStorageKey(boardId) {
  return `wbs_baseline_${Number.isInteger(boardId) ? boardId : 'default'}`;
}

// The keys to read for one board, newest spelling first. The default board used to be stored
// under 'default' when the address carried no ?board=, and under its number when it did.
export function baselineStorageKeys(boardId, isDefault) {
  const keys = [baselineStorageKey(boardId)];
  if (isDefault && Number.isInteger(boardId)) keys.push(baselineStorageKey(null));
  return keys;
}

// For every task that is in both the live board and the baseline (groups excluded: a group only
// frames its tasks): where it was planned and how far its start and end have moved, in working
// days. Positive means later than planned. `baselineHolidaySet` is the calendar the baseline was
// saved with: its planned end is read with that one, so a holiday added since does not move it.
export function computeBaselineDeltas(
  tasks,
  baselineTasks,
  holidaySet,
  baselineHolidaySet = holidaySet
) {
  const planned = new Map((baselineTasks || []).map((task) => [task.id, task]));
  const deltas = new Map();
  for (const task of tasks || []) {
    if (task.kind === 'group') continue;
    const base = planned.get(task.id);
    if (!base || base.kind === 'group') continue;
    const start = parseIsoDay(task.start_date);
    const baseStart = parseIsoDay(base.start_date);
    if (start === null || baseStart === null) continue;
    const end = endDay(start, task.duration_days, holidaySet);
    const baseEnd = endDay(baseStart, base.duration_days, baselineHolidaySet || holidaySet);
    deltas.set(task.id, {
      startDay: baseStart,
      endDay: baseEnd,
      start_date: formatIsoDay(baseStart),
      end_date: formatIsoDay(baseEnd),
      startDelta: movedWorkingDays(baseStart, start, holidaySet),
      endDelta: movedWorkingDays(baseEnd, end, holidaySet),
    });
  }
  return deltas;
}

// Working days from the planned day to the live one. A planned day that has since become a day
// off counts for nothing on its own, so a real move never reads as "0": it is at least one day.
function movedWorkingDays(fromDay, toDay, holidaySet) {
  const delta = workingDaysDelta(fromDay, toDay, holidaySet);
  if (delta !== 0 || fromDay === toDay) return delta;
  return toDay > fromDay ? 1 : -1;
}

// True when the task is not where the baseline has it.
export function hasBaselineChange(delta) {
  return Boolean(delta) && (delta.startDelta !== 0 || delta.endDelta !== 0);
}

// "+3" / "-2" / "0"
export function formatSignedDays(n) {
  return n > 0 ? `+${n}` : String(n);
}
