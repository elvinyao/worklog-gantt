// Application state orchestration, auth lifecycle, history snapshot mode,
// multi-scale view prefs, bilingual/theme switching, searchable quick-add combobox,
// arrow-key scheduling, and Gantt coordination.

import { api, getBoardId, setBoardId, setBoardObserver, setBoardRev } from './core/api.js';
import { parseShareToken } from './core/share.js';
import { findLateDependencies } from './core/dependencies.js';
import { baselineStorageKey, baselineStorageKeys } from './core/baseline.js';
import { createUndoHistory } from './core/undo_history.js';
import {
  applyReorderPreview,
  computeKeyboardMove,
  makeCalendarSet,
} from './core/calendar.js';
import {
  isMyOpenTasksFilter,
  normalizeLegendFilter,
  MAX_VIEW_NAME_LENGTH,
  MAX_BOARD_NAME_LENGTH,
  buildBoardSwitcherModel,
  computePrintShellHeight,
  parseBoardParam,
  buildViewQuery,
  findActiveSavedView,
  normalizeSavedViews,
  normalizeSearchQuery,
  resolveLayoutClass,
  removeSavedView,
  resolveTaskEditScope,
  toggleMyOpenTasksFilter,
  upsertSavedView,
  VIEW_QUERY_KEYS,
} from './core/gantt_helpers.js';
import {
  canMoveKanbanCard,
  kanbanMove,
  parseKanbanParam,
  urlDialogOrder,
  withKanbanParam,
} from './core/kanban.js';
import { GanttView } from './ui/gantt.js';
import {
  getLang,
  useBrowserLangIfUnset,
  getStatusInfo,
  getTypeName,
  setLang,
  getHtmlLang,
  t,
  translateError,
} from './core/i18n.js';
import {
  closeAllModals,
  hasOpenModal,
  openAdminModal,
  openConfirmModal,
  openPasswordModal,
  openPromptModal,
  openRecurringModal,
  openCsvImportModal,
  openKanbanModal,
  openReportModal,
  openTaskModal,
  openTemplatesModal,
} from './ui/modals.js';

const THEME_STORAGE_KEY = 'wbs_theme';
const UI_SCALE_STORAGE_KEY = 'wbs_ui_scale';
const VIEW_PREFS_STORAGE_KEY = 'wbs_view_prefs';
const VALID_UI_SCALES = new Set(['compact', 'standard', 'large']);

function loadViewPrefs() {
  try {
    const raw = localStorage.getItem(VIEW_PREFS_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return null;
}

const SAVED_VIEWS_STORAGE_KEY = 'wbs_saved_views';

// Saved views are per browser (like the display size), not shared with the team.
function loadSavedViews() {
  try {
    return normalizeSavedViews(JSON.parse(localStorage.getItem(SAVED_VIEWS_STORAGE_KEY) || '[]'));
  } catch {
    return [];
  }
}

function storeSavedViews(views) {
  try {
    localStorage.setItem(SAVED_VIEWS_STORAGE_KEY, JSON.stringify(normalizeSavedViews(views)));
  } catch {
    // ignore
  }
}

function saveViewPrefs(prefs) {
  try {
    localStorage.setItem(VIEW_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

const savedPrefs = loadViewPrefs();

const SHOW_LOAD_KEY = 'wbs_show_load';

function readShowLoad() {
  try {
    return localStorage.getItem(SHOW_LOAD_KEY) === '1';
  } catch {
    return false;
  }
}

const state = {
  user: null,
  // Set on a `/share/<token>` address: the board is read through the link, without an account.
  shareToken: parseShareToken(window.location.pathname),
  shareLoaded: false,
  multiSelected: [],
  showLoad: readShowLoad(),
  baseline: null,
  baselineBoardId: undefined,
  board: {
    tasks: [],
    dependencies: [],
    archived_tasks: [],
    archived_count: 0,
    users: [],
    task_types: [],
    board_fields: [],
    holidays: [],
    holiday_names: {},
    special_workdays: [],
    special_workday_names: {},
    conflicts: { out_of_bounds: [], overflowing_groups: [], overlaps: [] },
    board_rev: null,
    timezone: 'Asia/Tokyo',
    board: null, // { id, name, archived, is_default } of the board on screen
    boards: [], // boards this user can pick (administrators also get archived ones)
  },
  snapshots: [],
  activeSnapshot: null, // null = live editing; object = read-only snapshot with payload
  editMode: false, // default READ-ONLY after login; admin must manually toggle ON
  selectedTaskId: null,
  legendFilter: null, // null | { typeId: number|null, status: string|null, ownerId: number|null }
  showArchived: false,
  urlFiltersLoaded: false,
  urlTaskOpened: false,
  uiScale: 'standard',
  scale:
    savedPrefs?.scale && ['day', 'week', 'month', 'quarter'].includes(savedPrefs.scale)
      ? savedPrefs.scale
      : 'day',
  hasSavedDayWidth: Number.isFinite(savedPrefs?.dayWidth),
  hideWeekends:
    typeof savedPrefs?.hideWeekends === 'boolean' ? savedPrefs.hideWeekends : true,
  hideHolidays:
    typeof savedPrefs?.hideHolidays === 'boolean' ? savedPrefs.hideHolidays : true,
  // A6: Separate explicit manual choice from selection-derived suggestion
  chosenTarget: 'temp',
  suggestedTarget: null,
  // 2-click inline confirmations
  armedArchiveTaskId: null,
  armedRestoreSnapshotId: null,
};

let gantt = null;
let keyboardMovePending = false;

// Session undo / redo (administrators, edit mode, live board). api.js reports every board
// response to the history, so individual edit handlers do not have to.
const undoHistory = createUndoHistory();
let undoBusy = false;
setBoardObserver((event) => {
  // Any answer that carries the links is the newest list of them (archive, undo, restore ...).
  if (Array.isArray(event?.dependencies)) {
    state.board.dependencies = event.dependencies;
  }
  // Likewise the board's custom fields: a task save can add or rename one.
  if (Array.isArray(event?.boardFields)) {
    state.board.board_fields = event.boardFields;
  }
  undoHistory.observe(event);
  updateUndoButtons();
});

function updateUndoButtons() {
  const undoBtn = document.getElementById('btn-undo');
  const redoBtn = document.getElementById('btn-redo');
  if (!undoBtn || !redoBtn) return;
  undoBtn.hidden = !canEditBoard();
  redoBtn.hidden = !canEditBoard();
  const usable = canEditBoard() && !undoBusy;
  undoBtn.disabled = !(usable && undoHistory.canUndo());
  redoBtn.disabled = !(usable && undoHistory.canRedo());
}

async function runUndo(direction) {
  if (!canEditBoard() || undoBusy) return;
  const step = direction === 'redo' ? undoHistory.nextRedo() : undoHistory.nextUndo();
  if (!step) return;
  undoBusy = true;
  updateUndoButtons();
  try {
    const res = await api.restoreBoardState({ ...step, direction });
    undoHistory.applied(direction, res.tasks, res.board_rev);
    state.board.tasks = res.tasks;
    state.board.board_rev = res.board_rev;
    if (Number.isInteger(res.archived_count)) state.board.archived_count = res.archived_count;
    if (state.selectedTaskId && !res.tasks.some((x) => x.id === state.selectedTaskId)) {
      state.selectedTaskId = null;
      syncQuickAddTargetForSelection(null);
    }
    renderAll();
    updateSelectionButtons();
    showToast(t(direction === 'redo' ? 'redoDone' : 'undoDone'), 'info');
  } catch (err) {
    // Whatever went wrong, the saved states no longer line up with the server.
    undoHistory.invalidate();
    handleApiError(err);
  } finally {
    undoBusy = false;
    updateUndoButtons();
  }
}

// Combobox transient state
const combo = {
  open: false,
  options: [],
  filtered: [],
  highlightIdx: 0,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function $(id) {
  return document.getElementById(id);
}

function isAdmin() {
  return state.user?.role === 'admin';
}

// Phone widths get a read-only board: no dragging, quick add, archiving or undo.
// The task dialog still follows the edit switch, so status and progress can be updated there.
function isCompactViewport() {
  return resolveLayoutClass(window.innerWidth) === 'sm';
}

function canEditBoard() {
  return isAdmin() && state.editMode && state.activeSnapshot === null && !isCompactViewport();
}

// An archived board is kept for reading only; the edit switch stays off while it is on screen.
function isBoardArchived() {
  return state.board.board?.archived === true;
}

// CSV import adds tasks, so it follows the same limits as editing (but not the edit switch:
// it is also offered on an empty board before anyone turned editing on).
function canImportTasks() {
  return isAdmin() && state.activeSnapshot === null && !isBoardArchived() && !isCompactViewport();
}

// ---------------------------------------------------------------------------
// Boards: `?board=<id>` picks one; no parameter means the default board
// ---------------------------------------------------------------------------
function parseBoardIdFromUrl() {
  return parseBoardParam(new URLSearchParams(window.location.search).get('board'));
}

function syncBoardToUrl(board, { push = false } = {}) {
  const params = new URLSearchParams(window.location.search);
  if (board && !board.is_default) {
    params.set('board', String(board.id));
  } else {
    params.delete('board');
  }
  params.delete('task'); // a task link belongs to the board it was opened on
  params.delete('kanban'); // and so does a parent task's kanban
  const qs = params.toString();
  const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
  const curUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === curUrl) return;
  if (push) {
    window.history.pushState(null, '', nextUrl);
  } else {
    window.history.replaceState(null, '', nextUrl);
  }
}

// Leave everything that belongs to the board on screen, then load the other one.
async function switchBoard(boardId, { push = true, updateUrl = true } = {}) {
  closeAllModals({ silent: true });
  closeComboMenu(false);
  setBoardId(boardId);
  setBoardRev(null);
  undoHistory.invalidate();
  state.multiSelected = [];
  state.activeSnapshot = null;
  state.selectedTaskId = null;
  state.suggestedTarget = null;
  state.armedArchiveTaskId = null;
  state.armedRestoreSnapshotId = null;
  state.urlTaskOpened = true;
  $('inp-snapshot-date').value = '';
  if (updateUrl) {
    const target = state.board.boards.find((b) => b.id === boardId) || null;
    syncBoardToUrl(target, { push });
  }
  await loadBoardAndSnapshots({ fitToToday: true });
}

function renderBoardSwitcher() {
  const sel = $('sel-board');
  if (!sel) return;
  const boards = state.board.boards || [];
  const current = state.board.board;
  const model = buildBoardSwitcherModel(boards, current, { isAdmin: isAdmin() });
  sel.hidden = !model.visible;
  sel.replaceChildren();
  if (!model.visible) return;
  const addOpt = (parent, value, label) => {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    parent.appendChild(opt);
    return opt;
  };
  for (const b of model.active) addOpt(sel, `board:${b.id}`, b.name);
  if (model.archived.length) {
    const grp = document.createElement('optgroup');
    grp.label = t('boardArchivedGroup');
    for (const b of model.archived) addOpt(grp, `board:${b.id}`, b.name);
    sel.appendChild(grp);
  }
  if (model.actions.length) {
    const grp = document.createElement('optgroup');
    grp.label = '—';
    const labels = {
      new: t('boardNew'),
      rename: t('boardRename'),
      archive: t('boardArchive'),
      unarchive: t('boardUnarchive'),
    };
    for (const action of model.actions) addOpt(grp, `__${action}__`, labels[action]);
    sel.appendChild(grp);
  }
  sel.value = current ? `board:${current.id}` : '';
}

async function handleBoardSelectChange(value) {
  const current = state.board.board;
  if (value.startsWith('board:')) {
    const id = Number(value.slice(6));
    if (Number.isInteger(id) && id !== current?.id) await switchBoard(id);
    return;
  }
  // An action: the select goes back to the board on screen whatever happens next.
  renderBoardSwitcher();
  try {
    if (value === '__new__') {
      const name = await openPromptModal({ title: t('boardNameTitle'), maxLength: MAX_BOARD_NAME_LENGTH });
      if (!name) return;
      const res = await api.createBoard(name);
      state.board.boards = res.boards || state.board.boards;
      showToast(t('boardCreated', { name: res.board.name }), 'success');
      await switchBoard(res.board.id);
    } else if (value === '__rename__' && current) {
      const name = await openPromptModal({
        title: t('boardNameTitle'),
        value: current.name,
        maxLength: MAX_BOARD_NAME_LENGTH,
      });
      if (!name || name === current.name) return;
      const res = await api.renameBoard(current.id, name);
      state.board.boards = res.boards || state.board.boards;
      state.board.board = { ...current, ...res.board };
      showToast(t('boardRenamed', { name: res.board.name }), 'success');
      renderBoardSwitcher();
    } else if ((value === '__archive__' || value === '__unarchive__') && current) {
      const archive = value === '__archive__';
      if (archive) {
        const ok = await openConfirmModal({
          message: t('boardArchiveConfirm', { name: current.name }),
          danger: true,
        });
        if (!ok) return;
      }
      const res = await api.setBoardArchived(current.id, archive);
      state.board.boards = res.boards || state.board.boards;
      showToast(t(archive ? 'boardArchivedToast' : 'boardUnarchivedToast', { name: current.name }), 'info');
      await switchBoard(current.id, { updateUrl: false });
    }
  } catch (err) {
    handleApiError(err);
    renderBoardSwitcher();
  }
}

// Collapsible parts of the responsive shell: [toggle button id, container id, open class]
const SHELL_TOGGLES = [
  ['btn-header-menu', 'app-header', 'is-menu-open'],
  ['btn-tb-more', 'toolbar-main', 'is-more-open'],
  ['btn-qa-toggle', 'quick-add-bar', 'is-qa-open'],
  ['btn-legend-toggle', 'legend-bar', 'is-open'],
];

function setShellToggle(btnId, open) {
  const entry = SHELL_TOGGLES.find(([id]) => id === btnId);
  if (!entry) return;
  const [, hostId, cls] = entry;
  const btn = document.getElementById(btnId);
  const host = document.getElementById(hostId) || document.querySelector(`.${hostId}`);
  if (!btn || !host) return;
  host.classList.toggle(cls, open);
  btn.setAttribute('aria-expanded', String(open));
}

function initResponsiveShell() {
  for (const [btnId, hostId, cls] of SHELL_TOGGLES) {
    const btn = document.getElementById(btnId);
    const host = document.getElementById(hostId) || document.querySelector(`.${hostId}`);
    if (!btn || !host) continue;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = !host.classList.contains(cls);
      setShellToggle(btnId, open);
      if (open && btnId === 'btn-qa-toggle') document.getElementById('qa-name')?.focus();
    });
  }
  // The header menu and the quick-add popover float over the page: close them on an outside click or Escape.
  const floating = [
    ['btn-header-menu', 'header-actions'],
    ['btn-qa-toggle', 'quick-add-form'],
  ];
  document.addEventListener('click', (e) => {
    for (const [btnId, panelId] of floating) {
      const panel = document.getElementById(panelId);
      if (panel && !panel.contains(e.target) && !e.target.closest?.('.combo-menu, .anchored-popover')) {
        setShellToggle(btnId, false);
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || combo.open) return;
    for (const [btnId, panelId] of floating) {
      if (document.getElementById(btnId)?.getAttribute('aria-expanded') === 'true') {
        setShellToggle(btnId, false);
        if (document.getElementById(panelId)?.contains(document.activeElement)) {
          document.getElementById(btnId).focus();
        }
        e.stopPropagation();
      }
    }
  }, true);
  // Picking a header action closes the menu (the edit switch and colour picker keep it open).
  document.getElementById('header-actions')?.addEventListener('click', (e) => {
    if (e.target.closest('button')) setShellToggle('btn-header-menu', false);
  });
  // Printing: the chart normally scrolls inside a screen-high shell, which would print one
  // screenful. For the print layout the shell grows until every row fits (the browser then
  // paginates it) and the light theme is used; both are put back afterwards.
  let printRestore = null;
  window.addEventListener('beforeprint', () => {
    const shell = document.getElementById('app-shell');
    const viewport = document.getElementById('W');
    if (!shell || shell.hidden || !viewport || printRestore) return;
    const root = document.documentElement;
    printRestore = { theme: root.dataset.theme, scrollTop: viewport.scrollTop };
    shell.style.setProperty(
      '--print-shell-h',
      `${computePrintShellHeight(shell.offsetHeight, viewport.clientHeight, viewport.scrollHeight)}px`
    );
    root.dataset.theme = 'light';
    viewport.scrollTop = 0;
  });
  window.addEventListener('afterprint', () => {
    if (!printRestore) return;
    document.getElementById('app-shell')?.style.removeProperty('--print-shell-h');
    document.documentElement.dataset.theme = printRestore.theme;
    const viewport = document.getElementById('W');
    if (viewport) viewport.scrollTop = printRestore.scrollTop;
    printRestore = null;
  });
  // Crossing a breakpoint changes what may be edited and which toggles exist.
  let layout = resolveLayoutClass(window.innerWidth);
  window.addEventListener('resize', () => {
    const next = resolveLayoutClass(window.innerWidth);
    if (next === layout) return;
    layout = next;
    for (const [btnId] of SHELL_TOGGLES) setShellToggle(btnId, false);
    if (state.user) {
      renderAll();
      updateSelectionButtons();
    }
  });
}

function getEffectiveBoard() {
  if (state.activeSnapshot?.payload) {
    return {
      tasks: state.activeSnapshot.payload.tasks || [],
      dependencies: state.activeSnapshot.payload.dependencies || [],
      archived_tasks: [],
      archived_count: 0,
      users: state.activeSnapshot.payload.users || [],
      task_types: state.activeSnapshot.payload.task_types || [],
      board_fields: [],
      holidays: state.activeSnapshot.payload.holidays || [],
      holiday_names: state.activeSnapshot.payload.holiday_names || {},
      special_workdays: state.activeSnapshot.payload.special_workdays || [],
      work_week: state.activeSnapshot.payload.work_week || null,
      special_workday_names:
        state.activeSnapshot.payload.special_workday_names || {},
      conflicts: { out_of_bounds: [], overflowing_groups: [], overlaps: [] },
      timezone: state.board.timezone || 'Asia/Tokyo',
    };
  }
  return state.board;
}

function formatVersion(version, id) {
  const raw =
    version !== undefined && version !== null ? String(version) : String(id ?? '');
  return raw.startsWith('v') ? raw : `v${raw}`;
}

function formatTimestamp(ts, fallbackDate) {
  if (!ts) return fallbackDate || '';
  return String(ts).replace('T', ' ').slice(0, 16);
}

function showToast(message, type = 'info', actions = null) {
  const root = $('toast-root');
  if (!root) return;
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const msgSpan = document.createElement('span');
  msgSpan.className = 'toast-msg';
  msgSpan.textContent = message;
  toast.appendChild(msgSpan);

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 220);
  };

  const actionList = Array.isArray(actions)
    ? actions.filter((a) => a && a.label && a.onClick)
    : actions && actions.label && actions.onClick
      ? [actions]
      : [];

  if (actionList.length > 0) {
    const actsWrap = document.createElement('div');
    actsWrap.className = 'toast-actions';
    for (const act of actionList) {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = `toast-action-btn${act.danger ? ' toast-action-danger' : ''}`;
      actBtn.textContent = act.label;
      actBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismiss();
        act.onClick();
      });
      actsWrap.appendChild(actBtn);
    }
    toast.appendChild(actsWrap);
  }

  toast.addEventListener('click', dismiss);
  root.appendChild(toast);
  setTimeout(dismiss, actionList.length > 0 ? 8500 : 4200);
}

