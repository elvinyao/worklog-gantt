// Finish-to-Start dependencies: which ones are late, and the line that joins two bars.
// Mirrors backend/domain/dependencies.py (required_start, detect_dependency_conflicts). No DOM here.

import { endDay, formatIsoDay, parseIsoDay, shiftWorkingDays } from './calendar.js';

export const MAX_LAG_DAYS = 365;

// The first day a successor may start: the working day after its predecessor ends, plus the lag.
export function requiredStartDay(predecessor, lagDays, holidaySet) {
  const start = parseIsoDay(predecessor?.start_date);
  if (start === null) return null;
  const end = endDay(start, predecessor.duration_days, holidaySet);
  return shiftWorkingDays(end, 1 + (Number(lagDays) || 0), holidaySet);
}

// Dependencies whose successor starts too early: [{ id, predecessor_id, successor_id, required_start }].
// A dependency with an end that is not among `tasks` (archived, deleted) is ignored.
export function findLateDependencies(tasks, dependencies, holidaySet) {
  const byId = new Map((tasks || []).map((task) => [task.id, task]));
  const late = [];
  for (const dep of dependencies || []) {
    const pred = byId.get(dep.predecessor_id);
    const succ = byId.get(dep.successor_id);
    if (!pred || !succ) continue;
    const needed = requiredStartDay(pred, dep.lag_days, holidaySet);
    const start = parseIsoDay(succ.start_date);
    if (needed === null || start === null) continue;
    if (start < needed) {
      late.push({
        id: dep.id,
        predecessor_id: pred.id,
        successor_id: succ.id,
        required_start: formatIsoDay(needed),
      });
    }
  }
  return late;
}

// Only the dependencies both of whose tasks are in `tasks`.
export function visibleDependencies(tasks, dependencies) {
  const ids = new Set((tasks || []).map((task) => task.id));
  return (dependencies || []).filter(
    (dep) => ids.has(dep.predecessor_id) && ids.has(dep.successor_id)
  );
}

// What a task waits for and what waits for it, for the task dialog.
export function linksOfTask(taskId, tasks, dependencies) {
  const byId = new Map((tasks || []).map((task) => [task.id, task]));
  const predecessors = [];
  const successors = [];
  for (const dep of dependencies || []) {
    if (dep.successor_id === taskId && byId.has(dep.predecessor_id)) {
      predecessors.push({ dependency: dep, task: byId.get(dep.predecessor_id) });
    } else if (dep.predecessor_id === taskId && byId.has(dep.successor_id)) {
      successors.push({ dependency: dep, task: byId.get(dep.successor_id) });
    }
  }
  return { predecessors, successors };
}

// Tasks that may become a predecessor of `taskId`: not itself, not already linked either way,
// not its own group or its own child. (Loops through other tasks are refused by the server.)
export function predecessorCandidates(taskId, tasks, dependencies) {
  const self = (tasks || []).find((task) => task.id === taskId);
  if (!self) return [];
  const linked = new Set();
  for (const dep of dependencies || []) {
    if (dep.successor_id === taskId) linked.add(dep.predecessor_id);
    if (dep.predecessor_id === taskId) linked.add(dep.successor_id);
  }
  return tasks.filter(
    (task) =>
      task.id !== taskId &&
      !linked.has(task.id) &&
      task.id !== self.parent_id &&
      task.parent_id !== taskId
  );
}

// The SVG path from the right edge of one bar to the left edge of another.
// `from` / `to` are { left, right, top, bottom } in the same coordinate space.
// The line leaves to the right, and when the target starts too close (or before) it goes
// round between the rows so it never runs through a bar.
export function buildDependencyPath(from, to, { stub = 8 } = {}) {
  const r = (n) => Math.round(n * 10) / 10;
  const x1 = from.right;
  const y1 = (from.top + from.bottom) / 2;
  const x2 = to.left;
  const y2 = (to.top + to.bottom) / 2;
  // Same row and the target is to the right: a straight line, however short.
  if (Math.abs(y2 - y1) < 0.5 && x2 >= x1) return `M${r(x1)} ${r(y1)}H${r(x2)}`;
  if (x2 - x1 >= stub * 2) {
    const midX = x1 + stub;
    return `M${r(x1)} ${r(y1)}H${r(midX)}V${r(y2)}H${r(x2)}`;
  }
  // Around: out, to the gap between the two rows, back past the target's left edge, in.
  const down = y2 >= y1;
  let gapY = down ? Math.max(from.bottom, Math.min(to.top, (from.bottom + to.top) / 2)) : Math.min(from.top, Math.max(to.bottom, (from.top + to.bottom) / 2));
  if (Math.abs(y2 - y1) < 0.5) gapY = from.bottom + stub / 2;
  return `M${r(x1)} ${r(y1)}H${r(x1 + stub)}V${r(gapY)}H${r(x2 - stub)}V${r(y2)}H${r(x2)}`;
}
