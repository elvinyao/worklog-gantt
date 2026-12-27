// Workload: how many tasks each owner has on each visible day. No DOM here.

import { endDay, mapSpanToColumns, parseIsoDay } from './calendar.js';

export const LOAD_MAX_LEVEL = 4;

// 0 = free, 1..3 = that many tasks at once, 4 = four or more.
export function loadLevel(count) {
  return Math.max(0, Math.min(LOAD_MAX_LEVEL, Math.trunc(Number(count) || 0)));
}

// One row per owner who has a task on the board, in the order of `users`:
// [{ ownerId, name, color, peak, segments: [{ startCol, endCol, count }] }]
// A segment is a run of visible columns with the same non-zero count. Groups are frames, not
// work, and days off carry no load.
export function computeOwnerLoad(tasks, users, visibleDays, holidaySet) {
  const columns = visibleDays || [];
  const counts = new Map();
  for (const task of tasks || []) {
    if (task.kind === 'group' || task.owner_id === null || task.owner_id === undefined) continue;
    const start = parseIsoDay(task.start_date);
    if (start === null) continue;
    const span = mapSpanToColumns(start, endDay(start, task.duration_days, holidaySet), columns);
    if (!span) continue;
    let row = counts.get(task.owner_id);
    if (!row) {
      row = new Array(columns.length).fill(0);
      counts.set(task.owner_id, row);
    }
    for (let col = span.startCol; col <= span.endCol; col++) {
      if (!columns[col].isOff) row[col] += 1;
    }
  }
  const rows = [];
  for (const user of users || []) {
    const row = counts.get(user.id);
    if (!row) continue;
    const segments = [];
    let peak = 0;
    let open = null;
    for (let col = 0; col < row.length; col++) {
      const count = row[col];
      if (count > peak) peak = count;
      if (open && open.count === count) {
        open.endCol = col;
        continue;
      }
      open = count > 0 ? { startCol: col, endCol: col, count } : null;
      if (open) segments.push(open);
    }
    rows.push({
      ownerId: user.id,
      name: user.display_name || user.username || '',
      color: user.color || null,
      peak,
      segments,
    });
  }
  return rows;
}