function handleApiError(err, fallbackShowToast = true) {
  if (state.shareToken) {
    // No account behind a share link: a link that stopped working ends on its own page.
    if (err?.status === 401 || err?.status === 403 || err?.status === 404) enterShareGone();
    else if (!state.shareLoaded) enterShareGone({ failed: true });
    else if (fallbackShowToast) showToast(translateError(err), 'error');
    return;
  }
  if (err?.status === 401) {
    enterLoginScreen();
    return;
  }
  if (err?.error_code === 'PASSWORD_CHANGE_REQUIRED') {
    enterAppShell({ ...(state.user || {}), must_change_password: true });
    return;
  }
  if (err?.error_code === 'BOARD_SWITCHED') {
    // An edit answered after the user moved to another board. Its handler may have painted the
    // old board back, so show the selected board again; nothing is reported to the user.
    loadBoardAndSnapshots({ fitToToday: false });
    return;
  }
  if (err?.error_code === 'BOARD_CONFLICT') {
    if (Array.isArray(err.data?.tasks)) {
      state.board.tasks = err.data.tasks;
    }
    if (Number.isInteger(err.data?.board_rev)) {
      state.board.board_rev = err.data.board_rev;
      setBoardRev(err.data.board_rev);
    }
    renderAll();
    loadBoardAndSnapshots({ fitToToday: false });
    if (fallbackShowToast) {
      showToast(translateError(err), 'error');
    }
    return;
  }
  if (fallbackShowToast) {
    showToast(translateError(err), 'error');
  }
}

function normalizeQaDays(writeBack = true) {
  const inp = $('qa-days');
  if (!inp) return 3;
  const raw = inp.value.trim();
  let val = parseInt(raw, 10);
  if (!Number.isFinite(val) || Number.isNaN(val)) {
    val = 3;
  }
  val = Math.max(1, Math.min(250, val));
  if (writeBack) inp.value = String(val);
  return val;
}

// ---------------------------------------------------------------------------
// Theme, Language & Scale UI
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

function applyUiScale(scale) {
  const next = VALID_UI_SCALES.has(scale) ? scale : 'standard';
  state.uiScale = next;
  document.documentElement.dataset.uiScale = next;
  try {
    localStorage.setItem(UI_SCALE_STORAGE_KEY, next);
  } catch {
    // ignore
  }
}

function initUiScale() {
  let saved = null;
  try {
    saved = localStorage.getItem(UI_SCALE_STORAGE_KEY);
  } catch {
    // ignore
  }
  applyUiScale(VALID_UI_SCALES.has(saved) ? saved : 'standard');
}

function switchUiScale(scale) {
  const next = VALID_UI_SCALES.has(scale) ? scale : 'standard';
  if (next === state.uiScale) return;
  applyUiScale(next);
  gantt?.setUiScale(next);
}

function toggleTheme() {
  const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}

function renderScaleControls() {
  document.querySelectorAll('.scale-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.scale === state.scale);
  });
  const offdayFilters = $('offday-filters');
  if (offdayFilters) {
    offdayFilters.hidden = state.scale !== 'day';
  }
  const chkW = $('chk-hide-weekends');
  const chkH = $('chk-hide-holidays');
  if (chkW) chkW.checked = state.hideWeekends;
  if (chkH) chkH.checked = state.hideHolidays;
}

