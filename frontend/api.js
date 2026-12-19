// Fetch API client wrapper matching the backend FastAPI contract

export class ApiError extends Error {
  constructor(status, errorCode, detail) {
    super(detail || errorCode || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.error_code = errorCode || null;
    this.detail = detail || null;
  }
}

async function request(path, options = {}) {
  const opts = {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: { ...(options.headers || {}) },
  };

  if (options.body !== undefined) {
    if (options.body instanceof FormData) {
      opts.body = options.body;
    } else {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(options.body);
    }
  }

  let res;
  try {
    res = await fetch(path, opts);
  } catch (err) {
    throw new ApiError(0, 'NETWORK_ERROR', err?.message || 'Network error');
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
    // Handle FastAPI standard detail string OR structured {detail, error_code} OR detail object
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
    throw new ApiError(res.status, errorCode, detail || res.statusText);
  }

  return data;
}

export const api = {
  // Auth
  login: (username, password) =>
    request('/api/auth/login', { method: 'POST', body: { username, password } }),
  logout: () =>
    request('/api/auth/logout', { method: 'POST' }),
  getMe: () =>
    request('/api/auth/me'),
  updateMyColor: (color) =>
    request('/api/users/me/color', { method: 'PATCH', body: { color } }),
  updateMyPassword: (current_password, new_password) =>
    request('/api/users/me/password', {
      method: 'PATCH',
      body: { current_password, new_password },
    }),

  // Board & Tasks
  getBoard: () => request('/api/board'),
  createTask: (payload) =>
    request('/api/tasks', { method: 'POST', body: payload }),
  updateTask: (taskId, payload) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: payload,
    }),
  moveTask: (payload) =>
    request('/api/board/tasks/move', { method: 'PUT', body: payload }),
  deleteTask: (taskId) =>
    request(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }),

  // Snapshots
  listSnapshots: () => request('/api/snapshots'),
  createSnapshot: (memo) =>
    request('/api/snapshots', { method: 'POST', body: { memo } }),
  getSnapshot: (snapshotId) =>
    request(`/api/snapshots/${encodeURIComponent(snapshotId)}`),
  getSnapshotByDate: (dateStr) =>
    request(`/api/snapshots/by-date?date=${encodeURIComponent(dateStr)}`),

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

  // Holidays
  getHolidays: () => request('/api/holidays'),
  saveHolidays: (holidays) =>
    request('/api/holidays', { method: 'PUT', body: { holidays } }),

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
};
