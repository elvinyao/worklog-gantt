// Application state orchestration, auth lifecycle, history snapshot mode,
// bilingual/theme switching, quick-add bar, and Gantt coordination.

import { api } from './api.js';
import { GanttView } from './gantt.js';
import {
  getLang,
  getStatusInfo,
  getTypeName,
  setLang,
  t,
  translateError,
} from './i18n.js';
import {
  closeAllModals,
  hasOpenModal,
  openAdminModal,
  openConfirmModal,
  openPasswordModal,
  openTaskModal,
} from './modals.js';

const THEME_STORAGE_KEY = 'wbs_theme';

const state = {
  user: null,
  board: {
    tasks: [],
    users: [],
    task_types: [],
    holidays: [],
    timezone: 'Asia/Tokyo',
  },
  snapshots: [],
  activeSnapshot: null, // null = live editing; object = read-only snapshot with payload
  selectedTaskId: null,
  legendFilter: null, // null | { kind: 'type', id: number } | { kind: 'status', value: string }
  hideWeekends: true,
  hideHolidays: true,
};

let gantt = null;
const pendingStatusUpdates = new Set();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function $(id) {
  return document.getElementById(id);
}

function isAdmin() {
  return state.user?.role === 'admin';
}

function canEditBoard() {
  return isAdmin() && state.activeSnapshot === null;
}

function getEffectiveBoard() {
  if (state.activeSnapshot?.payload) {
    return {
      tasks: state.activeSnapshot.payload.tasks || [],
      users: state.activeSnapshot.payload.users || [],
      task_types: state.activeSnapshot.payload.task_types || [],
      holidays: state.activeSnapshot.payload.holidays || [],
      timezone: state.board.timezone || 'Asia/Tokyo',
    };
  }
  return state.board;
}

function formatVersion(version, id) {
  const raw = version !== undefined && version !== null ? String(version) : String(id ?? '');
  return raw.startsWith('v') ? raw : `v${raw}`;
}

function formatTimestamp(ts, fallbackDate) {
  if (!ts) return fallbackDate || '';
  return String(ts).replace('T', ' ').slice(0, 16);
}

function showToast(message, type = 'info') {
  const root = $('toast-root');
  if (!root) return;
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  toast.addEventListener('click', () => toast.remove());
  root.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 220);
  }, 4200);
}

function handleApiError(err, fallbackShowToast = true) {
  if (err?.status === 401) {
    enterLoginScreen();
    return;
  }
  if (fallbackShowToast) {
    showToast(translateError(err), 'error');
  }
}

// ---------------------------------------------------------------------------
// Theme & Language
// ---------------------------------------------------------------------------
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore
  }
  document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
    const isDark = theme === 'dark';
    btn.textContent = isDark ? '☀' : '☾';
    btn.title = t('themeToggle');
    btn.setAttribute('aria-label', t('themeToggle'));
  });
}

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    // ignore
  }
  if (saved === 'dark' || saved === 'light') {
    applyTheme(saved);
  } else {
    const prefersDark =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(prefersDark ? 'dark' : 'light');
  }
}

function toggleTheme() {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}

function applyI18nToStaticDom() {
  const lang = getLang();
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'ja';
  document.title = t('appTitle');

  document.querySelectorAll('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = t(node.dataset.i18nPlaceholder);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((node) => {
    node.title = t(node.dataset.i18nTitle);
  });
  document.querySelectorAll('[data-i18n-aria-label]').forEach((node) => {
    node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
  });

  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.lang === lang);
  });

  // Update theme toggle tooltips
  const curTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(curTheme);
}

function switchLanguage(lang) {
  setLang(lang);
  applyI18nToStaticDom();
  if (state.user) {
    renderHeader();
    renderSnapshotControls();
    renderQuickAddControls();
    renderSnapshotBanner();
    renderLegend();
    syncGanttData();
  }
}