function applyI18nToStaticDom() {
  const lang = getLang();
  document.documentElement.lang = getHtmlLang();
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

  const tzNote = document.getElementById('setup-timezone');
  if (tzNote?.dataset.tz) tzNote.textContent = t('setupTimezone', { tz: tzNote.dataset.tz });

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
// Searchable Target Combobox (A6)
// ---------------------------------------------------------------------------
function buildTargetOptions() {
  const opts = [
    { value: 'temp', label: t('targetTemp'), searchText: t('targetTemp'), group: 'base' },
    { value: 'group', label: t('targetNewGroup'), searchText: t('targetNewGroup'), group: 'base' },
  ];
  const groups = (state.board.tasks || [])
    .filter((item) => item.kind === 'group')
    .sort((a, b) => a.row_index - b.row_index || a.start_date.localeCompare(b.start_date));

  for (const g of groups) {
    const label = t('targetChildOf', { name: g.name });
    opts.push({
      value: `child:${g.id}`,
      label,
      searchText: `${g.name} ${label}`.toLowerCase(),
      group: 'children',
    });
  }
  return opts;
}

function isTargetValid(val, opts) {
  return Boolean(val && opts.some((o) => o.value === val));
}

function getEffectiveTarget() {
  const opts = combo.options.length ? combo.options : buildTargetOptions();
  if (isTargetValid(state.suggestedTarget, opts)) return state.suggestedTarget;
  if (isTargetValid(state.chosenTarget, opts)) return state.chosenTarget;
  return 'temp';
}

function updateTargetTriggerUI() {
  const opts = (combo.options = buildTargetOptions());
  const eff = getEffectiveTarget();
  const matched = opts.find((o) => o.value === eff) || opts[0];
  const labelEl = $('qa-target-label');
  const btnEl = $('qa-target-btn');
  if (labelEl) labelEl.textContent = matched.label;
  if (btnEl) {
    btnEl.title = matched.label;
    btnEl.disabled = !canEditBoard();
  }
  const typeSel = $('qa-type');
  if (typeSel) {
    typeSel.disabled = !canEditBoard() || eff === 'group';
  }
  const msChk = $('qa-milestone');
  if (msChk) {
    const dis = !canEditBoard() || eff === 'group';
    msChk.disabled = dis;
    if (eff === 'group') msChk.checked = false;
  }
}

function renderComboList() {
  const listEl = $('qa-target-list');
  const searchEl = $('qa-target-search');
  if (!listEl) return;

  const q = (searchEl?.value || '').trim().toLowerCase();
  const opts = combo.options;
  combo.filtered = q
    ? opts.filter(
        (o) =>
          o.label.toLowerCase().includes(q) ||
          o.searchText.toLowerCase().includes(q)
      )
    : [...opts];

  if (combo.highlightIdx >= combo.filtered.length) {
    combo.highlightIdx = Math.max(0, combo.filtered.length - 1);
  }

  const eff = getEffectiveTarget();
  listEl.innerHTML = '';

  if (combo.filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'combo-empty';
    empty.textContent = t('targetNoMatch');
    listEl.appendChild(empty);
    return;
  }

  let prevGroup = null;
  combo.filtered.forEach((opt, idx) => {
    if (prevGroup === 'base' && opt.group === 'children') {
      const sep = document.createElement('div');
      sep.className = 'combo-sep';
      listEl.appendChild(sep);
    }
    prevGroup = opt.group;

    const item = document.createElement('button');
    item.type = 'button';
    item.role = 'option';
    item.className = 'combo-option';
    if (opt.value === eff) item.classList.add('is-selected');
    if (idx === combo.highlightIdx) item.classList.add('is-highlighted');
    item.textContent = opt.label;
    item.title = opt.label;
    item.addEventListener('pointerenter', () => {
      combo.highlightIdx = idx;
      listEl.querySelectorAll('.combo-option').forEach((n, i) => {
        n.classList.toggle('is-highlighted', i === idx);
      });
    });
    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      selectComboOption(opt.value);
    });
    listEl.appendChild(item);
  });
}

function openComboMenu() {
  if (!canEditBoard()) return;
  combo.options = buildTargetOptions();
  const eff = getEffectiveTarget();
  combo.open = true;
  const menu = $('qa-target-menu');
  const btn = $('qa-target-btn');
  const search = $('qa-target-search');
  if (search) search.value = '';
  combo.highlightIdx = Math.max(
    0,
    combo.options.findIndex((o) => o.value === eff)
  );
  renderComboList();
  if (menu) menu.hidden = false;
  if (btn) btn.setAttribute('aria-expanded', 'true');
  search?.focus();
}

function closeComboMenu(restoreFocus = false) {
  if (!combo.open) return;
  combo.open = false;
  const menu = $('qa-target-menu');
  const btn = $('qa-target-btn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
  if (restoreFocus) btn?.focus();
}

function selectComboOption(val) {
  state.chosenTarget = val;
  state.suggestedTarget = null;
  closeComboMenu(false);
  updateTargetTriggerUI();
}

function syncQuickAddTargetForSelection(taskId) {
  if (!isAdmin()) return;
  if (!taskId) {
    // Deselect -> clear suggestion and fall back to user's last explicit chosenTarget!
    state.suggestedTarget = null;
    updateTargetTriggerUI();
    return;
  }
  const task = (state.board.tasks || []).find((item) => item.id === taskId);
  if (!task) {
    state.suggestedTarget = null;
  } else if (task.kind === 'group') {
    state.suggestedTarget = `child:${task.id}`;
  } else if (task.parent_id) {
    state.suggestedTarget = `child:${task.parent_id}`;
  } else {
    state.suggestedTarget = 'temp';
  }
  updateTargetTriggerUI();
}

// ---------------------------------------------------------------------------
// Screen Switching & Initial Data Load
// ---------------------------------------------------------------------------
function enterLoginScreen() {
  // Silent close preserves ?task=<id> and filter URL params across login redirect
  closeAllModals({ silent: true });
  closeComboMenu(false);
  state.user = null;
  state.activeSnapshot = null;
  state.editMode = false;
  state.selectedTaskId = null;
  state.legendFilter = null;
  state.showArchived = false;
  state.urlFiltersLoaded = false;
  state.urlTaskOpened = false;
  state.suggestedTarget = null;
  // IMPORTANT: Do NOT touch window.location.search so shared filter URLs survive login!
  $('app-shell').hidden = true;
  $('login-screen').hidden = false;
  $('login-error').hidden = true;
  $('login-password').value = '';
  $('login-username').focus();
  refreshSetupMode();
}

// A fresh install has no accounts: show the first-run setup form instead of the login form.
async function refreshSetupMode() {
  let status = { setup_required: false };
  try {
    status = await api.getSetupStatus();
  } catch {
    // Keep the login form if the status call fails; the server still enforces setup rules.
  }
  if (state.user) return; // signed in while the request was in flight
  const setupMode = Boolean(status.setup_required);
  $('login-form').hidden = setupMode;
  $('setup-form').hidden = !setupMode;
  if (setupMode) {
    const tzNote = $('setup-timezone');
    tzNote.textContent = status.timezone ? t('setupTimezone', { tz: status.timezone }) : '';
    tzNote.hidden = !status.timezone;
    tzNote.dataset.tz = status.timezone || '';
    $('setup-username').focus();
  }
}

function logoutToLoginScreen() {
  api.logout().catch(() => {});
  enterLoginScreen();
}

// The page a share link ends on when it cannot show its board: `failed` is a load that may
// work on another try (too many requests, server or network trouble), otherwise the link is gone.
function enterShareGone({ failed = false } = {}) {
  closeAllModals({ silent: true });
  $('app-shell').hidden = true;
  $('login-screen').hidden = true;
  $('share-gone-title').textContent = t(failed ? 'shareFailedTitle' : 'shareGoneTitle');
  $('share-gone-text').textContent = t(failed ? 'shareFailedText' : 'shareGoneText');
  $('btn-share-retry').hidden = !failed;
  $('share-gone').hidden = false;
}

// A share link shows one board, read-only, to someone who is not signed in.
async function enterSharedView() {
  // There is no language switch here, so follow the browser unless a language was chosen before.
  useBrowserLangIfUnset(navigator.languages);
  applyI18nToStaticDom();
  state.user = { id: 0, username: '', display_name: '', role: 'viewer' };
  state.editMode = false;
  state.activeSnapshot = null;
  state.showArchived = false;
  document.body.classList.add('is-shared');
  $('login-screen').hidden = true;
  $('share-gone').hidden = true;
  $('app-shell').hidden = false;
  $('share-badge').hidden = false;
  renderScaleControls();
  await loadBoardAndSnapshots({ fitToToday: true });
}

async function enterAppShell(user) {
  if (user?.must_change_password) {
    // Password was handed out by an administrator: nothing else is reachable until it is replaced.
    state.user = null;
    $('app-shell').hidden = true;
    $('login-screen').hidden = false;
    closeAllModals({ silent: true });
    openPasswordModal({
      forced: true,
      onToast: showToast,
      onLogout: logoutToLoginScreen,
      onDone: async () => {
        try {
          const res = await api.getMe();
          await enterAppShell(res.user);
        } catch {
          enterLoginScreen();
        }
      },
    });
    return;
  }
  state.user = user;
  setBoardId(parseBoardIdFromUrl());
  state.activeSnapshot = null;
  state.editMode = false;
  state.selectedTaskId = null;
  state.legendFilter = null;
  state.showArchived = false;
  state.urlFiltersLoaded = false;
  state.urlTaskOpened = false;
  state.suggestedTarget = null;
  $('login-screen').hidden = true;
  $('app-shell').hidden = false;

  renderHeader();
  renderScaleControls();
  await loadBoardAndSnapshots({ fitToToday: true });
}

async function loadBoardAndSnapshots({ fitToToday = false } = {}) {
  try {
    if (!state.urlFiltersLoaded) {
      state.showArchived = parseShowArchivedFromUrl();
    }
    const [boardRes, snapRes] = state.shareToken
      ? [await api.getSharedBoard(state.shareToken), { snapshots: [] }]
      : await Promise.all([
          api.getBoard({ includeArchived: state.showArchived }),
          api.listSnapshots(),
        ]);
    if (state.shareToken) {
      state.shareLoaded = true;
      const nameEl = $('share-board-name');
      nameEl.textContent = boardRes.board?.name || '';
      nameEl.hidden = !nameEl.textContent;
    }
    state.board = {
      tasks: boardRes.tasks || [],
      dependencies: boardRes.dependencies || [],
      archived_tasks: state.showArchived ? boardRes.archived_tasks || [] : [],
      archived_count: Number.isInteger(boardRes.archived_count)
        ? boardRes.archived_count
        : (boardRes.archived_tasks?.length ?? 0),
      users: boardRes.users || [],
      task_types: boardRes.task_types || [],
      board_fields: boardRes.board_fields || [],
      holidays: boardRes.holidays || [],
      holiday_names: boardRes.holiday_names || {},
      special_workdays: boardRes.special_workdays || [],
      work_week: boardRes.work_week || null,
      special_workday_names: boardRes.special_workday_names || {},
      conflicts: boardRes.conflicts || {
        out_of_bounds: [],
        overflowing_groups: [],
        overlaps: [],
      },
      board_rev: boardRes.board_rev ?? null,
      timezone: boardRes.timezone || 'Asia/Tokyo',
      board: boardRes.board || null,
      boards: boardRes.boards || [],
    };
    if (isBoardArchived()) state.editMode = false;
    if (Number.isInteger(boardRes.board_rev)) {
      setBoardRev(boardRes.board_rev);
    }
    state.snapshots = snapRes.snapshots || [];

    const freshMe = state.board.users.find((u) => u.id === state.user?.id);
    if (freshMe) {
      state.user = { ...state.user, ...freshMe };
    }

    if (
      state.selectedTaskId &&
      !getEffectiveBoard().tasks.some((item) => item.id === state.selectedTaskId)
    ) {
      state.selectedTaskId = null;
      state.suggestedTarget = null;
    }

    if (!state.urlFiltersLoaded) {
      state.urlFiltersLoaded = true;
      state.legendFilter = parseFilterFromUrl(getEffectiveBoard());
    }

    renderAll();
    restoreBaseline();
    if (fitToToday) {
      requestAnimationFrame(() =>
        gantt.fitToday({ preserveSavedDayWidth: state.hasSavedDayWidth })
      );
    }
    if (!state.urlTaskOpened) {
      state.urlTaskOpened = true;
      openDialogsFromUrl();
    }
  } catch (err) {
    // Superseded by a board switch, which runs its own load.
    if (err?.error_code === 'BOARD_SWITCHED') return;
    if (state.shareToken) {
      handleApiError(err);
      return;
    }
    // A link to a board that is gone (or that a restore removed) falls back to the default board.
    if (err?.error_code === 'BOARD_NOT_FOUND' && getBoardId() !== null) {
      showToast(translateError(err), 'error');
      setBoardId(null);
      syncBoardToUrl(null);
      await loadBoardAndSnapshots({ fitToToday });
      return;
    }
    handleApiError(err);
  }
}

async function refreshAfterRestore() {
  try {
    const meRes = await api.getMe();
    state.user = meRes.user;
    state.activeSnapshot = null;
    state.selectedTaskId = null;
    state.suggestedTarget = null;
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
  renderBoardSwitcher();
  renderScaleControls();
  renderSnapshotControls();
  renderRepairButton();
  renderQuickAddControls();
  renderSnapshotBanner();
  renderLegend();
  syncGanttData();
  // Empty-board entry points create or restore data, so only administrators on the live board see them.
  $('gantt-empty-actions').hidden = !(isAdmin() && state.activeSnapshot === null && !isBoardArchived());
  $('btn-empty-import').hidden = !canImportTasks();
}

function renderRepairButton() {
  const btn = $('btn-repair');
  if (!btn) return;
  const c = state.board.conflicts || {};
  const totalConflicts = new Set([
    ...(c.out_of_bounds || []),
    ...(c.overlaps || []),
  ]).size;
  const show = canEditBoard() && totalConflicts > 0;
  btn.hidden = !show;
  if (show) {
    btn.textContent = t('repairBtn', { count: totalConflicts });
  }
}

function computeSnapshotChangedCount(snapshot) {
  const snapTasks = snapshot?.payload?.tasks || [];
  const curTasks = state.board.tasks || [];
  const norm = (x) =>
    JSON.stringify([
      x.kind,
      x.parent_id ?? null,
      x.name,
      x.type_id ?? null,
      x.owner_id,
      x.status || 'todo',
      x.note || '',
      x.start_date,
      Number(x.duration_days),
      Number(x.row_index ?? 0),
      Number(x.lane_index ?? 0),
    ]);
  const curMap = new Map(curTasks.map((x) => [x.id, norm(x)]));
  const snapMap = new Map(snapTasks.map((x) => [x.id, norm(x)]));
  const ids = new Set([...curMap.keys(), ...snapMap.keys()]);
  let diff = 0;
  for (const id of ids) {
    if (curMap.get(id) !== snapMap.get(id)) diff += 1;
  }
  return diff;
}

function renderHeader() {
  if (!state.user || state.shareToken) return;
  $('hdr-user-name').textContent = state.user.display_name || state.user.username;

  const colorInput = $('hdr-my-color');
  colorInput.value = state.user.color || '#0e9bd8';
  colorInput.title = t('myColorTooltip');

  const adminBtn = $('btn-admin');
  if (adminBtn) {
    adminBtn.hidden = false;
    adminBtn.textContent = isAdmin() ? t('adminSettings') : t('settingsBtn');
  }
  const editWrap = $('edit-mode-wrap');
  const editChk = $('chk-edit-mode');
  const editLbl = $('edit-mode-label');
  if (editWrap && editChk && editLbl) {
    // Members get the toggle too: it unlocks value edits on tasks assigned to them.
    editWrap.hidden = false;
    editChk.checked = state.editMode;
    editChk.disabled = isBoardArchived();
    editWrap.classList.toggle('is-active', editChk.checked);
    editLbl.textContent = editChk.checked ? t('editModeOn') : t('editModeOff');
  }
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
    let kindTag = '';
    if (s.kind === 'daily') kindTag = `[${t('snapKindDaily')}] `;
    else if (s.kind === 'pre_restore') kindTag = `[${t('snapKindPreRestore')}] `;
    const memo = s.memo ? ` ${s.memo}` : '';
    opt.textContent = `${v} ${kindTag}${ts}${memo}`;
    sel.appendChild(opt);
  }
  sel.value = currentVal;

  const pushGroup = $('push-group');
  pushGroup.hidden = !isAdmin();
  const pushDisabled = !canEditBoard();
  $('inp-push-memo').disabled = pushDisabled;
  $('btn-push').disabled = pushDisabled;
  const tplBtn = $('btn-templates');
  const recBtn = $('btn-recurring');
  if (tplBtn) tplBtn.disabled = pushDisabled;
  if (recBtn) recBtn.disabled = pushDisabled;
}

function renderSnapshotBanner() {
  const banner = $('snapshot-banner');
  const snap = state.activeSnapshot;
  $('btn-back-latest').hidden = !snap;
  const baselineBtn = $('btn-set-baseline');
  baselineBtn.hidden = !snap || Boolean(state.shareToken);
  baselineBtn.textContent = t(snap && state.baseline?.id === snap.id ? 'baselineClearBtn' : 'baselineSetBtn');
  if (!snap) {
    state.armedRestoreSnapshotId = null;
    // The same strip tells people why an archived board cannot be edited.
    banner.hidden = !isBoardArchived();
    $('snapshot-banner-text').textContent = isBoardArchived() ? t('boardArchivedBanner') : '';
    $('btn-restore-snapshot').hidden = true;
    return;
  }
  banner.hidden = false;
  const v = formatVersion(snap.version, snap.id);
  const ts = formatTimestamp(snap.created_at, snap.snapshot_date);
  const parts = [v, ts];
  if (snap.memo) parts.push(snap.memo);
  if (snap.created_by_name) parts.push(snap.created_by_name);
  $('snapshot-banner-text').textContent = parts.join(' · ');

  const restoreBtn = $('btn-restore-snapshot');
  if (restoreBtn) {
    const canRestore = isAdmin() && state.editMode;
    restoreBtn.hidden = !isAdmin();
    restoreBtn.disabled = !canRestore;
    if (isAdmin()) {
      const armed = canRestore && state.armedRestoreSnapshotId === snap.id;
      restoreBtn.textContent = armed
        ? t('restoreSnapshotConfirm', { count: computeSnapshotChangedCount(snap) })
        : t('restoreSnapshotBtn');
      restoreBtn.classList.toggle('is-armed', armed);
    }
  }
}

function renderQuickAddControls() {
  const bar = $('quick-add-bar');
  bar.hidden = !isAdmin();
  if (!isAdmin()) return;

  const editable = canEditBoard();
  bar.classList.toggle('is-disabled', !editable);
  if (!editable) closeComboMenu(false);

  const board = state.board;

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

  $('qa-name').disabled = !editable;
  $('qa-days').disabled = !editable;
  ownerSel.disabled = !editable;
  $('btn-qa-add').disabled = !editable;

  updateTargetTriggerUI();
  if (combo.open) renderComboList();
  updateSelectionButtons();
}

function updateSelectionButtons() {
  const hasSelection = Boolean(state.selectedTaskId);
  const editable = canEditBoard();
  const editBtn = $('btn-qa-edit');
  const delBtn = $('btn-qa-delete');
  if (state.armedArchiveTaskId !== state.selectedTaskId) {
    state.armedArchiveTaskId = null;
  }
  if (editBtn) editBtn.disabled = !hasSelection;
  updateUndoButtons();
  if (delBtn) {
    delBtn.disabled = !hasSelection || !editable;
    const armed =
      editable &&
      hasSelection &&
      state.armedArchiveTaskId === state.selectedTaskId;
    if (armed) {
      const selTask = state.board.tasks.find((x) => x.id === state.selectedTaskId);
      const rawName = selTask?.name || '';
      const shortName = rawName.length > 12 ? `${rawName.slice(0, 12)}…` : rawName;
      delBtn.textContent = t('confirmArchiveBtn', { name: shortName });
    } else {
      delBtn.textContent = t('archiveBtn');
    }
    delBtn.classList.toggle('btn-danger', armed);
    delBtn.classList.toggle('btn-danger-outline', !armed);
  }
}

const VALID_FILTER_STATUSES = new Set(['todo', 'in_progress', 'done']);

function parseShowArchivedFromUrl() {
  const raw = new URLSearchParams(window.location.search).get('archived');
  return raw === '1' || raw === 'true';
}

function parseFilterFromUrl(board) {
  const params = new URLSearchParams(window.location.search);
  const users = board.users || [];
  const taskTypes = board.task_types || [];

  let typeId = null;
  const rawType = params.get('type');
  if (rawType !== null && /^\d+$/.test(rawType.trim())) {
    const tid = Number(rawType.trim());
    if (taskTypes.some((tp) => tp.id === tid)) {
      typeId = tid;
    }
  }

  let status = null;
  const rawStatus = params.get('status')?.trim();
  if (rawStatus && VALID_FILTER_STATUSES.has(rawStatus)) {
    status = rawStatus;
  }

  let ownerId = null;
  const rawOwner = params.get('owner')?.trim();
  if (rawOwner) {
    const byUsername = users.find((u) => u.username === rawOwner);
    if (byUsername) {
      ownerId = byUsername.id;
    } else if (/^\d+$/.test(rawOwner)) {
      const uid = Number(rawOwner);
      if (users.some((u) => u.id === uid)) {
        ownerId = uid;
      }
    }
  }

  const rawOpen = params.get('open');
  const openOnly = rawOpen === '1' || rawOpen === 'true';
  const query = normalizeSearchQuery(params.get('q'));

  return normalizeLegendFilter({ typeId, status, ownerId, openOnly, query });
}

function syncFilterToUrl() {
  if (!state.user || !state.urlFiltersLoaded) return;
  const params = new URLSearchParams(window.location.search);
  const f = normalizeLegendFilter(state.legendFilter);
  const board = getEffectiveBoard();

  if (f?.ownerId !== null && f?.ownerId !== undefined) {
    const u =
      (board.users || []).find((x) => x.id === f.ownerId) ||
      (state.board.users || []).find((x) => x.id === f.ownerId);
    if (u?.username) params.set('owner', u.username);
    else params.set('owner', String(f.ownerId));
  } else {
    params.delete('owner');
  }

  if (f?.status) {
    params.set('status', f.status);
  } else {
    params.delete('status');
  }

  if (f?.typeId !== null && f?.typeId !== undefined) {
    params.set('type', String(f.typeId));
  } else {
    params.delete('type');
  }

  if (f?.openOnly) {
    params.set('open', '1');
  } else {
    params.delete('open');
  }

  if (f?.query) {
    params.set('q', f.query);
  } else {
    params.delete('q');
  }

  if (state.showArchived) {
    params.set('archived', '1');
  } else {
    params.delete('archived');
  }

  const qs = params.toString();
  const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
  const curUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== curUrl) {
    window.history.replaceState(null, '', nextUrl);
  }
}

