// Fetch API client wrapper matching the backend FastAPI contract (Stage 1 + 2)

export class ApiError extends Error {
  constructor(status, errorCode, detail, extra = null) {
    super(detail || errorCode || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.error_code = errorCode || null;
    this.detail = detail || null;
    this.data = extra;
  }
}

let currentBoardRev = null;

export function setBoardRev(rev) {
  if (Number.isInteger(rev)) {
    currentBoardRev = rev;
  } else if (rev === null) {
    currentBoardRev = null;
  }
}

export function getBoardRev() {
  return currentBoardRev;
}

// Which board the board-scoped requests address. null = the server's default board, so an
// address without `?board=` keeps working.
let currentBoardId = null;

export function setBoardId(id) {
  currentBoardId = Number.isInteger(id) && id > 0 ? id : null;
}

export function getBoardId() {
  return currentBoardId;
}

// Requests that read or change one board's tasks, snapshots or recurring rules.
const BOARD_SCOPED_PATHS = [
  /^\/api\/board(\/|$)/,
  /^\/api\/tasks(\/|$)/,
  /^\/api\/fields(\/|$)/,
  /^\/api\/snapshots(\/|$)/,
  /^\/api\/recurring(\/|$)/,
  /^\/api\/share-links(\/|$)/,
  /^\/api\/dependencies(\/|$)/,
  /^\/api\/templates\/from-group\//,
  /^\/api\/templates\/[^/]+\/apply$/,
];

export function isBoardScopedPath(path) {
  const bare = String(path || '').split('?')[0];
  return BOARD_SCOPED_PATHS.some((re) => re.test(bare));
}

// The path with `board=<id>` added when it addresses a board and one is selected.
export function withBoardParam(path, boardId) {
  if (!Number.isInteger(boardId) || boardId <= 0 || !isBoardScopedPath(path)) return path;
  return `${path}${String(path).includes('?') ? '&' : '?'}board=${boardId}`;
}

// True when a board-scoped answer belongs to a board other than the one now selected.
export function isStaleBoardResponse(path, sentBoardId, boardIdNow) {
  return isBoardScopedPath(path) && sentBoardId !== boardIdNow;
}

// One listener that hears every response carrying a board revision, and every board conflict.
// The undo history uses it so no call site has to remember to report its edits.
let boardObserver = null;

export function setBoardObserver(fn) {
  boardObserver = typeof fn === 'function' ? fn : null;
}

function notifyBoardObserver(event) {
  if (!boardObserver) return;
  try {
    boardObserver(event);
  } catch (err) {
    console.error('board observer failed', err);
  }
}

async function request(path, options = {}) {
  const opts = {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: { ...(options.headers || {}) },
  };

  if (options.sendRev && currentBoardRev !== null) {
    opts.headers['X-Board-Rev'] = String(currentBoardRev);
  }

  if (options.body !== undefined) {
    if (options.body instanceof FormData) {
      opts.body = options.body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(options.body);
    }
  }

  const sentBoardId = currentBoardId;
  let res;
  try {
    res = await fetch(withBoardParam(path, sentBoardId), opts);
  } catch (err) {
    throw new ApiError(0, 'NETWORK_ERROR', err?.message || 'Network error');
  }
  // The user moved to another board while this was in flight: the answer describes a board
  // that is no longer on screen, so it must not reach the page, the revision or the undo history.
  if (isStaleBoardResponse(path, sentBoardId, currentBoardId)) {
    throw new ApiError(0, 'BOARD_SWITCHED', 'The board was switched while the request was in flight');
  }

  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else {
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { detail: text };
      }
    }
  }

  if (!res.ok) {
    let errorCode = data?.error_code || null;
    let detail = null;
    if (typeof data?.detail === 'string') {
      detail = data.detail;
    } else if (Array.isArray(data?.detail)) {
      detail = data.detail.map((d) => d.msg || String(d)).join('; ');
    } else if (data?.detail && typeof data.detail === 'object') {
      errorCode = errorCode || data.detail.error_code || null;
      detail = data.detail.detail || data.detail.message || JSON.stringify(data.detail);
    }
    if (!errorCode && res.status === 401) errorCode = 'AUTH_REQUIRED';
    if (!errorCode && res.status === 403) errorCode = 'FORBIDDEN';
    if (!errorCode && res.status === 404) errorCode = 'NOT_FOUND';
    if (!errorCode && res.status === 405) errorCode = 'METHOD_NOT_ALLOWED';
    if (!errorCode && res.status === 413) errorCode = 'PAYLOAD_TOO_LARGE';
    if (!errorCode && res.status === 422) errorCode = 'INVALID_INPUT';
    if (!errorCode && res.status === 429) errorCode = 'RATE_LIMITED';
    if (!errorCode && res.status >= 500) errorCode = 'INTERNAL_ERROR';
    // Never advance `currentBoardRev` on BOARD_CONFLICT here: callers must first
    // reload/close stale UI state and then call setBoardRev(err.data.board_rev),
    // preventing a second submit from silently overwriting concurrent server edits.
    if (errorCode === 'BOARD_CONFLICT') {
      notifyBoardObserver({ conflict: true });
    }
    throw new ApiError(res.status, errorCode, detail || res.statusText, data);
  }

  if (data && Number.isInteger(data.board_rev)) {
    currentBoardRev = data.board_rev;
    notifyBoardObserver({
      method: opts.method,
      path,
      rev: data.board_rev,
      tasks: Array.isArray(data.tasks) ? data.tasks : null,
      dependencies: Array.isArray(data.dependencies) ? data.dependencies : null,
      boardFields: Array.isArray(data.board_fields) ? data.board_fields : null,
    });
  }

  return data;
}