// ---------------------------------------------------------------------------
// Screen Switching & Initial Data Load
// ---------------------------------------------------------------------------
function enterLoginScreen() {
  closeAllModals();
  state.user = null;
  state.activeSnapshot = null;
  state.selectedTaskId = null;
  state.legendFilter = null;
  $('app-shell').hidden = true;
  $('login-screen').hidden = false;
  $('login-error').hidden = true;
  $('login-password').value = '';
  $('login-username').focus();
}

async function enterAppShell(user) {
  state.user = user;
  state.activeSnapshot = null;
  state.selectedTaskId = null;
  state.legendFilter = null;
  $('login-screen').hidden = true;
  $('app-shell').hidden = false;

  renderHeader();
  await loadBoardAndSnapshots({ fitToToday: true });
}

async function loadBoardAndSnapshots({ fitToToday = false } = {}) {
  try {
    const [boardRes, snapRes] = await Promise.all([
      api.getBoard(),
      api.listSnapshots(),
    ]);
    state.board = {
      tasks: boardRes.tasks || [],
      users: boardRes.users || [],
      task_types: boardRes.task_types || [],
      holidays: boardRes.holidays || [],
      timezone: boardRes.timezone || 'Asia/Tokyo',
    };
    state.snapshots = snapRes.snapshots || [];

    // Refresh current user display/color from live users list if present
    const freshMe = state.board.users.find((u) => u.id === state.user?.id);
    if (freshMe) {
      state.user = { ...state.user, ...freshMe };
    }

    // Clear selection if selected task no longer exists
    if (
      state.selectedTaskId &&
      !getEffectiveBoard().tasks.some((item) => item.id === state.selectedTaskId)
    ) {
      state.selectedTaskId = null;
    }

    renderAll();
    if (fitToToday) {
      requestAnimationFrame(() => gantt.fitToday());
    }
  } catch (err) {
    handleApiError(err);
  }
}

async function refreshAfterRestore() {
  try {
    const meRes = await api.getMe();
    state.user = meRes.user;
    state.activeSnapshot = null;
    state.selectedTaskId = null;
    $('inp-snapshot-date').value = '';
    await loadBoardAndSnapshots({ fitToToday: true });
  } catch (err) {
    if (err?.status === 401) {
      enterLoginScreen();
    } else {
      handleApiError(err);
    }
  }
}

// ---------------------------------------------------------------------------
// UI Rendering
// ---------------------------------------------------------------------------
function renderAll() {
  renderHeader();
  renderSnapshotControls();
  renderQuickAddControls();
  renderSnapshotBanner();
  renderLegend();
  syncGanttData();
}

function renderHeader() {
  if (!state.user) return;
  $('hdr-user-name').textContent = state.user.display_name || state.user.username;

  const colorInput = $('hdr-my-color');
  colorInput.value = state.user.color || '#0e9bd8';
  colorInput.title = t('myColorTooltip');

  $('btn-admin').hidden = !isAdmin();
}

function renderSnapshotControls() {
  const sel = $('sel-snapshot');
  const currentVal = state.activeSnapshot ? String(state.activeSnapshot.id) : '';
  sel.innerHTML = '';

  const latestOpt = document.createElement('option');
  latestOpt.value = '';
  latestOpt.textContent = t('latestEditing');
  sel.appendChild(latestOpt);

  for (const s of state.snapshots) {
    const opt = document.createElement('option');
    opt.value = String(s.id);
    const v = formatVersion(s.version, s.id);
    const ts = formatTimestamp(s.created_at, s.snapshot_date);
    const memo = s.memo ? ` ${s.memo}` : '';
    opt.textContent = `${v} ${ts}${memo}`;
    sel.appendChild(opt);
  }
  sel.value = currentVal;

  const pushGroup = $('push-group');
  pushGroup.hidden = !isAdmin();
  const pushDisabled = !canEditBoard();
  $('inp-push-memo').disabled = pushDisabled;
  $('btn-push').disabled = pushDisabled;
}