function getEffectiveFilter(board = getEffectiveBoard()) {
  let active = normalizeLegendFilter(state.legendFilter);
  if (!active) return null;
  const next = { ...active };
  if (
    next.typeId !== null &&
    !(board.task_types || []).some((tp) => tp.id === next.typeId)
  ) {
    next.typeId = null;
  }
  if (
    next.ownerId !== null &&
    !(board.users || []).some((u) => u.id === next.ownerId)
  ) {
    next.ownerId = null;
  }
  return normalizeLegendFilter(next);
}

function toggleLegendFilter(dim, value) {
  const cur = state.legendFilter || { typeId: null, status: null, ownerId: null, openOnly: false };
  const next = {
    typeId: cur.typeId ?? null,
    status: cur.status ?? null,
    ownerId: cur.ownerId ?? null,
    openOnly: Boolean(cur.openOnly),
    query: cur.query || '',
  };
  next[dim] = next[dim] === value ? null : value;
  // Picking the Done chip leaves "my open tasks" mode instead of silently matching nothing.
  if (dim === 'status' && next.status === 'done') next.openOnly = false;
  state.legendFilter = normalizeLegendFilter(next);
  syncFilterToUrl();
  renderLegend();
  gantt?.setLegendFilter(getEffectiveFilter());
}

function clearLegendFilter() {
  state.legendFilter = null;
  state.showArchived = false;
  syncFilterToUrl();
  renderLegend();
  syncGanttData();
}

async function toggleShowArchived() {
  if (state.activeSnapshot !== null) return;
  state.showArchived = !state.showArchived;
  syncFilterToUrl();
  renderLegend();
  if (state.showArchived) {
    await loadBoardAndSnapshots({ fitToToday: false });
  } else {
    syncGanttData();
  }
}

// Search box + saved-view select. They live in a node that renderLegend() never removes,
// so re-rendering the chips while someone types does not steal focus.
function renderLegendTools() {
  const search = $('inp-task-search');
  const sel = $('sel-view');
  if (!search || !sel) return;
  const query = normalizeLegendFilter(state.legendFilter)?.query || '';
  // While typing, the box may hold spacing the normalized query drops; leave it alone unless
  // the filter was changed from elsewhere (cleared with Escape, a saved view applied).
  if (normalizeSearchQuery(search.value) !== query) search.value = query;

  const views = loadSavedViews();
  const currentQuery = buildViewQuery(window.location.search);
  const active = findActiveSavedView(views, window.location.search);
  sel.innerHTML = '';
  const addOpt = (value, label, { disabled = false } = {}) => {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    opt.disabled = disabled;
    sel.appendChild(opt);
    return opt;
  };
  addOpt('', t('viewsLabel'));
  for (const v of views) addOpt(`view:${v.name}`, v.name);
  addOpt('__save__', t('viewSaveCurrent'), { disabled: !currentQuery });
  if (active) addOpt('__delete__', t('viewDelete', { name: active.name }));
  sel.value = active ? `view:${active.name}` : '';
}

function setSearchQuery(raw) {
  const cur = normalizeLegendFilter(state.legendFilter) || {};
  state.legendFilter = normalizeLegendFilter({ ...cur, query: raw });
  syncFilterToUrl();
  renderLegendTools();
  gantt?.setLegendFilter(getEffectiveFilter());
}

