// Session undo / redo history (zero-DOM).
//
// The history remembers the active task list before and after each of this browser's own edits.
// Undo sends the earlier list to PUT /api/board/state together with the board revision the last
// edit produced, so the server refuses it when anyone else changed the board in between.
// Anything that is not a plain task edit (archiving, snapshot restore, settings that touch the
// board, a conflict, a reload showing a newer revision) empties the history.

export const UNDO_LIMIT = 30;

// Requests whose effect undo can reverse: create / edit / move / reorder / delete a task, apply a template.
const UNDOABLE_REQUESTS = [
  ['POST', /^\/api\/tasks$/],
  ['PATCH', /^\/api\/tasks\/[^/]+$/],
  ['PUT', /^\/api\/tasks\/[^/]+\/hierarchy$/],
  ['DELETE', /^\/api\/tasks\/[^/]+$/],
  ['PUT', /^\/api\/board\/tasks\/(move|reorder)$/],
  ['POST', /^\/api\/templates\/[^/]+\/apply$/],
  ['POST', /^\/api\/dependencies\/shift$/],
  ['POST', /^\/api\/tasks\/bulk\/update$/],
];

function barePath(path) {
  return String(path || '').split('?')[0];
}

export function isUndoableRequest(method, path) {
  const m = String(method || 'GET').toUpperCase();
  const p = barePath(path);
  return UNDOABLE_REQUESTS.some(([verb, re]) => verb === m && re.test(p));
}

export function createUndoHistory({ limit = UNDO_LIMIT } = {}) {
  let current = null; // { tasks, rev }: the board as this browser last saw it
  let undoStack = [];
  let redoStack = [];

  const clear = () => {
    undoStack = [];
    redoStack = [];
  };

  const history = {
    canUndo: () => current !== null && undoStack.length > 0,
    canRedo: () => current !== null && redoStack.length > 0,

    // The board was (re)loaded. A different revision means edits we did not make ourselves.
    sync(tasks, rev) {
      if (!Number.isInteger(rev) || !Array.isArray(tasks)) {
        history.invalidate();
        return;
      }
      if (!current || current.rev !== rev) clear();
      current = { tasks, rev };
    },

    // One of our own writes succeeded and returned the new task list.
    record(tasks, rev, { undoable = true } = {}) {
      if (!Number.isInteger(rev) || !Array.isArray(tasks)) {
        history.invalidate();
        return;
      }
      // Our write always lands exactly one revision after the board we were looking at.
      const sameTasks =
        current !== null &&
        (rev === current.rev || rev === current.rev + 1) &&
        JSON.stringify(tasks) === JSON.stringify(current.tasks);
      if (sameTasks) {
        // Our own write that left every task as it was (a dependency added or removed, a
        // shift with nothing to move): there is nothing to undo and nothing to forget.
      } else if (undoable && current && rev === current.rev + 1) {
        undoStack.push({ before: current.tasks, after: tasks });
        if (undoStack.length > limit) undoStack.shift();
        redoStack = [];
      } else {
        clear();
      }
      current = { tasks, rev };
    },

    // The board changed in a way we cannot follow (conflict, a write that returned no task list).
    invalidate() {
      clear();
      current = null;
    },

    nextUndo() {
      if (!history.canUndo()) return null;
      return { tasks: undoStack[undoStack.length - 1].before, expectedRev: current.rev };
    },

    nextRedo() {
      if (!history.canRedo()) return null;
      return { tasks: redoStack[redoStack.length - 1].after, expectedRev: current.rev };
    },

    // The server applied the step returned by nextUndo() / nextRedo().
    applied(direction, tasks, rev) {
      const from = direction === 'redo' ? redoStack : undoStack;
      const to = direction === 'redo' ? undoStack : redoStack;
      const entry = from.pop();
      if (!entry || !Number.isInteger(rev) || !Array.isArray(tasks)) {
        history.invalidate();
        return;
      }
      to.push(entry);
      current = { tasks, rev };
    },

    // Route one API result into the history. `event` comes from api.js's board observer.
    observe(event) {
      if (!event) return;
      if (event.conflict) {
        history.invalidate();
        return;
      }
      const method = String(event.method || 'GET').toUpperCase();
      const path = barePath(event.path);
      if (method === 'GET') {
        if (path === '/api/board') history.sync(event.tasks, event.rev);
        return;
      }
      if (path === '/api/board/state') return; // undo / redo report through applied()
      if (!Array.isArray(event.tasks)) {
        history.invalidate();
        return;
      }
      history.record(event.tasks, event.rev, { undoable: isUndoableRequest(method, path) });
    },
  };
  return history;
}
