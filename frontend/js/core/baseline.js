// Baseline: compare the live plan with one snapshot chosen as "the original plan". No DOM here.

import { endDay, formatIsoDay, parseIsoDay, workingDaysDelta } from './calendar.js';

// Where this browser remembers the chosen snapshot, per board.
export function baselineStorageKey(boardId) {
  return `wbs_baseline_${Number.isInteger(boardId) ? boardId : 'default'}`;
}

// For every task that is in both the live board and the baseline (groups excluded: a group only
// frames its tasks): where it was planned and how far its start and end have moved, in working
// days. Positive means later than planned.
export function computeBaselineDeltas(tasks, baselineTasks, holidaySet) {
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
    const baseEnd = endDay(baseStart, base.duration_days, holidaySet);
    deltas.set(task.id, {
      startDay: baseStart,
      endDay: baseEnd,
      start_date: formatIsoDay(baseStart),
      end_date: formatIsoDay(baseEnd),
      startDelta: workingDaysDelta(baseStart, start, holidaySet),
      endDelta: workingDaysDelta(baseEnd, end, holidaySet),
    });
  }
  return deltas;
}

// True when the task is not where the baseline has it.
export function hasBaselineChange(delta) {
  return Boolean(delta) && (delta.startDelta !== 0 || delta.endDelta !== 0);
}

// "+3" / "-2" / "0"
export function formatSignedDays(n) {
  return n > 0 ? `+${n}` : String(n);
}
