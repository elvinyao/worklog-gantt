// Task CSV export (zero DOM). The column set is the one `POST /api/tasks/import-csv` reads
// (backend/domain/task_csv.py), so an exported file can be edited in a spreadsheet and imported.

import { endIso, makeCalendarSet } from './calendar.js';
import { createReportVisibility } from './report.js';

export const TASK_CSV_COLUMNS = [
  'kind',
  'parent',
  'name',
  'type',
  'owner',
  'status',
  'progress',
  'start_date',
  'end_date',
  'duration_days',
  'milestone',
  'note',
];

// A cell starting with one of these is run as a formula by spreadsheet programs.
const FORMULA_LEAD = /^[=+\-@\t\r]/;

export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (FORMULA_LEAD.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function buildTasksCsv(board, { includeDone = true, filteredOnly = false, filter = null } = {}) {
  const holidaySet = makeCalendarSet(board.holidays, board.special_workdays, board.work_week);
  const users = new Map((board.users || []).map((u) => [u.id, u]));
  const types = new Map((board.task_types || []).map((tp) => [tp.id, tp]));
  const tasks = board.tasks || [];
  const { leafVisible, groupMatchesSelf } = createReportVisibility({ includeDone, filteredOnly, filter });

  const row = (item, parentName) =>
    [
      item.kind === 'group' ? 'group' : 'task',
      parentName,
      item.name,
      types.get(item.type_id)?.name || '',
      users.get(item.owner_id)?.username || '',
      item.status || 'todo',
      Number.isFinite(item.progress) ? item.progress : 0,
      item.start_date,
      endIso(item.start_date, item.duration_days, holidaySet) || item.start_date,
      item.duration_days,
      item.is_milestone ? 1 : 0,
      item.note || '',
    ]
      .map(csvCell)
      .join(',');

  const byRow = (a, b) => a.row_index - b.row_index || a.start_date.localeCompare(b.start_date);
  const byLane = (a, b) => a.lane_index - b.lane_index || a.start_date.localeCompare(b.start_date);

  const lines = [TASK_CSV_COLUMNS.join(',')];
  for (const top of tasks.filter((x) => !x.parent_id).sort(byRow)) {
    if (top.kind !== 'group') {
      if (leafVisible(top)) lines.push(row(top, ''));
      continue;
    }
    const kids = tasks.filter((x) => x.parent_id === top.id).sort(byLane).filter(leafVisible);
    if (kids.length === 0 && !groupMatchesSelf(top)) continue;
    lines.push(row(top, ''));
    for (const kid of kids) lines.push(row(kid, top.name));
  }
  return `${lines.join('\r\n')}\r\n`;
}