export const api = {
  // System
  getVersion: () => request('/api/version'),

  // Auth
  login: (username, password) =>
    request('/api/auth/login', { method: 'POST', body: { username, password } }),
  logout: () =>
    request('/api/auth/logout', { method: 'POST' }),
  getSetupStatus: () =>
    request('/api/setup/status'),
  runSetup: (payload) =>
    request('/api/setup', { method: 'POST', body: payload }),
  getMe: () =>
    request('/api/auth/me'),
  updateMyColor: (color) =>
    request('/api/users/me/color', { method: 'PATCH', body: { color } }),
  updateMyPassword: (current_password, new_password) =>
    request('/api/users/me/password', {
      method: 'PATCH',
      body: { current_password, new_password },
    }),

  // Boards (list: everyone; create / rename / archive: administrators)
  listBoards: () => request('/api/boards'),
  createBoard: (name) => request('/api/boards', { method: 'POST', body: { name } }),
  renameBoard: (boardId, name) =>
    request(`/api/boards/${encodeURIComponent(boardId)}`, { method: 'PATCH', body: { name } }),
  setBoardArchived: (boardId, archived) =>
    request(`/api/boards/${encodeURIComponent(boardId)}/${archived ? 'archive' : 'unarchive'}`, {
      method: 'POST',
    }),

  // Board & Tasks (send X-Board-Rev on board mutations for optimistic concurrency)
  getBoard: ({ includeArchived = false } = {}) =>
    request(includeArchived ? '/api/board?include_archived=true' : '/api/board'),
  createTask: (payload) =>
    request('/api/tasks', { method: 'POST', body: payload, sendRev: true }),
  updateTask: (taskId, payload) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: payload,
      sendRev: true,
    }),
  changeTaskHierarchy: (taskId, payload) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/hierarchy`, {
      method: 'PUT',
      body: payload,
      sendRev: true,
    }),
  moveTask: (payload) =>
    request('/api/board/tasks/move', { method: 'PUT', body: payload, sendRev: true }),
  reorderTask: (payload) =>
    request('/api/board/tasks/reorder', { method: 'PUT', body: payload, sendRev: true }),
  archiveTask: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/archive`, {
      method: 'POST',
      sendRev: true,
    }),
  unarchiveTask: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}/unarchive`, {
      method: 'POST',
      sendRev: true,
    }),
  listArchivedTasks: () => request('/api/tasks/archived'),
  deleteTask: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
      sendRev: true,
    }),
  // Removes a custom field from the board and its value from every task.
  deleteBoardField: (fieldId) =>
    request(`/api/fields/${encodeURIComponent(fieldId)}`, {
      method: 'DELETE',
      sendRev: true,
    }),
  bulkUpdateTasks: (payload) =>
    request('/api/tasks/bulk/update', { method: 'POST', body: payload, sendRev: true }),
  bulkArchiveTasks: (taskIds) =>
    request('/api/tasks/bulk/archive', {
      method: 'POST',
      body: { task_ids: taskIds },
      sendRev: true,
    }),
  createDependency: (payload) =>
    request('/api/dependencies', { method: 'POST', body: payload, sendRev: true }),
  updateDependency: (id, payload) =>
    request(`/api/dependencies/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: payload,
      sendRev: true,
    }),
  deleteDependency: (id) =>
    request(`/api/dependencies/${encodeURIComponent(id)}`, { method: 'DELETE', sendRev: true }),
  shiftDependents: () =>
    request('/api/dependencies/shift', { method: 'POST', sendRev: true }),
  repairBoard: () =>
    request('/api/board/repair', { method: 'POST', sendRev: true }),
  // Undo / redo: put the active tasks back to a list this browser saw earlier
  restoreBoardState: ({ tasks, expectedRev, direction }) =>
    request('/api/board/state', {
      method: 'PUT',
      body: { tasks, expected_rev: expectedRev, direction },
    }),

  // Snapshots & Restore
  listSnapshots: () => request('/api/snapshots'),
  createSnapshot: (memo) =>
    request('/api/snapshots', { method: 'POST', body: { memo } }),
  getSnapshot: (snapshotId) =>
    request(`/api/snapshots/${encodeURIComponent(snapshotId)}`),
  getSnapshotByDate: (dateStr) =>
    request(`/api/snapshots/by-date?date=${encodeURIComponent(dateStr)}`),
  restoreSnapshot: (snapshotId) =>
    request(`/api/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
      method: 'POST',
      sendRev: true,
    }),
  restoreSnapshotTask: (snapshotId, taskId) =>
    request(
      `/api/snapshots/${encodeURIComponent(snapshotId)}/restore-task/${encodeURIComponent(taskId)}`,
      { method: 'POST', sendRev: true }
    ),

  // Users (Admin)
  listUsers: () => request('/api/users'),
  createUser: (payload) =>
    request('/api/users', { method: 'POST', body: payload }),
  updateUser: (userId, payload) =>
    request(`/api/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteUser: (userId) =>
    request(`/api/users/${encodeURIComponent(userId)}`, { method: 'DELETE' }),

  // Task Types (Admin)
  listTaskTypes: () => request('/api/task-types'),
  createTaskType: (payload) =>
    request('/api/task-types', { method: 'POST', body: payload }),
  updateTaskType: (typeId, payload) =>
    request(`/api/task-types/${encodeURIComponent(typeId)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteTaskType: (typeId) =>
    request(`/api/task-types/${encodeURIComponent(typeId)}`, { method: 'DELETE' }),

  // Tasks from a CSV file; dryRun only checks the file against the board and reports back.
  importTasksCsv: (file, { dryRun = false } = {}) => {
    const fd = new FormData();
    fd.append('file', file);
    if (dryRun) fd.append('dry_run', '1');
    // A dry run only reads: it is not tied to the revision this page last saw.
    return request('/api/tasks/import-csv', { method: 'POST', body: fd, sendRev: !dryRun });
  },

  // Holidays (Structured + CSV + Google Sync)
  getHolidays: () => request('/api/holidays'),
  saveHolidaysStructured: (statutory, company, syncConfig, workWeek) => {
    const body = { statutory, company };
    if (syncConfig !== undefined) body.sync_config = syncConfig;
    if (workWeek !== undefined && workWeek !== null) body.work_week = workWeek;
    return request('/api/holidays', { method: 'PUT', body });
  },
  // days: worked weekdays, 0 = Monday ... 6 = Sunday
  saveWorkWeek: (days) => request('/api/holidays', { method: 'PUT', body: { work_week: days } }),
  saveHolidays: (holidays) =>
    request('/api/holidays', { method: 'PUT', body: { holidays } }),
  importHolidaysCsv: (file, target = 'statutory') => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('target', target);
    return request('/api/holidays/import-csv', { method: 'POST', body: fd });
  },
  // payload: { extra_observances, ical_preset, ical_url, public_categories } (all optional)
  syncHolidays: (payload = {}) =>
    request('/api/holidays/sync', { method: 'POST', body: payload }),

  // Recurring Cron Rules
  listRecurring: () => request('/api/recurring'),
  previewRecurring: (payload) =>
    request('/api/recurring/preview', { method: 'POST', body: payload }),
  createRecurring: (payload) =>
    request('/api/recurring', { method: 'POST', body: payload }),
  updateRecurring: (ruleId, payload) =>
    request(`/api/recurring/${encodeURIComponent(ruleId)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteRecurring: (ruleId, archiveFuture = false) =>
    request(
      `/api/recurring/${encodeURIComponent(ruleId)}?archive_future=${archiveFuture ? 'true' : 'false'}`,
      { method: 'DELETE' }
    ),
  materializeRecurring: () =>
    request('/api/recurring/materialize', { method: 'POST' }),

  // Parent-Child Templates
  listTemplates: () => request('/api/templates'),
  createTemplate: (payload) =>
    request('/api/templates', { method: 'POST', body: payload }),
  createTemplateFromGroup: (groupId, name = null) =>
    request(`/api/templates/from-group/${encodeURIComponent(groupId)}`, {
      method: 'POST',
      body: name ? { name } : {},
    }),
  updateTemplate: (templateId, payload) =>
    request(`/api/templates/${encodeURIComponent(templateId)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteTemplate: (templateId) =>
    request(`/api/templates/${encodeURIComponent(templateId)}`, {
      method: 'DELETE',
    }),
  applyTemplate: (templateId, payload = {}) =>
    request(`/api/templates/${encodeURIComponent(templateId)}/apply`, {
      method: 'POST',
      body: payload,
      sendRev: true,
    }),

  // Notifications / Reminders (Admin)
  listNotificationPlugins: () => request('/api/notifications/plugins'),
  listNotificationChannels: () => request('/api/notifications/channels'),
  createNotificationChannel: (payload) =>
    request('/api/notifications/channels', { method: 'POST', body: payload }),
  // Read-only sharing. The board of a share link is read with the token alone (no session).
  getSharedBoard: (token) => request(`/api/share/${encodeURIComponent(token)}/board`),
  listShareLinks: () => request('/api/share-links'),
  createShareLink: (payload) => request('/api/share-links', { method: 'POST', body: payload }),
  revokeShareLink: (linkId) =>
    request(`/api/share-links/${encodeURIComponent(linkId)}`, { method: 'DELETE' }),
  deleteNotificationChannel: (channelId) =>
    request(`/api/notifications/channels/${encodeURIComponent(channelId)}`, { method: 'DELETE' }),
  updateNotificationChannel: (channelId, payload) =>
    request(`/api/notifications/channels/${encodeURIComponent(channelId)}`, {
      method: 'PUT',
      body: payload,
    }),
  previewNotification: (channelId, payload = {}) =>
    request(`/api/notifications/channels/${encodeURIComponent(channelId)}/preview`, {
      method: 'POST',
      body: payload,
    }),
  testNotification: (channelId, payload = {}) =>
    request(`/api/notifications/channels/${encodeURIComponent(channelId)}/test`, {
      method: 'POST',
      body: payload,
    }),
  runNotificationsNow: () =>
    request('/api/notifications/run', { method: 'POST' }),
  listNotificationLogs: () => request('/api/notifications/logs'),

  // Backup & Restore (Admin)
  listBackups: () => request('/api/backup/list'),
  runBackupNow: () => request('/api/backup/run', { method: 'POST' }),
  restoreDb: (file) => {
    const fd = new FormData();
    fd.append('file', file);
    return request('/api/backup/restore/db', { method: 'POST', body: fd });
  },
  restoreJson: (file) => {
    const fd = new FormData();
    fd.append('file', file);
    return request('/api/backup/restore/json', { method: 'POST', body: fd });
  },
  backupDbUrl: () => '/api/backup/db',
  backupJsonUrl: () => '/api/backup/json',
  backupFileUrl: (filename) => `/api/backup/files/${encodeURIComponent(filename)}`,

  // Audit Logs (Admin)
  listAuditLogs: (limit = 100) =>
    request(`/api/admin/audit-logs?limit=${encodeURIComponent(limit)}`),
};