async function applySavedViewQuery(query) {
  const params = new URLSearchParams(window.location.search);
  for (const key of VIEW_QUERY_KEYS) params.delete(key);
  for (const [key, val] of new URLSearchParams(query)) params.set(key, val);
  const qs = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
  state.legendFilter = parseFilterFromUrl(getEffectiveBoard());
  const wantArchived = parseShowArchivedFromUrl() && state.activeSnapshot === null;
  const archivedChanged = wantArchived !== state.showArchived;
  state.showArchived = wantArchived;
  syncFilterToUrl();
  renderLegend();
  if (archivedChanged && wantArchived) {
    await loadBoardAndSnapshots({ fitToToday: false });
  } else {
    syncGanttData();
  }
}

async function handleViewSelectChange(value) {
  const views = loadSavedViews();
  if (value.startsWith('view:')) {
    const view = views.find((v) => v.name === value.slice(5));
    if (view) await applySavedViewQuery(view.query);
    return;
  }
  if (value === '__save__') {
    const name = await openPromptModal({
      title: t('viewNameTitle'),
      maxLength: MAX_VIEW_NAME_LENGTH,
    });
    if (name) {
      storeSavedViews(upsertSavedView(views, name, window.location.search));
      showToast(t('viewSaved', { name }), 'success');
    }
  } else if (value === '__delete__') {
    const active = findActiveSavedView(views, window.location.search);
    if (active) {
      storeSavedViews(removeSavedView(views, active.name));
      showToast(t('viewDeleted', { name: active.name }), 'info');
    }
  }
  renderLegendTools();
}

function renderLegend() {
  const bar = $('legend-bar');
  const tools = $('legend-tools');
  [...bar.children].forEach((child) => {
    if (child !== tools) child.remove();
  });

  const board = getEffectiveBoard();
  const activeFilter = getEffectiveFilter(board);
  if (
    !state.activeSnapshot &&
    JSON.stringify(activeFilter) !== JSON.stringify(normalizeLegendFilter(state.legendFilter))
  ) {
    state.legendFilter = activeFilter;
    syncFilterToUrl();
  }

  const typesWrap = document.createElement('div');
  typesWrap.className = 'legend-group';
  for (const tp of board.task_types || []) {
    const isActive = activeFilter?.typeId === tp.id;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `legend-item legend-filter-btn${isActive ? ' is-active' : ''}`;
    chip.dataset.filterKind = 'type';
    chip.dataset.filterValue = String(tp.id);
    chip.setAttribute('aria-pressed', String(isActive));
    chip.title = t('filterTooltip');
    const sw = document.createElement('span');
    sw.className = 'legend-swatch';
    sw.style.backgroundColor = tp.color || '#94a3b8';
    chip.append(sw, document.createTextNode(getTypeName(tp)));
    chip.addEventListener('click', () => toggleLegendFilter('typeId', tp.id));
    typesWrap.appendChild(chip);
  }

  const statusWrap = document.createElement('div');
  statusWrap.className = 'legend-group';
  for (const stKey of ['todo', 'in_progress', 'done']) {
    const info = getStatusInfo(stKey);
    const isActive = activeFilter?.status === stKey;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `legend-item legend-filter-btn${isActive ? ' is-active' : ''}`;
    chip.dataset.filterKind = 'status';
    chip.dataset.filterValue = stKey;
    chip.setAttribute('aria-pressed', String(isActive));
    chip.title = t('filterTooltip');
    const ic = document.createElement('span');
    ic.className = `status-icon status-${info.key}`;
    ic.textContent = info.icon;
    chip.append(ic, document.createTextNode(info.label));
    chip.addEventListener('click', () => toggleLegendFilter('status', stKey));
    statusWrap.appendChild(chip);
  }

  const ownersWrap = document.createElement('div');
  ownersWrap.className = 'legend-group legend-owners-group';
  for (const u of board.users || []) {
    const isActive = activeFilter?.ownerId === u.id;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `legend-item legend-filter-btn${isActive ? ' is-active' : ''}`;
    chip.dataset.filterKind = 'owner';
    chip.dataset.filterValue = u.username;
    chip.setAttribute('aria-pressed', String(isActive));
    chip.title = t('filterTooltip');
    const dot = document.createElement('span');
    dot.className = 'owner-dot';
    dot.style.backgroundColor = u.color || '#64748b';
    chip.append(dot, document.createTextNode(u.display_name || u.username));
    chip.addEventListener('click', () => toggleLegendFilter('ownerId', u.id));
    ownersWrap.appendChild(chip);
  }

  const mineWrap = document.createElement('div');
  mineWrap.className = 'legend-group legend-mine-group';
  const mineActive = isMyOpenTasksFilter(activeFilter, state.user?.id);
  const mineBtn = document.createElement('button');
  mineBtn.type = 'button';
  mineBtn.id = 'btn-filter-mine';
  mineBtn.className = `legend-item legend-filter-btn${mineActive ? ' is-active' : ''}`;
  mineBtn.dataset.filterKind = 'mine';
  mineBtn.setAttribute('aria-pressed', String(mineActive));
  mineBtn.title = t('myTasksFilterTooltip');
  mineBtn.textContent = t('myTasksFilterLabel');
  mineBtn.addEventListener('click', () => {
    state.legendFilter = toggleMyOpenTasksFilter(state.legendFilter, state.user?.id);
    syncFilterToUrl();
    renderLegend();
    gantt?.setLegendFilter(getEffectiveFilter());
  });
  mineWrap.appendChild(mineBtn);

  tools.before(mineWrap, typesWrap, statusWrap, ownersWrap);

  if (state.activeSnapshot === null) {
    const archWrap = document.createElement('div');
    archWrap.className = 'legend-group legend-archived-group';
    const archBtn = document.createElement('button');
    archBtn.type = 'button';
    archBtn.id = 'btn-filter-archived';
    archBtn.className = `legend-item legend-filter-btn${state.showArchived ? ' is-active' : ''}`;
    archBtn.dataset.filterKind = 'archived';
    archBtn.setAttribute('aria-pressed', String(state.showArchived));
    archBtn.title = t('archivedFilterTooltip');
    const count = Number(state.board.archived_count) || 0;
    archBtn.textContent =
      count > 0
        ? `${t('archivedFilterLabel')} (${count})`
        : t('archivedFilterLabel');
    archBtn.addEventListener('click', toggleShowArchived);
    archWrap.appendChild(archBtn);
    tools.before(archWrap);
  }
  {
    const loadWrap = document.createElement('div');
    loadWrap.className = 'legend-group legend-load-group';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.id = 'btn-toggle-load';
    loadBtn.className = `legend-item legend-filter-btn${state.showLoad ? ' is-active' : ''}`;
    loadBtn.setAttribute('aria-pressed', String(state.showLoad));
    loadBtn.title = t('loadToggleTooltip');
    loadBtn.textContent = t('loadToggleLabel');
    loadBtn.addEventListener('click', () => {
      state.showLoad = !state.showLoad;
      try {
        localStorage.setItem(SHOW_LOAD_KEY, state.showLoad ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      renderLegend();
      syncGanttData();
    });
    loadWrap.appendChild(loadBtn);
    tools.before(loadWrap);
  }
  if (state.baseline && state.activeSnapshot === null) {
    const baseWrap = document.createElement('div');
    baseWrap.className = 'legend-group legend-baseline-group';
    const baseBtn = document.createElement('button');
    baseBtn.type = 'button';
    baseBtn.id = 'btn-clear-baseline';
    baseBtn.className = 'legend-item legend-filter-btn is-active';
    baseBtn.title = t('baselineClearBtn');
    baseBtn.textContent = `${t('baselineChip', { version: state.baseline.label })} ×`;
    baseBtn.addEventListener('click', clearBaseline);
    baseWrap.appendChild(baseBtn);
    tools.before(baseWrap);
  }
  renderLegendTools();
}

function syncGanttData() {
  if (!gantt) return;
  const board = getEffectiveBoard();
  gantt.setData(board, {
    canEdit: canEditBoard(),
    showLoad: state.showLoad,
    multiSelectedIds: canEditBoard() ? state.multiSelected : [],
    // The original plan is drawn under the live board only, not under another snapshot.
    baselineTasks: state.activeSnapshot === null && state.baseline ? state.baseline.tasks : null,
    baselineCalendar: state.baseline?.calendar ?? null,
    canRestoreSingleTask: isAdmin() && state.editMode && state.activeSnapshot !== null,
    showArchived: state.showArchived && state.activeSnapshot === null,
    // A share link shows the chart only.
    showKanban: !state.shareToken,
    selectedTaskId: state.selectedTaskId,
    hideWeekends: state.hideWeekends,
    hideHolidays: state.hideHolidays,
    legendFilter: getEffectiveFilter(board),
  });
  renderDependencyShiftButton();
  renderBulkBar();
  refreshKanban();
}

// ---------------------------------------------------------------------------
// Kanban of a parent task: its tasks as cards in three status columns.
// `?kanban=<parent task id>` opens it, so the address can be passed on.
// ---------------------------------------------------------------------------
let kanbanView = null;
// What a task's progress was before a card went to "done", to give it back if the card returns.
const kanbanProgressBeforeDone = new Map();

function syncKanbanToUrl(groupId) {
  const qs = withKanbanParam(window.location.search, groupId);
  const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
  const curUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== curUrl) window.history.replaceState(null, '', nextUrl);
}

// Every board change ends in syncGanttData(), which keeps an open kanban on the same data.
function refreshKanban() {
  if (!kanbanView) return;
  if (kanbanView.isOpen()) kanbanView.refresh();
  // Closed by its own refresh (the parent task is gone) or with every dialog (board switch).
  if (!kanbanView?.isOpen()) kanbanView = null;
}

function openKanbanForGroup(groupId) {
  if (state.shareToken) return;
  const isGroup = getEffectiveBoard().tasks.some((item) => item.id === groupId && item.kind === 'group');
  if (!isGroup) {
    syncKanbanToUrl(null);
    return;
  }
  if (kanbanView?.isOpen()) {
    if (kanbanView.groupId === groupId) return;
    kanbanView.close();
  }
  syncKanbanToUrl(groupId);
  const view = openKanbanModal({
    groupId,
    getBoard: getEffectiveBoard,
    canMove: (task) =>
      canMoveKanbanCard({
        user: state.user,
        task,
        editMode: state.editMode,
        isSnapshot: state.activeSnapshot !== null,
      }),
    getEditState: () => ({
      editing: state.editMode,
      canToggle: state.activeSnapshot === null && !isBoardArchived(),
    }),
    onToggleEdit: () => {
      if (state.activeSnapshot !== null || isBoardArchived()) return;
      state.editMode = !state.editMode;
      renderAll();
    },
    onMove: handleKanbanMove,
    onOpenTask: (taskId) => openDetailForTask(taskId),
    onClose: () => {
      if (kanbanView === view) kanbanView = null;
      syncKanbanToUrl(null);
    },
    onToast: showToast,
  });
  kanbanView = view;
}

// Resolves to whether the card moved, so the kanban announces only what happened.
async function handleKanbanMove(task, toStatus) {
  const move = kanbanMove(task, toStatus, kanbanProgressBeforeDone.get(task.id) ?? null);
  if (!move) return false;
  try {
    const res = await api.updateTask(task.id, move.patch);
    if (move.remember === null) kanbanProgressBeforeDone.delete(task.id);
    else kanbanProgressBeforeDone.set(task.id, move.remember);
    state.board.tasks = res.tasks;
    if (Number.isInteger(res.board_rev)) state.board.board_rev = res.board_rev;
    renderQuickAddControls();
    syncGanttData();
    return true;
  } catch (err) {
    handleApiError(err);
    refreshKanban();
    return false;
  }
}

// A link can carry both `task` and `kanban`. The kanban of a parent task was opened from that
// task's dialog, so it goes on top of it; a task opened from a card goes on top of the kanban.
function openDialogsFromUrl() {
  const urlTaskId = parseTaskIdFromUrl();
  const urlKanbanId = parseKanbanParam(window.location.search);
  const order = urlDialogOrder(urlTaskId, urlKanbanId);
  for (const kind of order) {
    if (kind === 'kanban') openKanbanForGroup(urlKanbanId);
    else openDetailForTask(urlTaskId, { ensureVisible: true });
  }
}

// ---------------------------------------------------------------------------
// Actions (Detail, Delete, Move, Status Cycle, Arrow-Key Scheduling, Snapshots)
// ---------------------------------------------------------------------------
async function applyArchiveMutationResult(
  res,
  { selectTaskId, ensureVisibleId = null } = {}
) {
  if (Array.isArray(res?.tasks)) {
    state.board.tasks = res.tasks;
  }
  if (Number.isInteger(res?.archived_count)) {
    state.board.archived_count = res.archived_count;
  }
  if (selectTaskId !== undefined) {
    state.selectedTaskId = selectTaskId;
  }
  state.armedArchiveTaskId = null;
  if (state.showArchived) {
    await loadBoardAndSnapshots({ fitToToday: false });
  } else {
    renderAll();
  }
  syncQuickAddTargetForSelection(state.selectedTaskId);
  if (ensureVisibleId) {
    gantt?.ensureTaskVisibleX(ensureVisibleId);
  }
}

async function handleUnarchiveTask(item) {
  if (!canEditBoard() || !item) return;
  try {
    const res = await api.unarchiveTask(item.id);
    await applyArchiveMutationResult(res, {
      selectTaskId: item.id,
      ensureVisibleId: item.id,
    });
    showToast(t('taskRestored'), 'success');
  } catch (err) {
    handleApiError(err);
  }
}

async function handlePurgeArchivedTask(item) {
  if (!canEditBoard() || !item) return;
  const ok = await openConfirmModal({
    message: t('confirmPurgeTask', { name: item.name }),
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await api.deleteTask(item.id);
    await applyArchiveMutationResult(res, {});
    showToast(t('taskDeleted'), 'success');
  } catch (err) {
    handleApiError(err);
  }
}

function showArchiveUndoToast(archivedTask) {
  showToast(t('taskArchived', { name: archivedTask.name }), 'info', [
    {
      label: t('undoBtn'),
      onClick: () => handleUnarchiveTask(archivedTask),
    },
    {
      label: t('archivePurgeBtn'),
      danger: true,
      onClick: () => handlePurgeArchivedTask(archivedTask),
    },
  ]);
}

function parseTaskIdFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const tid = (params.get('task') || '').trim();
  return tid || null;
}

function syncTaskToUrl(taskId) {
  const params = new URLSearchParams(window.location.search);
  if (taskId) {
    params.set('task', String(taskId));
  } else {
    params.delete('task');
  }
  const qs = params.toString();
  const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
  const curUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== curUrl) {
    window.history.replaceState(null, '', nextUrl);
  }
}