function renderSnapshotBanner() {
  const banner = $('snapshot-banner');
  const snap = state.activeSnapshot;
  if (!snap) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  const v = formatVersion(snap.version, snap.id);
  const ts = formatTimestamp(snap.created_at, snap.snapshot_date);
  const parts = [v, ts];
  if (snap.memo) parts.push(snap.memo);
  if (snap.created_by_name) parts.push(snap.created_by_name);
  $('snapshot-banner-text').textContent = parts.join(' · ');
}

function renderQuickAddControls() {
  const bar = $('quick-add-bar');
  bar.hidden = !isAdmin();
  if (!isAdmin()) return;

  const editable = canEditBoard();
  bar.classList.toggle('is-disabled', !editable);

  const board = state.board;
  const targetSel = $('qa-target');
  const prevTarget = targetSel.value || 'temp';
  targetSel.innerHTML = '';

  const optTemp = document.createElement('option');
  optTemp.value = 'temp';
  optTemp.textContent = t('targetTemp');
  targetSel.appendChild(optTemp);

  const optGroup = document.createElement('option');
  optGroup.value = 'group';
  optGroup.textContent = t('targetNewGroup');
  targetSel.appendChild(optGroup);

  const groups = (board.tasks || [])
    .filter((item) => item.kind === 'group')
    .sort((a, b) => a.row_index - b.row_index || a.start_date.localeCompare(b.start_date));

  for (const g of groups) {
    const opt = document.createElement('option');
    opt.value = `child:${g.id}`;
    opt.textContent = t('targetChildOf', { name: g.name });
    targetSel.appendChild(opt);
  }

  if ([...targetSel.options].some((o) => o.value === prevTarget)) {
    targetSel.value = prevTarget;
  } else {
    targetSel.value = 'temp';
  }

  // Task Types select
  const typeSel = $('qa-type');
  const prevType = typeSel.value;
  typeSel.innerHTML = '';
  for (const tp of board.task_types || []) {
    const opt = document.createElement('option');
    opt.value = String(tp.id);
    opt.textContent = getTypeName(tp);
    typeSel.appendChild(opt);
  }
  if (prevType && [...typeSel.options].some((o) => o.value === prevType)) {
    typeSel.value = prevType;
  }

  // Owner select
  const ownerSel = $('qa-owner');
  const prevOwner = ownerSel.value;
  ownerSel.innerHTML = '';
  for (const u of board.users || []) {
    const opt = document.createElement('option');
    opt.value = String(u.id);
    opt.textContent = u.display_name || u.username;
    ownerSel.appendChild(opt);
  }
  if (prevOwner && [...ownerSel.options].some((o) => o.value === prevOwner)) {
    ownerSel.value = prevOwner;
  } else if (state.user) {
    ownerSel.value = String(state.user.id);
  }

  const isNewGroup = targetSel.value === 'group';
  $('qa-name').disabled = !editable;
  targetSel.disabled = !editable;
  typeSel.disabled = !editable || isNewGroup;
  $('qa-days').disabled = !editable;
  ownerSel.disabled = !editable;
  $('btn-qa-add').disabled = !editable;

  updateSelectionButtons();
}

function updateSelectionButtons() {
  const hasSelection = Boolean(state.selectedTaskId);
  const editable = canEditBoard();
  const editBtn = $('btn-qa-edit');
  const delBtn = $('btn-qa-delete');
  if (editBtn) editBtn.disabled = !hasSelection;
  if (delBtn) delBtn.disabled = !hasSelection || !editable;
}

function syncQuickAddTargetForSelection(taskId) {
  if (!isAdmin()) return;
  const targetSel = $('qa-target');
  const typeSel = $('qa-type');
  if (!targetSel) return;

  let desired = 'temp';
  if (taskId) {
    const task = (state.board.tasks || []).find((item) => item.id === taskId);
    if (task) {
      if (task.kind === 'group') {
        desired = `child:${task.id}`;
      } else if (task.parent_id) {
        desired = `child:${task.parent_id}`;
      } else {
        desired = 'temp';
      }
    }
  }

  if ([...targetSel.options].some((o) => o.value === desired)) {
    targetSel.value = desired;
  } else {
    targetSel.value = 'temp';
  }
  if (typeSel) {
    typeSel.disabled = !canEditBoard() || targetSel.value === 'group';
  }
}

