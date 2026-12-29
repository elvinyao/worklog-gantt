// Kanban of one parent task: its tasks in three status columns. Zero-DOM logic.
import { endDay, getDayParts, parseIsoDay } from './calendar.js';
import { resolveTaskEditScope } from './gantt_helpers.js';

export const KANBAN_STATUSES = ['todo', 'in_progress', 'done'];

// A task taken back out of "done" cannot stay at 100%: it gets what it had before, at most this.
export const REOPENED_PROGRESS = 90;

function clampProgress(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

function statusOf(task) {
  return KANBAN_STATUSES.includes(task?.status) ? task.status : 'todo';
}

// The parent task and its active tasks, one list per status, each in schedule order.
// `null` when the id is not a parent task of this board (deleted, archived, turned into a task).
export function buildKanban(tasks, groupId) {
  const all = Array.isArray(tasks) ? tasks : [];
  const group = all.find((item) => item.id === groupId && item.kind === 'group');
  if (!group) return null;
  const columns = KANBAN_STATUSES.map((status) => ({ status, tasks: [] }));
  for (const task of all) {
    if (task.parent_id !== groupId || task.kind === 'group' || task.archived_at) continue;
    columns[KANBAN_STATUSES.indexOf(statusOf(task))].tasks.push(task);
  }
  for (const column of columns) {
    column.tasks.sort(
      (a, b) =>
        String(a.start_date || '').localeCompare(String(b.start_date || '')) ||
        (Number(a.lane_index) || 0) - (Number(b.lane_index) || 0) ||
        String(a.name || '').localeCompare(String(b.name || ''))
    );
  }
  const total = columns.reduce((sum, column) => sum + column.tasks.length, 0);
  return {
    group,
    columns,
    total,
    done: columns[2].tasks.length,
    progress: clampProgress(group.progress),
  };
}

// The column next to a status: -1 is the one before it, +1 the one after. `null` at either end.
export function neighbourStatus(status, direction) {
  const index = KANBAN_STATUSES.indexOf(status) + (direction < 0 ? -1 : 1);
  return index >= 0 && index < KANBAN_STATUSES.length ? KANBAN_STATUSES[index] : null;
}

// Who may move a card is who may change the task's status in its dialog.
export function canMoveKanbanCard({ user, task, editMode, isSnapshot = false }) {
  if (!task || task.kind === 'group' || task.archived_at) return false;
  return resolveTaskEditScope({ user, task, editMode, isSnapshot }) !== 'none';
}

// What moving a card to another column changes. `patch` is the PATCH body, `remember` the
// progress to keep in case the card comes back out of "done". `null` when nothing would change.
//  - into "done": the server sets 100%.
//  - out of "done": the progress it had before (`remembered`), never more than REOPENED_PROGRESS.
//  - between "todo" and "in progress": the status alone.
export function kanbanMove(task, toStatus, remembered = null) {
  if (!task || !KANBAN_STATUSES.includes(toStatus)) return null;
  const from = statusOf(task);
  if (from === toStatus) return null;
  const progress = clampProgress(task.progress);
  if (toStatus === 'done') {
    return { patch: { status: 'done' }, remember: progress };
  }
  if (from === 'done' && progress > REOPENED_PROGRESS) {
    const before = remembered === null || remembered === undefined ? REOPENED_PROGRESS : clampProgress(remembered);
    return { patch: { status: toStatus, progress: Math.min(before, REOPENED_PROGRESS) }, remember: null };
  }
  return { patch: { status: toStatus }, remember: null };
}

function monthDay(dayNum) {
  const parts = getDayParts(dayNum);
  return `${parts.month}/${parts.day}`;
}

// What a card shows besides the task's own fields: its dates and whether it is late.
export function kanbanCardDates(task, holidaySet, todayDay) {
  const start = parseIsoDay(task?.start_date);
  if (start === null) return { range: '', overdue: false };
  const end = endDay(start, Number(task.duration_days) || 1, holidaySet);
  return {
    range: end === start ? monthDay(start) : `${monthDay(start)} – ${monthDay(end)}`,
    overdue: statusOf(task) !== 'done' && Number.isFinite(todayDay) && end < todayDay,
  };
}

// The board address with `kanban=<parent task id>` set or removed; other parameters are kept.
export function withKanbanParam(search, groupId) {
  const params = new URLSearchParams(String(search ?? '').replace(/^\?/, ''));
  if (groupId) params.set('kanban', String(groupId));
  else params.delete('kanban');
  return params.toString();
}

// Which dialogs an address opens, bottom first. A parent task's own dialog is where its kanban
// was opened from, so the kanban goes on top; any other task was opened from a card.
export function urlDialogOrder(taskId, kanbanId) {
  if (!taskId) return kanbanId ? ['kanban'] : [];
  if (!kanbanId) return ['task'];
  return taskId === kanbanId ? ['task', 'kanban'] : ['kanban', 'task'];
}

// The kanban says "moved" only for a move that was saved. `onMove` resolves to false (or
// rejects) when it was not.
export async function settleKanbanMove(onMove, task, toStatus) {
  try {
    return (await onMove(task, toStatus)) === true;
  } catch {
    return false;
  }
}

export function parseKanbanParam(search) {
  const params = new URLSearchParams(String(search ?? '').replace(/^\?/, ''));
  return (params.get('kanban') || '').trim() || null;
}