async function openDetailForTask(taskId, { ensureVisible = false } = {}) {
  const board = getEffectiveBoard();
  let task = board.tasks.find((item) => item.id === taskId);
  let isArchived = false;
  if (!task && state.shareToken) return;
  if (!task && state.activeSnapshot === null) {
    task = (state.board.archived_tasks || []).find((item) => item.id === taskId);
    if (!task) {
      // Support shared ?task=<archived_id> links even when ?archived=1 isn't in URL
      try {
        const archRes = await api.listArchivedTasks();
        state.board.archived_tasks = archRes.tasks || [];
        task = state.board.archived_tasks.find((item) => item.id === taskId);
      } catch {
        // ignore
      }
    }
    isArchived = Boolean(task);
  }
  if (!task) return;

  if (!isArchived) {
    state.selectedTaskId = task.id;
    updateSelectionButtons();
    syncQuickAddTargetForSelection(task.id);
    gantt?.setSelectedTask(task.id);
  }
  if (ensureVisible) {
    gantt?.ensureTaskVisible(task.id);
  }

  syncTaskToUrl(task.id);
  const editScope = resolveTaskEditScope({
    user: state.user,
    task,
    editMode: state.editMode,
    isSnapshot: state.activeSnapshot !== null,
    isArchived,
  });
  openTaskModal({
    task,
    board,
    canEdit: editScope === 'full',
    canEditValues: editScope !== 'none',
    // Not canEditBoard(): the dialog stays fully usable at phone widths, where the board is read-only.
    isAdminUser: isAdmin() && state.editMode && state.activeSnapshot === null,
    isArchived,
    onClose: () => {
      syncTaskToUrl(null);
      // Saving redrew the kanban underneath, so the card that opened this dialog is a new node.
      if (kanbanView?.isOpen()) kanbanView.focusCard(task.id);
    },
    onBoardConflict: (err) => {
      handleApiError(err);
    },
    onDependenciesChanged: (res) => {
      applyDependencyResult(res);
    },
    onHierarchyChanged: (res, movedTask) => {
      applyDependencyResult(res);
      showToast(t('hierarchyChanged'), 'success');
      openDetailForTask(movedTask.id, { ensureVisible: true });
    },
    onSaved: (updatedTasks) => {
      state.board.tasks = updatedTasks;
      renderQuickAddControls();
      syncGanttData();
    },
    onBoardFieldDeleted: (res) => {
      if (Array.isArray(res.tasks)) state.board.tasks = res.tasks;
      syncGanttData();
      showToast(t('cfDeletedFromBoard'), 'success');
    },
    onOpenKanban: state.shareToken ? null : (groupId) => openKanbanForGroup(groupId),
    onArchived: async (res, archivedTask) => {
      await applyArchiveMutationResult(res, { selectTaskId: null });
      showArchiveUndoToast(archivedTask);
    },
    onUnarchived: async (res, restoredTask) => {
      await applyArchiveMutationResult(res, {
        selectTaskId: restoredTask.id,
        ensureVisibleId: restoredTask.id,
      });
      showToast(t('taskRestored'), 'success');
    },
    onPurged: async (res) => {
      await applyArchiveMutationResult(res, {});
      showToast(t('taskDeleted'), 'success');
    },
    onToast: showToast,
  });
}

async function handleArchiveSelected(immediate = false) {
  if (!canEditBoard() || !state.selectedTaskId) return;
  const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
  if (!task) return;

  if (!immediate && state.armedArchiveTaskId !== task.id) {
    state.armedArchiveTaskId = task.id;
    updateSelectionButtons();
    return;
  }

  state.armedArchiveTaskId = null;
  try {
    const res = await api.archiveTask(task.id);
    await applyArchiveMutationResult(res, { selectTaskId: null });
    showArchiveUndoToast(task);
  } catch (err) {
    updateSelectionButtons();
    handleApiError(err);
  }
}

// A dependency was added, changed or removed, or late tasks were shifted.
function applyDependencyResult(res) {
  state.board.dependencies = res.dependencies || [];
  if (Array.isArray(res.tasks)) state.board.tasks = res.tasks;
  if (res.conflicts) state.board.conflicts = res.conflicts;
  renderQuickAddControls();
  renderRepairButton();
  syncGanttData();
}

function countLateDependencies(board) {
  const calendar = makeCalendarSet(board.holidays, board.special_workdays, board.work_week);
  return findLateDependencies(board.tasks, board.dependencies, calendar).length;
}

// Nothing moves on its own when a predecessor slips: the late links turn red, a line above the
// board says how many there are, and an editor gets a button that pushes the waiting tasks back.
function renderDependencyShiftButton() {
  const banner = $('dep-banner');
  if (!banner) return;
  const count = state.activeSnapshot === null ? countLateDependencies(state.board) : 0;
  banner.hidden = count === 0;
  if (count === 0) return;
  $('dep-banner-text').textContent = t('depLateBanner', { count });
  $('btn-dep-shift').hidden = !canEditBoard();
}

async function handleCreateDependency(predecessorId, successorId) {
  if (!canEditBoard()) return;
  try {
    const res = await api.createDependency({
      predecessor_id: predecessorId,
      successor_id: successorId,
      lag_days: 0,
    });
    applyDependencyResult(res);
    showToast(t('depCreated'), 'success');
  } catch (err) {
    handleApiError(err);
  }
}

async function handleShiftDependents() {
  if (!canEditBoard()) return;
  const btn = $('btn-dep-shift');
  btn.disabled = true;
  try {
    const res = await api.shiftDependents();
    applyDependencyResult(res);
    showToast(t('depShiftDone', { count: res.moved_count ?? 0 }), 'success');
  } catch (err) {
    handleApiError(err);
  } finally {
    btn.disabled = false;
  }
}

// Bulk actions: Ctrl / Cmd / Shift + click picks several tasks; a strip above the board acts on them.
function selectedForBulk() {
  const live = new Set(state.board.tasks.map((task) => task.id));
  return state.multiSelected.filter((id) => live.has(id));
}

function renderBulkBar() {
  const bar = $('bulk-bar');
  if (!bar) return;
  // A selection does not outlive the state it was made in (edit mode off, a snapshot on screen).
  if (!canEditBoard() && state.multiSelected.length > 0) state.multiSelected = [];
  const ids = canEditBoard() ? selectedForBulk() : [];
  bar.hidden = ids.length === 0;
  for (const control of bar.querySelectorAll('select, input, button')) control.disabled = bulkBusy;
  if (ids.length === 0) return;
  $('bulk-count').textContent = t('bulkSelected', { count: ids.length });
  const ownerSel = $('bulk-owner');
  ownerSel.innerHTML = '';
  const ownerFirst = new Option(t('bulkOwnerPlaceholder'), '');
  ownerSel.appendChild(ownerFirst);
  for (const user of state.board.users) {
    ownerSel.appendChild(new Option(user.display_name || user.username, String(user.id)));
  }
  const statusSel = $('bulk-status');
  statusSel.innerHTML = '';
  statusSel.appendChild(new Option(t('bulkStatusPlaceholder'), ''));
  for (const key of ['todo', 'in_progress', 'done']) {
    const info = getStatusInfo(key);
    statusSel.appendChild(new Option(`${info.icon} ${info.label}`, key));
  }
}

function clearBulkSelection() {
  state.multiSelected = [];
  gantt?.setMultiSelected([]);
  renderBulkBar();
}

// One bulk request at a time: a second one sent with the same revision would end in a conflict
// that reloads the board and drops the undo history of the first.
let bulkBusy = false;

async function runBulkUpdate(change) {
  const ids = selectedForBulk();
  if (bulkBusy || !canEditBoard() || ids.length === 0) return;
  bulkBusy = true;
  renderBulkBar();
  try {
    const res = await api.bulkUpdateTasks({ task_ids: ids, ...change });
    state.board.tasks = res.tasks;
    renderQuickAddControls();
    syncGanttData();
    bulkBusy = false;
    renderBulkBar();
    if (res.changed_count === 0) showToast(t('bulkNothing'), 'info');
    else showToast(t('bulkDone', { count: res.changed_count ?? ids.length }), 'success');
  } catch (err) {
    bulkBusy = false;
    if (err?.error_code === 'BOARD_CONFLICT') state.multiSelected = [];
    renderBulkBar();
    handleApiError(err);
  }
}

async function handleBulkArchive() {
  const ids = selectedForBulk();
  if (bulkBusy || !canEditBoard() || ids.length === 0) return;
  const ok = await openConfirmModal({
    message: t('bulkArchiveConfirm', { count: ids.length }),
    danger: true,
  });
  if (!ok || bulkBusy) return;
  bulkBusy = true;
  renderBulkBar();
  try {
    const res = await api.bulkArchiveTasks(ids);
    bulkBusy = false;
    state.multiSelected = [];
    await applyArchiveMutationResult(res, { selectTaskId: null });
    renderBulkBar();
    showToast(t('bulkArchived', { count: res.archived_ids?.length ?? ids.length }), 'success');
  } catch (err) {
    bulkBusy = false;
    if (err?.error_code === 'BOARD_CONFLICT') state.multiSelected = [];
    renderBulkBar();
    handleApiError(err);
  }
}

function bindBulkBar() {
  $('bulk-owner').addEventListener('change', (e) => {
    const ownerId = Number.parseInt(e.target.value, 10);
    if (Number.isInteger(ownerId)) runBulkUpdate({ owner_id: ownerId });
  });
  $('bulk-status').addEventListener('change', (e) => {
    if (e.target.value) runBulkUpdate({ status: e.target.value });
  });
  const shift = () => {
    const input = $('bulk-shift-days');
    const days = Number.parseInt(input.value, 10);
    if (!Number.isInteger(days) || days === 0 || Math.abs(days) > 365) {
      input.focus();
      return;
    }
    runBulkUpdate({ shift_days: days });
  };
  $('btn-bulk-shift').addEventListener('click', shift);
  $('bulk-shift-days').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      shift();
    }
  });
  $('btn-bulk-archive').addEventListener('click', handleBulkArchive);
  $('btn-bulk-clear').addEventListener('click', clearBulkSelection);
}