function toggleLegendFilter(nextFilter) {
  const cur = state.legendFilter;
  const same =
    cur &&
    cur.kind === nextFilter.kind &&
    (cur.kind === 'type' ? cur.id === nextFilter.id : cur.value === nextFilter.value);
  state.legendFilter = same ? null : nextFilter;
  renderLegend();
  gantt?.setLegendFilter(state.legendFilter);
}

function renderLegend() {
  const bar = $('legend-bar');
  bar.innerHTML = '';

  const board = getEffectiveBoard();
  // Drop stale type filter if type no longer exists on this board/snapshot
  if (
    state.legendFilter?.kind === 'type' &&
    !(board.task_types || []).some((tp) => tp.id === state.legendFilter.id)
  ) {
    state.legendFilter = null;
  }

  const typesWrap = document.createElement('div');
  typesWrap.className = 'legend-group';
  for (const tp of board.task_types || []) {
    const isActive =
      state.legendFilter?.kind === 'type' && state.legendFilter.id === tp.id;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `legend-item legend-filter-btn${isActive ? ' is-active' : ''}`;
    chip.setAttribute('aria-pressed', String(isActive));
    chip.title = t('filterTooltip');
    const sw = document.createElement('span');
    sw.className = 'legend-swatch';
    sw.style.backgroundColor = tp.color || '#94a3b8';
    chip.append(sw, document.createTextNode(getTypeName(tp)));
    chip.addEventListener('click', () =>
      toggleLegendFilter({ kind: 'type', id: tp.id })
    );
    typesWrap.appendChild(chip);
  }

  const statusWrap = document.createElement('div');
  statusWrap.className = 'legend-group';
  for (const stKey of ['todo', 'in_progress', 'done']) {
    const info = getStatusInfo(stKey);
    const isActive =
      state.legendFilter?.kind === 'status' && state.legendFilter.value === stKey;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `legend-item legend-filter-btn${isActive ? ' is-active' : ''}`;
    chip.setAttribute('aria-pressed', String(isActive));
    chip.title = t('filterTooltip');
    const ic = document.createElement('span');
    ic.className = `status-icon status-${info.key}`;
    ic.textContent = info.icon;
    chip.append(ic, document.createTextNode(info.label));
    chip.addEventListener('click', () =>
      toggleLegendFilter({ kind: 'status', value: stKey })
    );
    statusWrap.appendChild(chip);
  }

  bar.append(typesWrap, statusWrap);
}