async function handleRepairBoard() {
  if (!canEditBoard()) return;
  const btn = $('btn-repair');
  if (btn) btn.disabled = true;
  try {
    const res = await api.repairBoard();
    state.board.tasks = res.tasks;
    state.board.conflicts = res.conflicts || {
      out_of_bounds: [],
      overflowing_groups: [],
      overlaps: [],
    };
    renderAll();
    showToast(t('repairDone', { count: res.fixed_count ?? 0 }), 'success');
  } catch (err) {
    handleApiError(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleRestoreActiveSnapshot() {
  const snap = state.activeSnapshot;
  if (!isAdmin() || !state.editMode || !snap) return;
  if (state.armedRestoreSnapshotId !== snap.id) {
    state.armedRestoreSnapshotId = snap.id;
    renderSnapshotBanner();
    return;
  }

  const btn = $('btn-restore-snapshot');
  if (btn) btn.disabled = true;
  try {
    await api.restoreSnapshot(snap.id);
    state.activeSnapshot = null;
    state.armedRestoreSnapshotId = null;
    state.selectedTaskId = null;
    state.suggestedTarget = null;
    $('inp-snapshot-date').value = '';
    await loadBoardAndSnapshots({ fitToToday: false });
    showToast(t('restoreSnapshotDone'), 'success');
  } catch (err) {
    state.armedRestoreSnapshotId = null;
    renderSnapshotBanner();
    handleApiError(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleRestoreSingleTaskFromSnapshot(task) {
  const snap = state.activeSnapshot;
  if (!isAdmin() || !state.editMode || !snap || !task) return;
  try {
    const res = await api.restoreSnapshotTask(snap.id, task.id);
    state.board.tasks = res.tasks;
    showToast(t('restoreSingleTaskDone', { name: task.name }), 'success');
  } catch (err) {
    handleApiError(err);
  }
}

async function handleCommitMove(movePayload, origTasks) {
  try {
    const res = await api.moveTask(movePayload);
    state.board.tasks = res.tasks;
    renderQuickAddControls();
    syncGanttData();
  } catch (err) {
    state.board.tasks = origTasks;
    syncGanttData();
    handleApiError(err);
  }
}

async function handleCommitReorder(reorderPayload, origTasks) {
  try {
    const res = await api.reorderTask(reorderPayload);
    state.board.tasks = res.tasks;
    renderQuickAddControls();
    syncGanttData();
  } catch (err) {
    state.board.tasks = origTasks;
    syncGanttData();
    handleApiError(err);
  }
}

async function handleKeyboardSchedule(action) {
  if (!canEditBoard() || !state.selectedTaskId || keyboardMovePending) return;
  const taskId = state.selectedTaskId;
  const origTasks = state.board.tasks;
  const holidaySet = makeCalendarSet(
    state.board.holidays,
    state.board.special_workdays,
    state.board.work_week
  );

  let res = computeKeyboardMove(origTasks, holidaySet, taskId, action);
  let isReorder = false;

  // When ArrowUp/ArrowDown is blocked by date overlap, fall back to reordering the row/lane
  if (!res.ok && (action === 'row_up' || action === 'row_down')) {
    const target = origTasks.find((item) => item.id === taskId);
    if (target) {
      const dir = action === 'row_down' ? 1 : -1;
      const curIdx = target.parent_id ? target.lane_index : target.row_index;
      const reordered = applyReorderPreview(origTasks, taskId, curIdx + dir);
      if (reordered.ok && reordered.newIndex !== reordered.oldIndex) {
        res = reordered;
        isReorder = true;
      }
    }
  }

  if (!res.ok) {
    gantt?.flashBlockingTasks(res.blockingIds || [taskId]);
    return;
  }

  keyboardMovePending = true;
  state.board.tasks = res.tasks;
  syncGanttData();
  gantt?.ensureTaskVisible(taskId);

  try {
    const apiRes = isReorder
      ? await api.reorderTask(res.reorderPayload)
      : await api.moveTask(res.movePayload);
    state.board.tasks = apiRes.tasks;
    syncGanttData();
  } catch (err) {
    state.board.tasks = origTasks;
    syncGanttData();
    if (err?.error_code === 'BOARD_CONFLICT') {
      handleApiError(err);
    } else if (err?.status === 409) {
      gantt?.flashBlockingTasks([taskId]);
    } else {
      handleApiError(err);
    }
  } finally {
    keyboardMovePending = false;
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
    state.suggestedTarget = null;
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
    state.suggestedTarget = null;
    renderAll();
  } catch (err) {
    handleApiError(err);
  }
}

// Baseline: one snapshot this browser compares the live board with (kept per board).
// The board on screen by its own number, so the default board has one baseline whether or not
// the address carries ?board=.
function baselineBoardKeyId() {
  return state.board.board?.id ?? getBoardId();
}

function readStoredBaselineId() {
  try {
    const keys = baselineStorageKeys(baselineBoardKeyId(), state.board.board?.is_default === true);
    for (const key of keys) {
      const id = Number.parseInt(localStorage.getItem(key), 10);
      if (Number.isInteger(id) && id > 0) return id;
    }
    return null;
  } catch {
    return null;
  }
}

function storeBaselineId(id) {
  try {
    const keys = baselineStorageKeys(baselineBoardKeyId(), state.board.board?.is_default === true);
    for (const key of keys) localStorage.removeItem(key);
    if (id !== null) localStorage.setItem(baselineStorageKey(baselineBoardKeyId()), String(id));
  } catch {
    // ignore storage errors
  }
}

// After a board is loaded: bring back the baseline chosen for it earlier, if its snapshot still exists.
async function restoreBaseline() {
  const boardId = getBoardId();
  if (state.shareToken || state.baselineBoardId === boardId) return;
  state.baselineBoardId = boardId;
  state.baseline = null;
  const id = readStoredBaselineId();
  if (id === null) return;
  try {
    const res = await api.getSnapshot(id);
    if (getBoardId() !== boardId) return;
    state.baseline = snapshotToBaseline(res.snapshot);
    renderAll();
  } catch (err) {
    if (err?.status === 404) storeBaselineId(null);
    // Anything else (network, server restart) is tried again with the next board load.
    else if (state.baselineBoardId === boardId) state.baselineBoardId = undefined;
  }
}

function snapshotToBaseline(snap) {
  return {
    id: snap.id,
    label: formatVersion(snap.version, snap.id),
    tasks: snap.payload?.tasks || [],
    // The days off the plan was saved with; snapshots from before these were stored have none.
    calendar: Array.isArray(snap.payload?.holidays)
      ? {
          holidays: snap.payload.holidays,
          special_workdays: snap.payload.special_workdays || [],
          work_week: snap.payload.work_week ?? null,
        }
      : null,
  };
}

function toggleBaselineFromSnapshot() {
  const snap = state.activeSnapshot;
  if (!snap) return;
  if (state.baseline?.id === snap.id) {
    clearBaseline();
    return;
  }
  state.baseline = snapshotToBaseline(snap);
  state.baselineBoardId = getBoardId();
  storeBaselineId(snap.id);
  showToast(t('baselineSet', { version: state.baseline.label }), 'success');
  exitSnapshotMode();
}

function clearBaseline() {
  state.baseline = null;
  storeBaselineId(null);
  renderAll();
}

function exitSnapshotMode() {
  state.activeSnapshot = null;
  state.selectedTaskId = null;
  state.suggestedTarget = null;
  $('inp-snapshot-date').value = '';
  renderAll();
}

// ---------------------------------------------------------------------------
// DOM Event Wiring
// ---------------------------------------------------------------------------
function bindEvents() {
  // Language & Theme buttons
  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchLanguage(btn.dataset.lang));
  });
  document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', toggleTheme);
  });

  // Scale switcher buttons (A5)
  document.querySelectorAll('.scale-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextScale = btn.dataset.scale;
      if (!nextScale || nextScale === state.scale) return;
      state.scale = nextScale;
      renderScaleControls();
      gantt?.setScale(nextScale);
    });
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

  // First-run setup form
  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('setup-error');
    errBox.hidden = true;
    const password = $('setup-password').value;
    if (password !== $('setup-password-confirm').value) {
      errBox.textContent = t('passwordMismatch');
      errBox.hidden = false;
      return;
    }
    const submitBtn = $('setup-submit');
    submitBtn.disabled = true;
    submitBtn.textContent = t('setupSubmitting');
    try {
      const res = await api.runSetup({
        username: $('setup-username').value.trim(),
        display_name: $('setup-display-name').value.trim(),
        password,
        seed_demo: $('setup-seed-demo').checked,
      });
      $('setup-password').value = '';
      $('setup-password-confirm').value = '';
      await enterAppShell(res.user);
    } catch (err) {
      errBox.textContent = translateError(err);
      errBox.hidden = false;
      if (err?.error_code === 'SETUP_ALREADY_DONE') refreshSetupMode();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = t('setupSubmit');
    }
  });

  // Empty-board entry points (administrators only)
  $('btn-empty-add').addEventListener('click', () => {
    if (!isAdmin()) return;
    state.editMode = true;
    renderAll();
    $('qa-name').focus();
  });
  $('btn-empty-template').addEventListener('click', () => {
    if (!isAdmin()) return;
    state.editMode = true;
    renderAll();
    $('btn-templates').click();
  });
  $('btn-empty-import').addEventListener('click', () => {
    if (!isAdmin()) return;
    if (!canImportTasks()) return;
    openCsvImportModal({
      onImported: () => loadBoardAndSnapshots({ fitToToday: false }),
      onConflict: () => loadBoardAndSnapshots({ fitToToday: false }),
      onToast: showToast,
    });
  });
  $('btn-empty-restore').addEventListener('click', () => {
    if (!isAdmin()) return;
    openSettingsModal('backup');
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

  // Own color picker
  $('hdr-my-color').addEventListener('change', async (e) => {
    const newColor = e.target.value;
    try {
      const res = await api.updateMyColor(newColor);
      state.user = res.user;
      const idx = state.board.users.findIndex((u) => u.id === res.user.id);
      if (idx !== -1) {
        state.board.users[idx] = { ...state.board.users[idx], color: res.user.color };
      }
      renderLegend();
      syncGanttData();
      showToast(t('colorUpdated'), 'success');
    } catch (err) {
      $('hdr-my-color').value = state.user?.color || '#0e9bd8';
      handleApiError(err);
    }
  });

  // Admin Edit Mode safety toggle (default OFF after login)
  const chkEditMode = $('chk-edit-mode');
  if (chkEditMode) {
    chkEditMode.addEventListener('change', (e) => {
      state.editMode = Boolean(e.target.checked);
      renderAll();
    });
  }

  // Settings / Admin Settings Modal (normal users see Display + Password; admins see all tabs)
  $('btn-admin').addEventListener('click', () => openSettingsModal());

  // Display filter checkboxes (day scale only)
  $('chk-hide-weekends').addEventListener('change', (e) => {
    state.hideWeekends = e.target.checked;
    gantt.setFilters({ hideWeekends: state.hideWeekends });
  });
  $('chk-hide-holidays').addEventListener('change', (e) => {
    state.hideHolidays = e.target.checked;
    gantt.setFilters({ hideHolidays: state.hideHolidays });
  });

  bindTimelineAndBoardEvents();
}

function openSettingsModal(initialTab = null) {
  if (!state.user) return;
  openAdminModal({
      currentUser: state.user,
      board: state.board,
      initialTab,
      isAdminUser: isAdmin(),
      canImportTasks: canImportTasks(),
      uiScale: state.uiScale,
      onLanguageChange: (lang) => switchLanguage(lang),
      onUiScaleChange: (scale) => switchUiScale(scale),
      onBoardChanged: () => loadBoardAndSnapshots({ fitToToday: false }),
      onBoardTasksUpdated: (tasks) => {
        if (Array.isArray(tasks)) {
          state.board.tasks = tasks;
          renderAll();
        }
      },
      onRestored: () => refreshAfterRestore(),
      onToast: showToast,
  });
}

function bindTimelineAndBoardEvents() {
  // Timeline navigation & zoom
  $('btn-nav-m3').addEventListener('click', () => gantt.shiftViewportMonths(-3));
  $('btn-nav-m1').addEventListener('click', () => gantt.shiftViewportMonths(-1));
  $('btn-nav-today').addEventListener('click', () => {
    state.hasSavedDayWidth = false;
    gantt.fitToday({ preserveSavedDayWidth: false });
  });
  $('btn-nav-p1').addEventListener('click', () => gantt.shiftViewportMonths(1));
  $('btn-nav-p3').addEventListener('click', () => gantt.shiftViewportMonths(3));
  $('btn-zoom-out').addEventListener('click', () => gantt.zoom(-1));
  $('btn-zoom-in').addEventListener('click', () => gantt.zoom(1));
  $('btn-zoom-fit').addEventListener('click', () => gantt.fitAll());

  $('btn-undo').addEventListener('click', () => runUndo('undo'));
  $('btn-redo').addEventListener('click', () => runUndo('redo'));

  // Task search & saved views
  $('inp-task-search').addEventListener('input', (e) => setSearchQuery(e.target.value));
  $('sel-view').addEventListener('change', (e) => handleViewSelectChange(e.target.value));
  $('sel-board').addEventListener('change', (e) => handleBoardSelectChange(e.target.value));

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
  $('btn-set-baseline').addEventListener('click', toggleBaselineFromSnapshot);
  $('btn-restore-snapshot')?.addEventListener('click', handleRestoreActiveSnapshot);
  $('btn-repair')?.addEventListener('click', handleRepairBoard);
  $('btn-dep-shift')?.addEventListener('click', handleShiftDependents);
  bindBulkBar();
  $('btn-report')?.addEventListener('click', () => {
    if (!state.user) return;
    openReportModal({
      board: getEffectiveBoard(),
      activeFilter: getEffectiveFilter(),
      onToast: showToast,
    });
  });

  // Templates & Recurring Cron modals
  $('btn-templates')?.addEventListener('click', () => {
    if (!canEditBoard()) return;
    openTemplatesModal({
      board: state.board,
      currentUser: state.user,
      onApplied: (updatedTasks, createdGroup) => {
        state.board.tasks = updatedTasks;
        state.selectedTaskId = createdGroup?.id || null;
        renderAll();
        if (createdGroup?.id) {
          gantt?.ensureTaskVisibleX(createdGroup.id);
        }
      },
      onToast: showToast,
    });
  });

  $('btn-recurring')?.addEventListener('click', () => {
    if (!canEditBoard()) return;
    openRecurringModal({
      board: state.board,
      currentUser: state.user,
      onBoardTasksUpdated: (updatedTasks) => {
        if (Array.isArray(updatedTasks)) {
          state.board.tasks = updatedTasks;
          renderAll();
        }
      },
      onToast: showToast,
    });
  });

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

  // Searchable Target Combobox wiring (A6)
  $('qa-target-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (combo.open) closeComboMenu(false);
    else openComboMenu();
  });
  $('qa-target-btn').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openComboMenu();
    }
  });
  $('qa-target-search').addEventListener('input', () => {
    combo.highlightIdx = 0;
    renderComboList();
  });
  $('qa-target-search').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (combo.filtered.length > 0) {
        combo.highlightIdx = (combo.highlightIdx + 1) % combo.filtered.length;
        renderComboList();
        $('qa-target-list')
          .querySelector('.is-highlighted')
          ?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (combo.filtered.length > 0) {
        combo.highlightIdx =
          (combo.highlightIdx - 1 + combo.filtered.length) %
          combo.filtered.length;
        renderComboList();
        $('qa-target-list')
          .querySelector('.is-highlighted')
          ?.scrollIntoView({ block: 'nearest' });
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = combo.filtered[combo.highlightIdx];
      if (chosen) selectComboOption(chosen.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeComboMenu(true);
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (combo.open && !e.target.closest('#qa-target-combo')) {
      closeComboMenu(false);
    }
  });

  // Blur-normalized #qa-days (A6)
  $('qa-days').addEventListener('blur', () => normalizeQaDays(true));

  // Milestone quick-add toggle defaults duration to 1 day
  $('qa-milestone')?.addEventListener('change', (e) => {
    if (e.target.checked) {
      $('qa-days').value = '1';
    }
  });

  // Quick-add submission
  $('quick-add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!canEditBoard()) return;

    const name = $('qa-name').value.trim();
    if (!name) {
      showToast(t('nameRequired'), 'error');
      $('qa-name').focus();
      return;
    }

    const targetVal = getEffectiveTarget();
    const duration = normalizeQaDays(true);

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
      payload.is_milestone = false;
    } else if (targetVal.startsWith('child:')) {
      childParentId = targetVal.slice('child:'.length);
      payload.kind = 'task';
      payload.parent_id = childParentId;
      payload.type_id = Number($('qa-type').value) || null;
      payload.is_milestone = Boolean($('qa-milestone')?.checked);
    } else {
      payload.kind = 'task';
      payload.parent_id = null;
      payload.type_id = Number($('qa-type').value) || null;
      payload.is_milestone = Boolean($('qa-milestone')?.checked);
    }

    const addBtn = $('btn-qa-add');
    addBtn.disabled = true;
    try {
      const res = await api.createTask(payload);
      $('qa-name').value = '';
      if ($('qa-milestone')) $('qa-milestone').checked = false;
      state.board.tasks = res.tasks;
      state.selectedTaskId = res.task?.id || null;
      if (childParentId) {
        gantt.expandGroup(childParentId);
      }
      renderQuickAddControls();
      syncQuickAddTargetForSelection(state.selectedTaskId);
      syncGanttData();
      if (state.selectedTaskId) {
        gantt.ensureTaskVisible(state.selectedTaskId);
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
  $('btn-qa-delete').addEventListener('click', () => handleArchiveSelected(false));

  // Global keyboard shortcuts (Enter, Delete/Backspace, Escape, Arrow-key scheduling A2)
  window.addEventListener('keydown', (e) => {
    if (!state.user || hasOpenModal() || combo.open || e.defaultPrevented) return;

    const tag = e.target?.tagName?.toLowerCase();
    if (
      tag === 'input' ||
      tag === 'textarea' ||
      tag === 'select' ||
      e.target?.isContentEditable ||
      e.target?.id === 'WR-splitter'
    ) {
      return; // text fields keep their own Ctrl+Z
    }

    // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const key = e.key.toLowerCase();
      const redo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey);
      const undo = key === 'z' && !e.shiftKey;
      if ((undo || redo) && canEditBoard()) {
        e.preventDefault();
        runUndo(redo ? 'redo' : 'undo');
      }
      return;
    }
    if (e.altKey) return;

    if (e.key === '/') {
      e.preventDefault();
      $('inp-task-search')?.focus();
      return;
    }

    if (e.key === 'Enter' && state.selectedTaskId && tag !== 'button' && tag !== 'a') {
      e.preventDefault();
      openDetailForTask(state.selectedTaskId);
    } else if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      canEditBoard() &&
      selectedForBulk().length > 0
    ) {
      e.preventDefault();
      handleBulkArchive();
    } else if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      state.selectedTaskId &&
      canEditBoard()
    ) {
      e.preventDefault();
      handleArchiveSelected(false);
    } else if (e.key === 'Escape') {
      if (state.multiSelected.length > 0) {
        e.preventDefault();
        clearBulkSelection();
      } else if (state.armedArchiveTaskId) {
        e.preventDefault();
        state.armedArchiveTaskId = null;
        updateSelectionButtons();
      } else if (state.armedRestoreSnapshotId) {
        e.preventDefault();
        state.armedRestoreSnapshotId = null;
        renderSnapshotBanner();
      } else if (state.legendFilter || state.showArchived) {
        e.preventDefault();
        clearLegendFilter();
      } else if (state.selectedTaskId) {
        e.preventDefault();
        state.selectedTaskId = null;
        updateSelectionButtons();
        syncQuickAddTargetForSelection(null);
        gantt?.setSelectedTask(null);
      }
    } else if (state.selectedTaskId && canEditBoard() && state.multiSelected.length === 0) {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handleKeyboardSchedule(e.shiftKey ? 'resize_shorter' : 'move_left');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleKeyboardSchedule(e.shiftKey ? 'resize_longer' : 'move_right');
      } else if (e.key === 'ArrowUp' && !e.shiftKey) {
        e.preventDefault();
        handleKeyboardSchedule('row_up');
      } else if (e.key === 'ArrowDown' && !e.shiftKey) {
        e.preventDefault();
        handleKeyboardSchedule('row_down');
      }
    }
  });

  // Sync filters & ?task=<id> when navigating browser history (back/forward)
  $('btn-share-retry').addEventListener('click', () => enterSharedView());

  window.addEventListener('popstate', async () => {
    if (!state.user || state.shareToken) return;
    const urlBoardId = parseBoardIdFromUrl();
    const shownBoard = state.board.board;
    const sameBoard = urlBoardId === null ? shownBoard?.is_default !== false : urlBoardId === shownBoard?.id;
    if (!sameBoard) {
      await switchBoard(urlBoardId, { updateUrl: false });
    }
    state.legendFilter = parseFilterFromUrl(getEffectiveBoard());
    const nextShowArchived = parseShowArchivedFromUrl();
    const needFetch = nextShowArchived && !state.showArchived;
    state.showArchived = nextShowArchived;
    if (needFetch && state.activeSnapshot === null) {
      await loadBoardAndSnapshots({ fitToToday: false });
    } else {
      renderLegend();
      syncGanttData();
    }
    closeAllModals({ silent: true });
    kanbanView = null;
    openDialogsFromUrl();
  });
}