function syncGanttData() {
  if (!gantt) return;
  gantt.setData(getEffectiveBoard(), {
    canEdit: canEditBoard(),
    selectedTaskId: state.selectedTaskId,
    hideWeekends: state.hideWeekends,
    hideHolidays: state.hideHolidays,
    legendFilter: state.legendFilter,
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
function openDetailForTask(taskId) {
  const board = getEffectiveBoard();
  const task = board.tasks.find((item) => item.id === taskId);
  if (!task) return;

  openTaskModal({
    task,
    board,
    canEdit: canEditBoard(),
    onSaved: (updatedTasks) => {
      state.board.tasks = updatedTasks;
      renderQuickAddControls();
      syncGanttData();
    },
    onDeleted: (updatedTasks) => {
      state.board.tasks = updatedTasks;
      state.selectedTaskId = null;
      renderQuickAddControls();
      syncQuickAddTargetForSelection(null);
      syncGanttData();
    },
    onToast: showToast,
  });
}

async function handleDeleteSelected() {
  if (!canEditBoard() || !state.selectedTaskId) return;
  const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
  if (!task) return;

  const kids =
    task.kind === 'group'
      ? state.board.tasks.filter((item) => item.parent_id === task.id)
      : [];

  const msg =
    task.kind === 'group' && kids.length > 0
      ? t('confirmDeleteGroup', { name: task.name, count: kids.length })
      : t('confirmDeleteTask', { name: task.name });

  const ok = await openConfirmModal({ message: msg, danger: true });
  if (!ok) return;

  try {
    const res = await api.deleteTask(task.id);
    state.board.tasks = res.tasks;
    state.selectedTaskId = null;
    renderQuickAddControls();
    syncQuickAddTargetForSelection(null);
    syncGanttData();
    showToast(t('taskDeleted'), 'success');
  } catch (err) {
    handleApiError(err);
  }
}

async function handleCycleStatus(taskId, nextStatus) {
  if (!canEditBoard() || pendingStatusUpdates.has(taskId)) return;
  const target = state.board.tasks.find((item) => item.id === taskId);
  if (!target) return;

  pendingStatusUpdates.add(taskId);
  const prevStatus = target.status;
  target.status = nextStatus;
  syncGanttData();

  try {
    const res = await api.updateTask(taskId, { status: nextStatus });
    state.board.tasks = res.tasks;
    syncGanttData();
  } catch (err) {
    target.status = prevStatus;
    syncGanttData();
    handleApiError(err);
  } finally {
    pendingStatusUpdates.delete(taskId);
  }
}

async function handleCommitMove(movePayload, origTasks) {
  try {
    const res = await api.moveTask(movePayload);
    state.board.tasks = res.tasks;
    renderQuickAddControls();
    syncGanttData();
  } catch (err) {
    // Revert to authoritative pre-drag tasks
    state.board.tasks = origTasks;
    syncGanttData();
    handleApiError(err);
  }
}

async function enterSnapshotById(snapshotId) {
  if (!snapshotId) {
    exitSnapshotMode();
    return;
  }
  try {
    const res = await api.getSnapshot(snapshotId);
    state.activeSnapshot = res.snapshot;
    state.selectedTaskId = null;
    $('inp-snapshot-date').value = res.snapshot?.snapshot_date || '';
    renderAll();
  } catch (err) {
    $('sel-snapshot').value = state.activeSnapshot ? String(state.activeSnapshot.id) : '';
    handleApiError(err);
  }
}

async function enterSnapshotByDate(dateStr) {
  if (!dateStr) return;
  try {
    const res = await api.getSnapshotByDate(dateStr);
    state.activeSnapshot = res.snapshot;
    state.selectedTaskId = null;
    renderAll();
  } catch (err) {
    handleApiError(err);
  }
}

function exitSnapshotMode() {
  state.activeSnapshot = null;
  state.selectedTaskId = null;
  $('inp-snapshot-date').value = '';
  renderAll();
}

// ---------------------------------------------------------------------------
// DOM Event Wiring
// ---------------------------------------------------------------------------
function bindEvents() {
  // Language & Theme buttons (shared between Login and App header)
  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchLanguage(btn.dataset.lang));
  });
  document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', toggleTheme);
  });

  // Login Form
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('login-error');
    errBox.hidden = true;

    const username = $('login-username').value.trim();
    const password = $('login-password').value;
    const submitBtn = $('login-submit');
    submitBtn.disabled = true;
    submitBtn.textContent = t('loggingIn');

    try {
      const res = await api.login(username, password);
      await enterAppShell(res.user);
    } catch (err) {
      errBox.textContent = translateError(err);
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = t('loginBtn');
    }
  });

  // Logout
  $('btn-logout').addEventListener('click', async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    enterLoginScreen();
  });

  // Own color picker (available to ALL logged-in users)
  $('hdr-my-color').addEventListener('change', async (e) => {
    const newColor = e.target.value;
    try {
      const res = await api.updateMyColor(newColor);
      state.user = res.user;
      const idx = state.board.users.findIndex((u) => u.id === res.user.id);
      if (idx !== -1) {
        state.board.users[idx] = { ...state.board.users[idx], color: res.user.color };
      }
      syncGanttData();
      showToast(t('colorUpdated'), 'success');
    } catch (err) {
      $('hdr-my-color').value = state.user?.color || '#0e9bd8';
      handleApiError(err);
    }
  });

  // Own Password Modal
  $('btn-my-password').addEventListener('click', () => {
    openPasswordModal({ onToast: showToast });
  });

  // Admin Settings Modal
  $('btn-admin').addEventListener('click', () => {
    if (!isAdmin()) return;
    openAdminModal({
      currentUser: state.user,
      onBoardChanged: () => loadBoardAndSnapshots({ fitToToday: false }),
      onRestored: () => refreshAfterRestore(),
      onToast: showToast,
    });
  });

  // Display filter checkboxes
  $('chk-hide-weekends').addEventListener('change', (e) => {
    state.hideWeekends = e.target.checked;
    gantt.setFilters({ hideWeekends: state.hideWeekends });
  });
  $('chk-hide-holidays').addEventListener('change', (e) => {
    state.hideHolidays = e.target.checked;
    gantt.setFilters({ hideHolidays: state.hideHolidays });
  });

  // Timeline navigation & zoom
  $('btn-nav-m3').addEventListener('click', () => gantt.shiftViewportMonths(-3));
  $('btn-nav-m1').addEventListener('click', () => gantt.shiftViewportMonths(-1));
  $('btn-nav-today').addEventListener('click', () => gantt.fitToday());
  $('btn-nav-p1').addEventListener('click', () => gantt.shiftViewportMonths(1));
  $('btn-nav-p3').addEventListener('click', () => gantt.shiftViewportMonths(3));
  $('btn-zoom-out').addEventListener('click', () => gantt.zoom(-1));
  $('btn-zoom-in').addEventListener('click', () => gantt.zoom(1));

  // History snapshot selection & date picker
  $('sel-snapshot').addEventListener('change', (e) => {
    enterSnapshotById(e.target.value);
  });
  $('inp-snapshot-date').addEventListener('change', (e) => {
    if (e.target.value) {
      enterSnapshotByDate(e.target.value);
    }
  });
  $('btn-back-latest').addEventListener('click', exitSnapshotMode);

  // Push Snapshot
  $('btn-push').addEventListener('click', async () => {
    if (!canEditBoard()) return;
    const memoIn = $('inp-push-memo');
    const pushBtn = $('btn-push');
    pushBtn.disabled = true;
    try {
      const res = await api.createSnapshot(memoIn.value.trim());
      memoIn.value = '';
      const snapRes = await api.listSnapshots();
      state.snapshots = snapRes.snapshots || [];
      renderSnapshotControls();
      const v = formatVersion(res.snapshot?.version, res.snapshot?.id);
      showToast(t('pushSuccess', { version: v.replace(/^v/, '') }), 'success');
    } catch (err) {
      handleApiError(err);
    } finally {
      pushBtn.disabled = !canEditBoard();
    }
  });
  $('inp-push-memo').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('btn-push').click();
    }
  });

  // Quick-add bar interactions
  $('qa-target').addEventListener('change', () => {
    const isNewGroup = $('qa-target').value === 'group';
    $('qa-type').disabled = !canEditBoard() || isNewGroup;
  });

  $('quick-add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!canEditBoard()) return;

    const name = $('qa-name').value.trim();
    if (!name) {
      showToast(t('nameRequired'), 'error');
      $('qa-name').focus();
      return;
    }

    const targetVal = $('qa-target').value;
    const duration = parseInt($('qa-days').value, 10);
    if (!Number.isInteger(duration) || duration < 1) {
      showToast(translateError({ error_code: 'INVALID_DURATION' }), 'error');
      return;
    }

    const ownerId = Number($('qa-owner').value);
    const payload = {
      name,
      owner_id: ownerId,
      duration_days: duration,
      status: 'todo',
      note: '',
    };

    let childParentId = null;
    if (targetVal === 'group') {
      payload.kind = 'group';
      payload.parent_id = null;
      payload.type_id = null;
    } else if (targetVal.startsWith('child:')) {
      childParentId = targetVal.slice('child:'.length);
      payload.kind = 'task';
      payload.parent_id = childParentId;
      payload.type_id = Number($('qa-type').value) || null;
    } else {
      payload.kind = 'task';
      payload.parent_id = null;
      payload.type_id = Number($('qa-type').value) || null;
    }

    const addBtn = $('btn-qa-add');
    addBtn.disabled = true;
    try {
      const res = await api.createTask(payload);
      $('qa-name').value = '';
      state.board.tasks = res.tasks;
      state.selectedTaskId = res.task?.id || null;
      if (childParentId) {
        gantt.expandGroup(childParentId);
      }
      renderQuickAddControls();
      syncQuickAddTargetForSelection(state.selectedTaskId);
      syncGanttData();
      if (state.selectedTaskId) {
        gantt.ensureTaskVisibleX(state.selectedTaskId);
      }
      if (childParentId) {
        $('qa-name').focus();
      }
      showToast(t('taskCreated'), 'success');
    } catch (err) {
      handleApiError(err);
    } finally {
      addBtn.disabled = !canEditBoard();
    }
  });

  $('btn-qa-edit').addEventListener('click', () => {
    if (state.selectedTaskId) {
      openDetailForTask(state.selectedTaskId);
    }
  });
  $('btn-qa-delete').addEventListener('click', handleDeleteSelected);

  // Global keyboard shortcuts (when no modal open & focus not in a form control)
  window.addEventListener('keydown', (e) => {
    if (!state.user || hasOpenModal()) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const tag = e.target?.tagName?.toLowerCase();
    if (
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      e.target?.isContentEditable
    ) {
      return;
    }

    if (e.key === 'Enter' && state.selectedTaskId && tag !== 'button' && tag !== 'a') {
      e.preventDefault();
      openDetailForTask(state.selectedTaskId);
    } else if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      state.selectedTaskId &&
      canEditBoard()
    ) {
      e.preventDefault();
      handleDeleteSelected();
    } else if (e.key === 'Escape') {
      if (state.legendFilter) {
        e.preventDefault();
        state.legendFilter = null;
        renderLegend();
        gantt?.setLegendFilter(null);
      } else if (state.selectedTaskId) {
        e.preventDefault();
        state.selectedTaskId = null;
        updateSelectionButtons();
        syncQuickAddTargetForSelection(null);
        gantt?.setSelectedTask(null);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function bootstrap() {
  initTheme();
  applyI18nToStaticDom();

  gantt = new GanttView(
    {
      workspace: $('WR'),
      ltHeadWrap: $('LT-head-wrap'),
      ltHead: $('LT-head'),
      ltBodyWrap: $('LT-body-wrap'),
      ltBody: $('LT'),
      splitter: $('WR-splitter'),
      headWrap: $('G-head-wrap'),
      gridHead: $('G-head'),
      viewport: $('W'),
      gridBody: $('G'),
      emptyState: $('gantt-empty'),
      dragDatePill: $('drag-date-pill'),
      dragNotice: $('drag-notice'),
    },
    {
      onSelect: (taskId) => {
        state.selectedTaskId = taskId;
        updateSelectionButtons();
        syncQuickAddTargetForSelection(taskId);
      },
      onOpenDetail: (taskId) => {
        state.selectedTaskId = taskId;
        updateSelectionButtons();
        syncQuickAddTargetForSelection(taskId);
        openDetailForTask(taskId);
      },
      onCommitMove: (movePayload, origTasks) => {
        handleCommitMove(movePayload, origTasks);
      },
      onCycleStatus: (taskId, nextStatus) => {
        handleCycleStatus(taskId, nextStatus);
      },
    }
  );

  bindEvents();

  try {
    const res = await api.getMe();
    await enterAppShell(res.user);
  } catch {
    enterLoginScreen();
  }
}

document.addEventListener('DOMContentLoaded', bootstrap);