async function loadAppVersion() {
  try {
    const res = await api.getVersion();
    const ver = (res?.version || '').trim();
    if (!ver) return;
    for (const id of ['app-version', 'login-version']) {
      const el = $(id);
      if (el) {
        el.textContent = ver;
        el.hidden = false;
      }
    }
  } catch {
    // non-fatal
  }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function bootstrap() {
  initTheme();
  initUiScale();
  initResponsiveShell();
  applyI18nToStaticDom();
  loadAppVersion();

  gantt = new GanttView(
    {
      initialUiScale: state.uiScale,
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
      loadRow: $('load-row'),
      loadNames: $('load-names'),
      loadGrid: $('load-grid'),
      loadGridWrap: $('load-grid-wrap'),
      dragDatePill: $('drag-date-pill'),
    },
    {
      onSelect: (taskId) => {
        state.selectedTaskId = taskId;
        updateSelectionButtons();
        syncQuickAddTargetForSelection(taskId);
      },
      onMultiSelect: (ids) => {
        state.multiSelected = ids;
        renderBulkBar();
      },
      onCreateDependency: (predecessorId, successorId) => {
        handleCreateDependency(predecessorId, successorId);
      },
      onOpenDetail: (taskId) => {
        const isArch = (state.board.archived_tasks || []).some(
          (x) => x.id === taskId
        );
        if (!isArch) {
          state.selectedTaskId = taskId;
          updateSelectionButtons();
          syncQuickAddTargetForSelection(taskId);
        }
        openDetailForTask(taskId);
      },
      onOpenKanban: (groupId) => {
        openKanbanForGroup(groupId);
      },
      onUnarchiveTask: (item) => {
        handleUnarchiveTask(item);
      },
      onPurgeArchivedTask: (item) => {
        handlePurgeArchivedTask(item);
      },
      onCommitMove: (movePayload, origTasks) => {
        handleCommitMove(movePayload, origTasks);
      },
      onCommitReorder: (reorderPayload, origTasks) => {
        handleCommitReorder(reorderPayload, origTasks);
      },
      onRestoreSingleTask: (task) => {
        handleRestoreSingleTaskFromSnapshot(task);
      },
      onViewPrefsChange: (prefs) => {
        state.scale = prefs.scale;
        state.hideWeekends = prefs.hideWeekends;
        state.hideHolidays = prefs.hideHolidays;
        state.hasSavedDayWidth = true;
        saveViewPrefs(prefs);
      },
      onScaleChanged: (scale) => {
        state.scale = scale;
        renderScaleControls();
      },
    }
  );

  if (savedPrefs) {
    gantt.applyViewPrefs(savedPrefs);
  }
  renderScaleControls();

  bindEvents();

  if (state.shareToken) {
    await enterSharedView();
    return;
  }

  try {
    const res = await api.getMe();
    await enterAppShell(res.user);
  } catch {
    enterLoginScreen();
  }
}

document.addEventListener('DOMContentLoaded', bootstrap);
