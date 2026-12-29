// Self-drawn multi-scale WBS Gantt grid + strictly aligned resizable Left Table (#LT)
// + group collapse/expand summary bars + flush-stop boundary drag + silent amber flash
// + live date pill + dual-column drop strip + left-column vertical drag grips
// + externalized narrow handles + overdue outline + sticky headers + wheel zoom/pan.

import {
  addMonthsDay,
  applyDragPreview,
  applyReorderPreview,
  buildInsertDragPreviewTasks,
  buildVisibleDays,
  cloneTasks,
  endDay,
  findDayColumn,
  findNearestColumnAtOrAfter,
  findNearestValidMove,
  formatIsoDay,
  getDayParts,
  getTodayInTz,
  isHoliday,
  isWorkingDay,
  makeCalendarSet,
  mapSpanToColumns,
  nextWorkingDay,
  parseIsoDay,
  prevWorkingDay,
  workingDaysInclusive,
} from '../core/calendar.js';
import {
  DEFAULT_PAST_DAYS,
  MAX_DAY_WIDTH,
  MIN_DAY_WIDTH,
  UI_SCALE_METRICS,
  buildGroupProgressBackground,
  buildTaskProgressBackground,
  computeDayOffsetScrollLeft,
  computeMilestoneGeometry,
  LONG_PRESS_MS,
  computeNextZoomWidth,
  shouldToggleMultiSelect,
  computeUiScaleTransition,
  getTaskBarTextStyle,
  normalizeUiScale,
  resolveChildVerticalDrop,
  resolveTopVerticalDrop,
  resolveVerticalMoveIntent,
  resolveViewPrefs,
  shouldActivateLeftReorderDrag,
  taskMatchesLegendFilter,
  computeFitAllView,
} from '../core/gantt_helpers.js';
import {
  buildDependencyPath,
  findLateDependencies,
  visibleDependencies,
} from '../core/dependencies.js';
import {
  computeBaselineDeltas,
  formatSignedDays,
  hasBaselineChange,
} from '../core/baseline.js';
import { computeOwnerLoad, loadLevel } from '../core/load.js';
import { kanbanIcon } from './modals/shared.js';
import {
  formatDays,
  formatMonthHeader,
  formatMonthLabel,
  formatYearLabel,
  getKindLabel,
  getStatusInfo,
  getTypeName,
  getWeekdays,
  t,
} from '../core/i18n.js';

const ZOOM_STEPS = [18, 22, 26, 30, 36, 44, 54, 66, 84];
const DRAG_THRESHOLD_PX = 4;
const SVG_NS = 'http://www.w3.org/2000/svg';

const SCALE_ORDER = ['quarter', 'month', 'week', 'day'];
const SCALE_PRESETS = {
  day: { defaultWidth: 34, rangeBefore: -3, rangeAfter: 4, extendMonths: 3 },
  week: { defaultWidth: 10, rangeBefore: -6, rangeAfter: 9, extendMonths: 6 },
  month: { defaultWidth: 3.5, rangeBefore: -12, rangeAfter: 18, extendMonths: 12 },
  quarter: { defaultWidth: 1.4, rangeBefore: -18, rangeAfter: 30, extendMonths: 18 },
};

const COLLAPSE_STORAGE_KEY = 'wbs_collapsed_groups';
const COLS_STORAGE_KEY = 'wbs_lt_cols';

const COL_MINS = { task: 72, owner: 48, days: 44 };
const COL_MAX = 640;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDragPillText(startDay, endDayNum, durationDays) {
  const sp = getDayParts(startDay);
  const ep = getDayParts(endDayNum);
  const crossYear = sp.year !== ep.year;
  const sStr = crossYear
    ? `${String(sp.year).slice(-2)}/${pad2(sp.month)}/${pad2(sp.day)}`
    : `${pad2(sp.month)}/${pad2(sp.day)}`;
  const eStr = crossYear
    ? `${String(ep.year).slice(-2)}/${pad2(ep.month)}/${pad2(ep.day)}`
    : `${pad2(ep.month)}/${pad2(ep.day)}`;
  return `${sStr}〜${eStr} · ${formatDays(durationDays)}`;
}

function loadCollapsedGroups() {
  try {
    const raw = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((x) => typeof x === 'string'));
      }
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function saveCollapsedGroups(set) {
  try {
    localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    // ignore
  }
}

function loadColWidths(defaults) {
  const cols = { ...defaults };
  let hasSaved = false;
  try {
    const raw = localStorage.getItem(COLS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      for (const k of ['task', 'owner', 'days']) {
        const v = Number(parsed?.[k]);
        if (Number.isFinite(v)) {
          cols[k] = clamp(Math.round(v), COL_MINS[k], COL_MAX);
          hasSaved = true;
        }
      }
    }
  } catch {
    // ignore
  }
  return { cols, hasSaved };
}

function saveColWidths(cols) {
  try {
    localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify(cols));
  } catch {
    // ignore
  }
}

export class GanttView {
  constructor(dom, callbacks) {
    this.dom = dom;
    this.cb = callbacks;

    this.board = {
      tasks: [],
      archived_tasks: [],
      users: [],
      task_types: [],
      holidays: [],
      holiday_names: {},
      conflicts: { out_of_bounds: [], overflowing_groups: [], overlaps: [] },
      timezone: 'Asia/Tokyo',
    };
    this.showArchived = false;
    this.multiSelected = new Set();
    this.holidaySet = new Set();
    this.holidayNames = {};
    this.conflictOutOfBounds = new Set();
    this.conflictOverflowGroups = new Set();
    this.conflictOverlaps = new Set();
    this.userMap = new Map();
    this.typeMap = new Map();

    this.uiScale = normalizeUiScale(dom?.initialUiScale || callbacks?.initialUiScale);
    this.metrics = UI_SCALE_METRICS[this.uiScale];

    this.scale = 'day';
    this.dayScaleWidth = this.metrics.dayDefaultWidth;
    this.dayWidth = this.metrics.dayDefaultWidth;
    this.dayWidthCustomized = false;
    this.hideWeekends = true;
    this.hideHolidays = true;
    this.canEdit = false;
    this.canRestoreSingleTask = false;
    this.showKanban = false;
    this.selectedTaskId = null;
    this.legendFilter = null;

    this.collapsedGroups = loadCollapsedGroups();
    const loadedCols = loadColWidths(this.metrics.colDefaults);
    this.colWidths = loadedCols.cols;
    this.hasSavedColWidths = loadedCols.hasSaved;
    this.ltPanelWidth =
      this.colWidths.task + this.colWidths.owner + this.colWidths.days;
    this.reorderLineY = null;
    this.reorderingBandKey = null;
    this._dragAutoScrollRaf = null;

    const today = getTodayInTz('Asia/Tokyo');
    this.todayDay = today;
    this.rangeStart = addMonthsDay(today, -3);
    this.rangeEnd = addMonthsDay(today, 4);
    this.visibleDays = [];
    this.gapInfo = [];
    this.rowLayouts = [];
    this.totalBodyHeight = 0;

    this.hoveredTaskId = null;
    this.hoveredBandKey = null;
    this.dropTargetBandKey = null;
    this.flashExpiry = new Map();
    this.flashTimers = new Map();

    this.isExtending = false;
    this.drag = null;

    this._applyColumnWidths();
    this._bindScrollAndSplitter();
    this._bindWheelZoomPan();
    this._bindHoverSync();
    this._bindPointerEvents();

    window.addEventListener('resize', () => this._clampPanelToWorkspace());
  }

  // -------------------------------------------------------------------------
  // Column Widths, Resizing & Double-Click Auto-Fit
  // -------------------------------------------------------------------------
  _getMaxPanelWidth() {
    const wsW = this.dom.workspace?.clientWidth || window.innerWidth || 1200;
    return Math.max(220, Math.floor(wsW * 0.65));
  }

  _clampPanelToWorkspace() {
    const maxW = this._getMaxPanelWidth();
    if (this.ltPanelWidth > maxW) {
      this.ltPanelWidth = maxW;
      this._applyColumnWidths();
    }
  }

  _applyColumnWidths() {
    const ws = this.dom.workspace;
    if (!ws) return;
    const totalCols =
      this.colWidths.task + this.colWidths.owner + this.colWidths.days;
    const maxPanel = this._getMaxPanelWidth();
    const panelW = clamp(Math.round(this.ltPanelWidth), 160, maxPanel);
    this.ltPanelWidth = panelW;

    ws.style.setProperty('--lt-col-task', `${this.colWidths.task}px`);
    ws.style.setProperty('--lt-col-owner', `${this.colWidths.owner}px`);
    ws.style.setProperty('--lt-col-days', `${this.colWidths.days}px`);
    ws.style.setProperty('--lt-inner-width', `${totalCols}px`);
    ws.style.setProperty('--lt-width', `${panelW}px`);

    if (this.dom.ltHeadWrap && this.dom.ltBodyWrap) {
      this.dom.ltHeadWrap.scrollLeft = this.dom.ltBodyWrap.scrollLeft;
    }
  }

  _startColumnResize(colKey, e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const handle = e.currentTarget;
    const startX = e.clientX;
    const startColW = this.colWidths[colKey];
    const startPanelW = this.ltPanelWidth;
    const maxPanelW = this._getMaxPanelWidth();

    handle.setPointerCapture?.(e.pointerId);
    handle.classList.add('is-active');
    document.body.classList.add('is-col-resizing');

    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      const nextColW = clamp(Math.round(startColW + dx), COL_MINS[colKey], COL_MAX);
      const delta = nextColW - startColW;
      this.colWidths[colKey] = nextColW;
      this.ltPanelWidth = clamp(Math.round(startPanelW + delta), 160, maxPanelW);
      this._applyColumnWidths();
    };

    const onEnd = () => {
      handle.classList.remove('is-active');
      document.body.classList.remove('is-col-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      this.hasSavedColWidths = true;
      saveColWidths(this.colWidths);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  _autoFitColumn(colKey) {
    const selector = `.lt-col-${colKey}`;
    let maxNeeded = COL_MINS[colKey];

    const th = this.dom.ltHead.querySelector(`.lt-th${selector}`);
    if (th) {
      const cs = getComputedStyle(th);
      const pad =
        (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const labelEl = th.querySelector('.lt-th-content');
      if (labelEl) {
        const range = document.createRange();
        range.selectNodeContents(labelEl);
        const w = Math.ceil(range.getBoundingClientRect().width);
        maxNeeded = Math.max(maxNeeded, w + pad + 14);
      }
    }

    const cells = this.dom.ltBody.querySelectorAll(`.lt-td${selector}`);
    for (const td of cells) {
      const inner = td.querySelector('.lt-cell-inner');
      if (!inner) continue;
      const cs = getComputedStyle(td);
      const pad =
        (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      let contentW = 0;
      if (inner.childNodes.length > 0) {
        const range = document.createRange();
        range.selectNodeContents(inner);
        contentW = Math.ceil(range.getBoundingClientRect().width);
      }
      if (inner.scrollWidth > inner.clientWidth) {
        contentW = Math.max(contentW, inner.scrollWidth);
      }
      let extraW = 0;
      for (const child of td.children) {
        if (child === inner) continue;
        const cStyle = getComputedStyle(child);
        extraW +=
          Math.ceil(child.getBoundingClientRect().width) +
          (parseFloat(cStyle.marginLeft) || 0) +
          (parseFloat(cStyle.marginRight) || 0);
      }
      maxNeeded = Math.max(maxNeeded, contentW + extraW + pad + 10);
    }

    const nextColW = clamp(Math.ceil(maxNeeded), COL_MINS[colKey], COL_MAX);
    this.colWidths[colKey] = nextColW;
    const totalCols =
      this.colWidths.task + this.colWidths.owner + this.colWidths.days;
    this.ltPanelWidth = clamp(totalCols, 160, this._getMaxPanelWidth());
    this._applyColumnWidths();
    this.hasSavedColWidths = true;
    saveColWidths(this.colWidths);
  }

  // -------------------------------------------------------------------------
  // Collapse / Expand Groups
  // -------------------------------------------------------------------------
  isGroupCollapsed(groupId) {
    return this.collapsedGroups.has(groupId);
  }

  areAllGroupsCollapsed() {
    const groups = this.board.tasks.filter((item) => item.kind === 'group');
    if (groups.length === 0) return false;
    return groups.every((g) => this.collapsedGroups.has(g.id));
  }

  toggleGroupCollapse(groupId) {
    if (this.collapsedGroups.has(groupId)) {
      this.collapsedGroups.delete(groupId);
    } else {
      this.collapsedGroups.add(groupId);
    }
    saveCollapsedGroups(this.collapsedGroups);
    this._renderHeader();
    this._renderBody(this.board.tasks);
  }

  expandGroup(groupId) {
    if (!this.collapsedGroups.has(groupId)) return;
    this.collapsedGroups.delete(groupId);
    saveCollapsedGroups(this.collapsedGroups);
    this._renderHeader();
    this._renderBody(this.board.tasks);
  }

  toggleAllGroupsCollapse() {
    const groups = this.board.tasks.filter((item) => item.kind === 'group');
    if (groups.length === 0) return;
    const allCollapsed = groups.every((g) => this.collapsedGroups.has(g.id));
    if (allCollapsed) {
      for (const g of groups) this.collapsedGroups.delete(g.id);
    } else {
      for (const g of groups) this.collapsedGroups.add(g.id);
    }
    saveCollapsedGroups(this.collapsedGroups);
    this._renderHeader();
    this._renderBody(this.board.tasks);
  }

  // -------------------------------------------------------------------------
  // Silent Amber Boundary Flash (A1 / A2)
  // -------------------------------------------------------------------------
  flashBlockingTasks(blockingIds) {
    if (!blockingIds || blockingIds.length === 0) return;
    const now = Date.now();
    for (const id of blockingIds) {
      if (!id) continue;
      const prevExpiry = this.flashExpiry.get(id) || 0;
      // Avoid resetting animation every frame while cursor presses continuously
      if (now < prevExpiry - 60) continue;

      const expiry = now + 460;
      this.flashExpiry.set(id, expiry);

      const esc = CSS.escape ? CSS.escape(id) : id;
      const nodes = this.dom.gridBody.querySelectorAll(`[data-task-id="${esc}"]`);
      nodes.forEach((node) => {
        node.classList.remove('is-hit-flash');
        void node.offsetWidth;
        node.classList.add('is-hit-flash');
      });

      clearTimeout(this.flashTimers.get(id));
      this.flashTimers.set(
        id,
        setTimeout(() => {
          if ((this.flashExpiry.get(id) || 0) <= Date.now()) {
            this.flashExpiry.delete(id);
            this.dom.gridBody
              .querySelectorAll(`[data-task-id="${esc}"].is-hit-flash`)
              .forEach((n) => n.classList.remove('is-hit-flash'));
          }
        }, 480)
      );
    }
  }

  _isFlashing(taskId) {
    const exp = this.flashExpiry.get(taskId);
    return Boolean(exp && exp > Date.now());
  }

  // -------------------------------------------------------------------------
  // Scroll, Keyboard Splitter, Wheel Zoom/Pan & Synchronized Hover
  // -------------------------------------------------------------------------
  _bindScrollAndSplitter() {
    const { viewport, headWrap, ltHeadWrap, ltBodyWrap, splitter, workspace } =
      this.dom;

    viewport.addEventListener('scroll', () => {
      headWrap.scrollLeft = viewport.scrollLeft;
      if (this.dom.loadGridWrap) this.dom.loadGridWrap.scrollLeft = viewport.scrollLeft;
      ltBodyWrap.scrollTop = viewport.scrollTop;
      if (!this.drag) {
        this._maybeExtendRange();
      }
    });

    ltBodyWrap.addEventListener('scroll', () => {
      if (ltHeadWrap) {
        ltHeadWrap.scrollLeft = ltBodyWrap.scrollLeft;
      }
    });

    ltBodyWrap.addEventListener(
      'wheel',
      (e) => {
        if (e.shiftKey) {
          if (Math.abs(e.deltaY) > 0 && Math.abs(e.deltaX) === 0) {
            ltBodyWrap.scrollLeft += e.deltaY;
            e.preventDefault();
          }
          return;
        }
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && Math.abs(e.deltaY) > 0) {
          viewport.scrollTop += e.deltaY;
          e.preventDefault();
        }
      },
      { passive: false }
    );

    // Full-height splitter (pointer + keyboard ArrowLeft/ArrowRight ±20px)
    if (splitter && workspace) {
      let resizing = false;
      let startX = 0;
      let startW = this.ltPanelWidth;

      splitter.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        resizing = true;
        startX = e.clientX;
        startW = this.ltPanelWidth;
        splitter.setPointerCapture(e.pointerId);
        document.body.classList.add('is-col-resizing');
        e.preventDefault();
      });

      splitter.addEventListener('pointermove', (e) => {
        if (!resizing) return;
        this.ltPanelWidth = clamp(
          Math.round(startW + (e.clientX - startX)),
          160,
          this._getMaxPanelWidth()
        );
        this._applyColumnWidths();
      });

      const endResize = () => {
        if (!resizing) return;
        resizing = false;
        document.body.classList.remove('is-col-resizing');
      };
      splitter.addEventListener('pointerup', endResize);
      splitter.addEventListener('pointercancel', endResize);

      splitter.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.key === 'ArrowRight' ? 20 : -20;
          this.ltPanelWidth = clamp(
            this.ltPanelWidth + delta,
            160,
            this._getMaxPanelWidth()
          );
          this._applyColumnWidths();
        }
      });
    }
  }

  _bindWheelZoomPan() {
    const { viewport, headWrap } = this.dom;

    viewport.addEventListener(
      'wheel',
      (e) => {
        // Ctrl/Cmd + wheel (and trackpad pinch): smooth cursor-anchored zoom
        if (e.ctrlKey || e.metaKey) {
          if (!this.visibleDays.length) return;
          e.preventDefault();

          if (this.scale !== 'day') {
            if (e.deltaY !== 0) {
              this.zoom(e.deltaY < 0 ? 1 : -1);
            }
            return;
          }

          const rect = viewport.getBoundingClientRect();
          const cursorRelX = clamp(e.clientX - rect.left, 0, viewport.clientWidth);
          const colFloat = (viewport.scrollLeft + cursorRelX) / this.dayWidth;
          const anchorIdx = clamp(
            Math.floor(colFloat),
            0,
            this.visibleDays.length - 1
          );
          const subFrac = colFloat - anchorIdx;
          const anchorDay = this.visibleDays[anchorIdx].dayNum;

          const factor = Math.exp(-e.deltaY * 0.0025);
          let nextW = Math.round(this.dayWidth * factor);
          if (nextW === this.dayWidth && e.deltaY !== 0) {
            nextW += e.deltaY < 0 ? 2 : -2;
          }
          nextW = clamp(nextW, MIN_DAY_WIDTH, MAX_DAY_WIDTH);
          if (nextW === this.dayWidth) return;

          this.dayWidth = nextW;
          this.dayScaleWidth = nextW;
          this.dayWidthCustomized = true;
          this.cb.onViewPrefsChange?.(this.getViewPrefs());
          this.render();

          let newIdx = findDayColumn(anchorDay, this.visibleDays);
          if (newIdx === -1) {
            newIdx = findNearestColumnAtOrAfter(anchorDay, this.visibleDays);
          }
          const targetScroll = Math.round(
            (newIdx + subFrac) * this.dayWidth - cursorRelX
          );
          viewport.scrollLeft = Math.max(0, targetScroll);
          headWrap.scrollLeft = viewport.scrollLeft;
          return;
        }

        // Shift + wheel: horizontal pan
        if (e.shiftKey && Math.abs(e.deltaY) > 0 && Math.abs(e.deltaX) === 0) {
          e.preventDefault();
          viewport.scrollLeft += e.deltaY;
        }
      },
      { passive: false }
    );
  }

  _bindHoverSync() {
    const { ltBody, gridBody } = this.dom;

    const setHover = (taskId, bandKey) => {
      if (this.hoveredTaskId !== taskId) {
        this.hoveredTaskId = taskId;
        ltBody.querySelectorAll('.is-hovered').forEach((n) =>
          n.classList.remove('is-hovered')
        );
        gridBody.querySelectorAll('.is-hovered').forEach((n) =>
          n.classList.remove('is-hovered')
        );
        if (taskId) {
          const esc = CSS.escape ? CSS.escape(taskId) : taskId;
          ltBody
            .querySelectorAll(`.lt-item[data-task-id="${esc}"]`)
            .forEach((n) => n.classList.add('is-hovered'));
          gridBody
            .querySelectorAll(`[data-task-id="${esc}"]`)
            .forEach((n) => n.classList.add('is-hovered'));
        }
      }

      if (this.hoveredBandKey !== bandKey) {
        this.hoveredBandKey = bandKey;
        ltBody.querySelectorAll('.is-band-hovered').forEach((n) =>
          n.classList.remove('is-band-hovered')
        );
        gridBody.querySelectorAll('.is-band-hovered').forEach((n) =>
          n.classList.remove('is-band-hovered')
        );
        if (bandKey) {
          const escB = CSS.escape ? CSS.escape(bandKey) : bandKey;
          ltBody
            .querySelectorAll(`.lt-row[data-band-key="${escB}"]`)
            .forEach((n) => n.classList.add('is-band-hovered'));
          gridBody
            .querySelectorAll(`.g-band[data-band-key="${escB}"]`)
            .forEach((n) => n.classList.add('is-band-hovered'));
        }
      }
    };

    this._clearHover = () => setHover(null, null);

    ltBody.addEventListener('pointermove', (e) => {
      if (this.drag?.active) return;
      const itemEl = e.target.closest('[data-task-id]');
      const rowEl = e.target.closest('.lt-row[data-band-key]');
      setHover(itemEl?.dataset.taskId || null, rowEl?.dataset.bandKey || null);
    });
    ltBody.addEventListener('pointerleave', () => setHover(null, null));

    gridBody.addEventListener('pointermove', (e) => {
      if (this.drag?.active) return;
      const barEl = e.target.closest('[data-task-id]');
      const taskId = barEl?.dataset.taskId || null;

      const rect = gridBody.getBoundingClientRect();
      const relY = e.clientY - rect.top;
      let bandKey = null;
      for (const row of this.rowLayouts) {
        if (relY >= row.y && relY < row.y + row.height) {
          for (const b of row.bands) {
            if (relY >= b.y && relY < b.y + b.height) {
              bandKey = b.bandKey || null;
              break;
            }
          }
          break;
        }
      }
      setHover(taskId, bandKey);
    });
    gridBody.addEventListener('pointerleave', () => setHover(null, null));
  }

  // -------------------------------------------------------------------------
  // Pointer Events (Selection, Drag, Resize, Left-Grip Reorder, Double-Click)
  // -------------------------------------------------------------------------
  _blurActiveControl() {
    const ae = document.activeElement;
    if (ae && ae !== document.body && typeof ae.blur === 'function') {
      ae.blur();
    }
  }

  _startLeftGripDrag(task, e, { splitSingleItem = false } = {}) {
    if (!this.canEdit || e.button !== 0) return;
    e.stopPropagation();
    this._blurActiveControl();

    if (this.selectedTaskId !== task.id) {
      this.selectedTaskId = task.id;
      this.cb.onSelect?.(task.id);
      this._updateSelectionClasses();
    }

    const origStartDay = parseIsoDay(task.start_date);
    if (origStartDay === null) return;
    const origEndDay = endDay(origStartDay, task.duration_days, this.holidaySet);

    const initialSpec = {
      taskId: task.id,
      mode: 'move',
      startDay: origStartDay,
      durationDays: task.duration_days,
      rowIndex: task.parent_id ? undefined : task.row_index,
      laneIndex: task.parent_id ? task.lane_index : undefined,
      insert: false,
    };

    this.drag = {
      pointerId: e.pointerId,
      taskId: task.id,
      mode: 'reorder',
      splitSingleItem: Boolean(splitSingleItem),
      verticalOnly: true,
      startX: e.clientX,
      startY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      startScrollLeft: this.dom.viewport.scrollLeft,
      startScrollTop: this.dom.viewport.scrollTop,
      active: false,
      origTasks: cloneTasks(this.board.tasks),
      origTask: { ...task },
      origStartDay,
      origEndDay,
      origStartCol: 0,
      origEndCol: 0,
      baseRowLayouts: null,
      childSpareVisible: false,
      reorderOrigIndex: task.parent_id ? task.lane_index : task.row_index,
      reorderTargetIndex: task.parent_id ? task.lane_index : task.row_index,
      reorderInsertSlot: null,
      lastValidSpec: initialSpec,
      lastValidPayload: null,
      lastValidTasks: null,
    };
  }

  _bindPointerEvents() {
    const { gridBody, ltBody } = this.dom;

    // Clicking empty space in left table also deselects cleanly
    ltBody.addEventListener('click', (e) => {
      if (e.target.closest('[data-task-id], button, .lt-drag-grip')) return;
      this._blurActiveControl();
      if (this.selectedTaskId !== null) {
        this.selectedTaskId = null;
        this.cb.onSelect?.(null);
        this._updateSelectionClasses();
      }
    });

    gridBody.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('.g-expand-btn, .status-icon.is-clickable')) return;

      this._blurActiveControl();

      const linkEl = e.target.closest('.g-link-handle');
      if (linkEl && this.canEdit) {
        const fromId = linkEl.closest('[data-task-id]')?.dataset.taskId;
        if (fromId && this.board.tasks.some((item) => item.id === fromId)) {
          e.preventDefault();
          this._startLinkDrag(fromId, e);
        }
        return;
      }

      const handleEl = e.target.closest('.g-handle-l, .g-handle-r');
      const barEl = e.target.closest('[data-task-id]');
      if (!barEl) {
        if (this.selectedTaskId !== null) {
          this.selectedTaskId = null;
          this.cb.onSelect?.(null);
          this._updateSelectionClasses();
        }
        return;
      }

      const taskId = barEl.dataset.taskId;
      const task = this.board.tasks.find((item) => item.id === taskId);
      if (!task) return; // archived tasks are read-only & non-draggable

      if (this.canEdit && shouldToggleMultiSelect(e, this.multiSelected.size)) {
        // Add to / take from the selection of several tasks; no drag starts from this press.
        e.preventDefault();
        this._toggleMultiSelected(taskId);
        return;
      }
      if (this.multiSelected.size > 0) this.setMultiSelected([], { notify: true });

      if (this.selectedTaskId !== taskId) {
        this.selectedTaskId = taskId;
        this.cb.onSelect?.(taskId);
        this._updateSelectionClasses();
      }

      if (!this.canEdit) return;

      let mode = 'move';
      if (handleEl?.classList.contains('g-handle-l')) mode = 'resize_left';
      else if (handleEl?.classList.contains('g-handle-r')) mode = 'resize_right';

      if (
        task.kind === 'group' &&
        mode === 'move' &&
        !e.target.closest('.g-group-head, .g-group-collapsed')
      ) {
        return;
      }

      const origStartDay = parseIsoDay(task.start_date);
      if (origStartDay === null) return;
      const origEndDay = endDay(origStartDay, task.duration_days, this.holidaySet);
      const span = mapSpanToColumns(origStartDay, origEndDay, this.visibleDays);
      if (!span) return;

      const initialSpec = {
        taskId,
        mode,
        startDay: origStartDay,
        durationDays: task.duration_days,
        rowIndex: task.parent_id ? undefined : task.row_index,
        laneIndex: task.parent_id ? task.lane_index : undefined,
      };

      this.drag = {
        pointerId: e.pointerId,
        taskId,
        mode,
        verticalOnly: false,
        startX: e.clientX,
        startY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        startScrollLeft: this.dom.viewport.scrollLeft,
        startScrollTop: this.dom.viewport.scrollTop,
        active: false,
        origTasks: cloneTasks(this.board.tasks),
        origTask: { ...task },
        origStartDay,
        origEndDay,
        origStartCol: span.startCol,
        origEndCol: span.endCol,
        baseRowLayouts: null,
        childSpareVisible: false,
        lastValidSpec: initialSpec,
        lastValidPayload: null,
        lastValidTasks: null,
      };
      if (e.pointerType === 'touch') {
        // No modifier keys on a touch screen: holding a task still starts the selection.
        clearTimeout(this._longPressTimer);
        const pointerId = e.pointerId;
        this._longPressTimer = setTimeout(() => {
          const drag = this.drag;
          if (!drag || drag.pointerId !== pointerId || drag.active || drag.taskId !== taskId) return;
          this.drag = null;
          this._lastDragEndAt = Date.now();
          this._toggleMultiSelected(taskId);
        }, LONG_PRESS_MS);
      }
    });

    window.addEventListener('pointermove', (e) => {
      if (this.linkDrag && e.pointerId === this.linkDrag.pointerId) {
        this._onLinkDragMove(e);
        return;
      }
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      this._onDragMove(e);
    });

    const onEnd = (e) => {
      if (this.linkDrag && e.pointerId === this.linkDrag.pointerId) {
        this._onLinkDragEnd(e, e.type === 'pointercancel');
        return;
      }
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      this._onDragEnd(e.type === 'pointercancel');
    };
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);

    gridBody.addEventListener('dblclick', (e) => {
      if (e.target.closest('.g-expand-btn, .status-icon.is-clickable')) return;
      // Two quick selection clicks are not a request to open the task.
      if (e.ctrlKey || e.metaKey || e.shiftKey || this.multiSelected.size > 0) return;
      const target = e.target.closest('[data-task-id]');
      if (!target) return;
      const taskId = target.dataset.taskId;
      const task =
        this.board.tasks.find((item) => item.id === taskId) ||
        this.board.archived_tasks.find((item) => item.id === taskId);
      if (!task) return;
      if (
        !task.archived_at &&
        task.kind === 'group' &&
        !e.target.closest('.g-group-head, .g-group-collapsed')
      ) {
        return;
      }
      e.stopPropagation();
      this.cb.onOpenDetail?.(taskId);
    });
  }

  _resolveDropTargetBandKey(rows, task, rowIndex, laneIndex) {
    if (!task.parent_id) {
      const r = rows.find((item) => item.rowIndex === rowIndex);
      if (!r) return null;
      return r.bands[0]?.bandKey || null;
    }
    const parentRow = rows.find((r) =>
      r.groups.some((g) => g.id === task.parent_id)
    );
    if (!parentRow) return null;
    const laneBand = parentRow.bands.find(
      (b) => (b.kind === 'lane' || b.kind === 'drop-lane') && b.laneIndex === laneIndex
    );
    return laneBand?.bandKey || `r:${parentRow.rowIndex}:l:${laneIndex}`;
  }

  _stepDragAutoScroll() {
    this._dragAutoScrollRaf = null;
    const drag = this.drag;
    if (!drag || !drag.active) return;

    const vp = this.dom.viewport;
    const rect = vp.getBoundingClientRect();
    const edge = 36;
    const step = 10;
    let dxScroll = 0;
    let dyScroll = 0;

    if (!drag.verticalOnly) {
      if (drag.lastClientX < rect.left + edge) dxScroll = -step;
      else if (drag.lastClientX > rect.right - edge) dxScroll = step;
    }
    if (drag.lastClientY < rect.top + edge) dyScroll = -step;
    else if (drag.lastClientY > rect.bottom - edge) dyScroll = step;

    if (dxScroll !== 0 || dyScroll !== 0) {
      if (dxScroll !== 0) {
        vp.scrollLeft = Math.max(0, vp.scrollLeft + dxScroll);
        this.dom.headWrap.scrollLeft = vp.scrollLeft;
      }
      if (dyScroll !== 0) {
        vp.scrollTop = Math.max(0, vp.scrollTop + dyScroll);
        this.dom.ltBodyWrap.scrollTop = vp.scrollTop;
      }
      this._onDragMove({
        clientX: drag.lastClientX,
        clientY: drag.lastClientY,
        pointerId: drag.pointerId,
      });
    }

    if (this.drag && this.drag.active) {
      this._dragAutoScrollRaf = requestAnimationFrame(() =>
        this._stepDragAutoScroll()
      );
    }
  }

  _stopDragAutoScroll() {
    if (this._dragAutoScrollRaf !== null) {
      cancelAnimationFrame(this._dragAutoScrollRaf);
      this._dragAutoScrollRaf = null;
    }
  }

  _updateReorderDropLineDom() {
    const { ltBody, gridBody } = this.dom;
    for (const container of [ltBody, gridBody]) {
      let line = container.querySelector('.reorder-drop-line');
      if (this.reorderLineY === null) {
        line?.remove();
        continue;
      }
      if (!line) {
        line = el('div', 'reorder-drop-line');
        container.appendChild(line);
      }
      line.style.top = `${Math.max(2, Math.round(this.reorderLineY))}px`;
    }
  }

  _onDragMove(e) {
    const drag = this.drag;
    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.active) {
      if (drag.mode === 'reorder') {
        if (
          !shouldActivateLeftReorderDrag({
            dx,
            dy,
            splitSingleItem: drag.splitSingleItem,
          })
        ) {
          return;
        }
      } else if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) {
        return;
      }
      drag.active = true;
      this._clearHover?.();
      document.body.classList.add('is-dragging');
      if (drag.mode !== 'move' && drag.mode !== 'reorder') {
        document.body.classList.add('is-resizing-bar');
      }

      // Freeze base layout WITHOUT adding extra vertical bands (zero jump!)
      const baseLayout = this._computeRowLayout(drag.origTasks);
      drag.baseRowLayouts = baseLayout.rows.filter((r) => !r.isArchivedSection);
      drag.baseTopRowCount = drag.baseRowLayouts.filter((r) => !r.isSpareRow).length;
      if (drag.mode === 'reorder') {
        this.reorderingBandKey = this._resolveDropTargetBandKey(
          drag.baseRowLayouts,
          drag.origTask,
          drag.origTask.row_index,
          drag.origTask.lane_index
        );
        this._renderBody(drag.origTasks);
      } else if (!drag.verticalOnly) {
        this._updateDragDatePill(
          drag.taskId,
          drag.origStartDay,
          drag.origTask.duration_days
        );
      }
      if (this._dragAutoScrollRaf === null) {
        this._dragAutoScrollRaf = requestAnimationFrame(() =>
          this._stepDragAutoScroll()
        );
      }
    }

    if (drag.mode === 'reorder') {
      const rect = this.dom.gridBody.getBoundingClientRect();
      const relY = e.clientY - rect.top;

      if (!drag.origTask.parent_id) {
        const realRows = drag.baseRowLayouts.filter((r) => !r.isSpareRow);
        const n = realRows.length;
        if (n === 0) return;
        const origIdx = realRows.findIndex(
          (r) => r.rowIndex === drag.origTask.row_index
        );
        if (origIdx === -1) return;
        if (!drag.splitSingleItem && n <= 1) return;

        let insertSlot = n;
        for (let i = 0; i < n; i++) {
          if (relY < realRows[i].y + realRows[i].height / 2) {
            insertSlot = i;
            break;
          }
        }
        const lineY =
          insertSlot === 0
            ? Math.max(2, realRows[0].y)
            : insertSlot >= n
              ? realRows[n - 1].y + realRows[n - 1].height - 2
              : realRows[insertSlot].y - 1;

        if (drag.splitSingleItem) {
          drag.reorderOrigIndex = origIdx;
          drag.reorderInsertSlot = insertSlot;
          drag.reorderTargetIndex = insertSlot;
          this.reorderLineY = lineY;
          this._updateReorderDropLineDom();
          return;
        }

        const targetIndex =
          insertSlot === origIdx || insertSlot === origIdx + 1
            ? origIdx
            : insertSlot > origIdx
              ? insertSlot - 1
              : insertSlot;

        drag.reorderOrigIndex = origIdx;
        drag.reorderTargetIndex = targetIndex;
        this.reorderLineY = targetIndex === origIdx ? null : lineY;
        this._updateReorderDropLineDom();
      } else {
        const parentRow = drag.baseRowLayouts.find((r) =>
          r.groups.some((g) => g.id === drag.origTask.parent_id)
        );
        if (!parentRow || parentRow.lanesCount === 0) return;
        const n = parentRow.lanesCount;
        if (!drag.splitSingleItem && n <= 1) return;
        const origIdx = drag.origTask.lane_index;
        const lanesTopY = parentRow.y + this.metrics.groupHeaderH;

        let insertSlot = n;
        for (let i = 0; i < n; i++) {
          if (relY < lanesTopY + (i + 0.5) * this.metrics.laneH) {
            insertSlot = i;
            break;
          }
        }
        const lineY =
          insertSlot === 0
            ? Math.max(2, lanesTopY)
            : lanesTopY + insertSlot * this.metrics.laneH - 1;

        if (drag.splitSingleItem) {
          drag.reorderOrigIndex = origIdx;
          drag.reorderInsertSlot = insertSlot;
          drag.reorderTargetIndex = insertSlot;
          this.reorderLineY = lineY;
          this._updateReorderDropLineDom();
          return;
        }

        const targetIndex =
          insertSlot === origIdx || insertSlot === origIdx + 1
            ? origIdx
            : insertSlot > origIdx
              ? insertSlot - 1
              : insertSlot;

        drag.reorderOrigIndex = origIdx;
        drag.reorderTargetIndex = targetIndex;
        this.reorderLineY = targetIndex === origIdx ? null : lineY;
        this._updateReorderDropLineDom();
      }
      return;
    }

    const scrollDx = this.dom.viewport.scrollLeft - drag.startScrollLeft;
    const totalDx = dx + scrollDx;
    const dCol = Math.round(totalDx / this.dayWidth);

    let newStartDay = drag.origStartDay;
    let newDuration = drag.origTask.duration_days;
    let newRowIndex = drag.origTask.row_index;
    let newLaneIndex = drag.origTask.lane_index;
    let wantInsert = false;
    let insertLineY = null;
    let fallbackInsert = null;

    const maxCol = Math.max(0, this.visibleDays.length - 1);
    let renderDragOpts = {};

    if (drag.mode === 'move') {
      if (!drag.verticalOnly) {
        const targetCol = clamp(drag.origStartCol + dCol, 0, maxCol);
        let candidateDay = this.visibleDays[targetCol].dayNum;
        if (!isWorkingDay(candidateDay, this.holidaySet)) {
          candidateDay =
            dCol >= 0
              ? nextWorkingDay(candidateDay, this.holidaySet)
              : prevWorkingDay(candidateDay, this.holidaySet);
        }
        newStartDay = candidateDay;
      }

      const rect = this.dom.gridBody.getBoundingClientRect();
      const relY = e.clientY - rect.top;

      if (!drag.origTask.parent_id) {
        const realRows = drag.baseRowLayouts.filter((r) => !r.isSpareRow);
        const drop = resolveTopVerticalDrop(realRows, relY);
        const ownRow = drag.origTask.row_index;
        const peerCount = drag.origTasks.filter(
          (t) => !t.parent_id && t.row_index === ownRow
        ).length;
        const intent = resolveVerticalMoveIntent({
          drop,
          ownIndex: ownRow,
          peerCount,
          dx,
          dy,
        });
        if (intent.insert) {
          wantInsert = true;
          newRowIndex = intent.targetIndex;
          insertLineY = intent.lineY;
        } else {
          newRowIndex = intent.targetIndex;
          if (intent.fallback) {
            fallbackInsert = {
              rowIndex: intent.fallback.index,
              lineY: intent.fallback.lineY,
            };
          }
        }
        renderDragOpts = { minRowCount: drag.baseTopRowCount };
      } else {
        const parentRow = drag.baseRowLayouts.find((r) =>
          r.groups.some((g) => g.id === drag.origTask.parent_id)
        );
        if (parentRow && parentRow.lanesCount > 0) {
          const lanesTopY = parentRow.y + this.metrics.groupHeaderH;
          const drop = resolveChildVerticalDrop({
            lanesTopY,
            laneH: this.metrics.laneH,
            lanesCount: parentRow.lanesCount,
            relY,
          });
          const ownLane = drag.origTask.lane_index;
          const peerCount = drag.origTasks.filter(
            (t) => t.parent_id === drag.origTask.parent_id && t.lane_index === ownLane
          ).length;
          const intent = resolveVerticalMoveIntent({
            drop,
            ownIndex: ownLane,
            peerCount,
            dx,
            dy,
          });
          if (intent.insert) {
            wantInsert = true;
            newLaneIndex = intent.targetIndex;
            insertLineY = intent.lineY;
          } else {
            newLaneIndex = intent.targetIndex;
            if (intent.fallback) {
              fallbackInsert = {
                laneIndex: intent.fallback.index,
                lineY: intent.fallback.lineY,
              };
            }
          }
          renderDragOpts = {
            minLanesForGroup: {
              id: drag.origTask.parent_id,
              count: parentRow.lanesCount,
            },
          };
        }
      }
    } else if (drag.mode === 'resize_right') {
      const targetEndCol = clamp(drag.origEndCol + dCol, drag.origStartCol, maxCol);
      const targetEndDay = this.visibleDays[targetEndCol].dayNum;
      newDuration = Math.max(
        1,
        workingDaysInclusive(drag.origStartDay, targetEndDay, this.holidaySet)
      );
    } else if (drag.mode === 'resize_left') {
      const targetStartCol = clamp(
        drag.origStartCol + dCol,
        0,
        drag.origEndCol
      );
      let candidateStart = this.visibleDays[targetStartCol].dayNum;
      if (!isWorkingDay(candidateStart, this.holidaySet)) {
        candidateStart =
          dCol >= 0
            ? nextWorkingDay(candidateStart, this.holidaySet)
            : prevWorkingDay(candidateStart, this.holidaySet);
      }
      if (candidateStart > drag.origEndDay) {
        candidateStart = drag.origEndDay;
      }
      newStartDay = candidateStart;
      newDuration = Math.max(
        1,
        workingDaysInclusive(newStartDay, drag.origEndDay, this.holidaySet)
      );
    }

    const targetSpec = {
      taskId: drag.taskId,
      mode: drag.mode,
      startDay: newStartDay,
      durationDays: newDuration,
      rowIndex: drag.origTask.parent_id ? undefined : newRowIndex,
      laneIndex: drag.origTask.parent_id ? newLaneIndex : undefined,
      insert: wantInsert,
    };

    let solved = findNearestValidMove(
      drag.origTasks,
      this.holidaySet,
      drag.lastValidSpec,
      targetSpec
    );

    // Smart fallback: when dragging vertically into the middle of another row/lane and merge
    // could not reach that target row/lane (whether blocked directly by TASK_OVERLAP or by
    // OUTSIDE_PARENT + overlap on the target lane), automatically promote to inserting!
    if (
      drag.mode === 'move' &&
      !wantInsert &&
      fallbackInsert &&
      solved.blocked &&
      (solved.error_code === 'TASK_OVERLAP' || solved.error_code === 'OUTSIDE_PARENT')
    ) {
      const isDifferentRowOrLane = drag.origTask.parent_id
        ? newLaneIndex !== drag.origTask.lane_index
        : newRowIndex !== drag.origTask.row_index;
      const reachedRequestedRowOrLane = Boolean(
        solved.result &&
          (drag.origTask.parent_id
            ? solved.result.spec.laneIndex === newLaneIndex
            : solved.result.spec.rowIndex === newRowIndex)
      );
      if (isDifferentRowOrLane && !reachedRequestedRowOrLane) {
        const fbSpec = {
          ...targetSpec,
          rowIndex: drag.origTask.parent_id ? undefined : fallbackInsert.rowIndex,
          laneIndex: drag.origTask.parent_id ? fallbackInsert.laneIndex : undefined,
          insert: true,
        };
        const fbSolved = findNearestValidMove(
          drag.origTasks,
          this.holidaySet,
          drag.lastValidSpec,
          fbSpec
        );
        if (fbSolved.result) {
          solved = fbSolved;
          wantInsert = true;
          insertLineY = fallbackInsert.lineY;
        }
      }
    }

    if (solved.result) {
      drag.lastValidSpec = solved.result.spec;
      drag.lastValidPayload = solved.result.movePayload;
      drag.lastValidTasks = solved.result.tasks;

      if (drag.mode === 'move' && solved.result.spec.insert) {
        if (insertLineY !== null) {
          drag.lastInsertLineY = insertLineY;
        }
        const effectiveLineY =
          insertLineY !== null ? insertLineY : (drag.lastInsertLineY ?? null);
        const orderChanged = !this._tasksOrderEqual(
          drag.origTasks,
          solved.result.tasks
        );
        this.dropTargetBandKey = null;
        this.reorderLineY = orderChanged ? effectiveLineY : null;
        const previewTasks = buildInsertDragPreviewTasks(
          drag.origTasks,
          this.holidaySet,
          {
            taskId: drag.taskId,
            startDay: solved.result.spec.startDay,
            durationDays: solved.result.spec.durationDays,
          }
        );
        this._renderBody(previewTasks, renderDragOpts);
        this._updateReorderDropLineDom();
      } else {
        drag.lastInsertLineY = null;
        this.reorderLineY = null;
        this._updateReorderDropLineDom();
        if (drag.mode === 'move') {
          this.dropTargetBandKey = this._resolveDropTargetBandKey(
            drag.baseRowLayouts,
            drag.origTask,
            solved.result.spec.rowIndex,
            solved.result.spec.laneIndex
          );
        }
        this._renderBody(solved.result.tasks, renderDragOpts);
      }

      if (!drag.verticalOnly) {
        this._updateDragDatePill(
          drag.taskId,
          solved.result.spec.startDay,
          solved.result.spec.durationDays
        );
      }
    }

    if (solved.blocked && solved.blockingIds?.length) {
      this.flashBlockingTasks(solved.blockingIds);
    }
  }

  _tasksOrderEqual(aTasks, bTasks) {
    if (!Array.isArray(aTasks) || !Array.isArray(bTasks) || aTasks.length !== bTasks.length) {
      return false;
    }
    const bMap = new Map(bTasks.map((t) => [t.id, t]));
    for (const a of aTasks) {
      const b = bMap.get(a.id);
      if (!b) return false;
      if (a.row_index !== b.row_index || a.lane_index !== b.lane_index) {
        return false;
      }
    }
    return true;
  }

  _tasksLayoutEqual(aTasks, bTasks) {
    if (!Array.isArray(aTasks) || !Array.isArray(bTasks) || aTasks.length !== bTasks.length) {
      return false;
    }
    const bMap = new Map(bTasks.map((t) => [t.id, t]));
    for (const a of aTasks) {
      const b = bMap.get(a.id);
      if (!b) return false;
      if (
        a.start_date !== b.start_date ||
        a.duration_days !== b.duration_days ||
        a.row_index !== b.row_index ||
        a.lane_index !== b.lane_index
      ) {
        return false;
      }
    }
    return true;
  }

  _onDragEnd(cancelled) {
    clearTimeout(this._longPressTimer);
    const drag = this.drag;
    this.drag = null;
    this.dropTargetBandKey = null;
    this.reorderLineY = null;
    this.reorderingBandKey = null;
    this._stopDragAutoScroll();
    this._updateReorderDropLineDom();
    document.body.classList.remove('is-dragging', 'is-resizing-bar');
    this._hideDragDatePill();

    if (!drag || !drag.active) return;

    this._lastDragEndAt = Date.now();

    if (drag.mode === 'reorder') {
      if (!cancelled && drag.splitSingleItem && Number.isInteger(drag.reorderInsertSlot)) {
        const preview = applyDragPreview(drag.origTasks, this.holidaySet, {
          taskId: drag.taskId,
          mode: 'move',
          startDay: drag.origStartDay,
          durationDays: drag.origTask.duration_days,
          rowIndex: drag.origTask.parent_id ? undefined : drag.reorderInsertSlot,
          laneIndex: drag.origTask.parent_id ? drag.reorderInsertSlot : undefined,
          insert: true,
        });
        if (preview.ok && !this._tasksLayoutEqual(drag.origTasks, preview.tasks)) {
          this._renderBody(preview.tasks);
          this.cb.onCommitMove?.(preview.movePayload, drag.origTasks);
          return;
        }
        this._renderBody(drag.origTasks);
        return;
      }
      if (
        !cancelled &&
        Number.isInteger(drag.reorderTargetIndex) &&
        drag.reorderTargetIndex !== drag.reorderOrigIndex
      ) {
        const preview = applyReorderPreview(
          drag.origTasks,
          drag.taskId,
          drag.reorderTargetIndex
        );
        if (preview.ok) {
          this._renderBody(preview.tasks);
          this.cb.onCommitReorder?.(preview.reorderPayload, drag.origTasks);
          return;
        }
      }
      this._renderBody(drag.origTasks);
      return;
    }

    const payload = drag.lastValidPayload;
    const changed =
      !cancelled &&
      payload &&
      drag.lastValidTasks &&
      !this._tasksLayoutEqual(drag.origTasks, drag.lastValidTasks);

    if (changed) {
      this._renderBody(drag.lastValidTasks || this.board.tasks);
      this.cb.onCommitMove?.(payload, drag.origTasks);
    } else {
      this._renderBody(drag.origTasks);
    }
  }

  _updateDragDatePill(taskId, startDay, durationDays) {
    const pill = this.dom.dragDatePill;
    if (!pill) return;
    const endDayNum = endDay(startDay, durationDays, this.holidaySet);
    pill.textContent = formatDragPillText(startDay, endDayNum, durationDays);
    pill.classList.add('is-visible');

    const esc = CSS.escape ? CSS.escape(taskId) : taskId;
    const barEl = this.dom.gridBody.querySelector(`[data-task-id="${esc}"]`);
    const container = pill.offsetParent;
    if (!barEl || !container) return;

    const barRect = barEl.getBoundingClientRect();
    const contRect = container.getBoundingClientRect();
    const pillW = pill.offsetWidth || 120;
    const pillH = pill.offsetHeight || 24;

    const barCenterX = barRect.left - contRect.left + barRect.width / 2;
    const leftPx = clamp(
      Math.round(barCenterX - pillW / 2),
      6,
      Math.max(6, contRect.width - pillW - 6)
    );

    let topPx = Math.round(barRect.top - contRect.top - pillH - 6);
    if (topPx < 4) {
      topPx = Math.round(barRect.bottom - contRect.top + 6);
    }

    pill.style.left = `${leftPx}px`;
    pill.style.top = `${topPx}px`;
  }

  _hideDragDatePill() {
    const pill = this.dom.dragDatePill;
    if (!pill) return;
    pill.classList.remove('is-visible');
  }

  // -------------------------------------------------------------------------
  // Public State Setters, Scales & Navigation (A5)
  // -------------------------------------------------------------------------
  getViewPrefs() {
    return {
      scale: this.scale,
      dayWidth: this.dayScaleWidth,
      dayWidthCustomized: this.dayWidthCustomized,
      hideWeekends: this.hideWeekends,
      hideHolidays: this.hideHolidays,
    };
  }

  applyViewPrefs(prefs = {}) {
    if (prefs.scale && SCALE_PRESETS[prefs.scale]) {
      this.scale = prefs.scale;
    }
    const resolved = resolveViewPrefs(prefs, this.uiScale);
    this.dayScaleWidth = resolved.dayScaleWidth;
    this.dayWidthCustomized = resolved.dayWidthCustomized;
    if (typeof prefs.hideWeekends === 'boolean') {
      this.hideWeekends = prefs.hideWeekends;
    }
    if (typeof prefs.hideHolidays === 'boolean') {
      this.hideHolidays = prefs.hideHolidays;
    }
    this.dayWidth =
      this.scale === 'day'
        ? this.dayScaleWidth
        : SCALE_PRESETS[this.scale].defaultWidth;
    const preset = SCALE_PRESETS[this.scale];
    this.rangeStart = addMonthsDay(this.todayDay, preset.rangeBefore);
    this.rangeEnd = addMonthsDay(this.todayDay, preset.rangeAfter);
  }

  setUiScale(scale) {
    const next = normalizeUiScale(scale);
    if (next === this.uiScale) return;
    const centerDay = this.getViewportCenterDay();
    const tr = computeUiScaleTransition({
      nextScale: next,
      currentTimelineScale: this.scale,
      hasSavedColWidths: this.hasSavedColWidths,
      maxPanelWidth: this._getMaxPanelWidth(),
    });
    this.uiScale = tr.uiScale;
    this.metrics = tr.metrics;
    this.dayScaleWidth = tr.dayScaleWidth;
    this.dayWidthCustomized = tr.dayWidthCustomized;
    if (tr.dayWidth !== null) {
      this.dayWidth = tr.dayWidth;
    }
    if (tr.colWidths && tr.ltPanelWidth !== null) {
      this.colWidths = tr.colWidths;
      this.ltPanelWidth = tr.ltPanelWidth;
      this._applyColumnWidths();
    }
    this.cb.onViewPrefsChange?.(this.getViewPrefs());
    this.render();
    if (centerDay !== null) {
      this.scrollToCenterDay(centerDay);
    }
  }

  setScale(nextScale) {
    if (!SCALE_PRESETS[nextScale] || nextScale === this.scale) return;
    const centerDay = this.getViewportCenterDay() ?? this.todayDay;
    this.scale = nextScale;
    const preset = SCALE_PRESETS[nextScale];
    this.dayWidth =
      nextScale === 'day' ? this.dayScaleWidth : preset.defaultWidth;

    const needStart = addMonthsDay(centerDay, preset.rangeBefore);
    const needEnd = addMonthsDay(centerDay, preset.rangeAfter);
    this.rangeStart = Math.min(this.rangeStart, needStart);
    this.rangeEnd = Math.max(this.rangeEnd, needEnd);
    if (nextScale === 'day') {
      // Keep day-scale range tidy around centerDay for crisp rendering
      this.rangeStart = needStart;
      this.rangeEnd = needEnd;
    }

    this.cb.onViewPrefsChange?.(this.getViewPrefs());
    this.render();
    this.scrollToCenterDay(centerDay);
  }

  setData(board, options = {}) {
    this.board = {
      tasks: board.tasks || [],
      dependencies: board.dependencies || [],
      archived_tasks: board.archived_tasks || [],
      users: board.users || [],
      task_types: board.task_types || [],
      holidays: board.holidays || [],
      holiday_names: board.holiday_names || {},
      special_workdays: board.special_workdays || [],
      work_week: board.work_week || null,
      special_workday_names: board.special_workday_names || {},
      conflicts: board.conflicts || {
        out_of_bounds: [],
        overflowing_groups: [],
        overlaps: [],
      },
      timezone: board.timezone || this.board.timezone || 'Asia/Tokyo',
    };
    this.holidaySet = makeCalendarSet(
      this.board.holidays,
      this.board.special_workdays,
      this.board.work_week
    );
    this.holidayNames = this.board.holiday_names || {};
    this.specialWorkdayNames = this.board.special_workday_names || {};
    this.conflictOutOfBounds = new Set(this.board.conflicts.out_of_bounds || []);
    this.conflictOverflowGroups = new Set(
      this.board.conflicts.overflowing_groups || []
    );
    this.conflictOverlaps = new Set(this.board.conflicts.overlaps || []);
    this.userMap = new Map(this.board.users.map((u) => [u.id, u]));
    this.typeMap = new Map(this.board.task_types.map((tp) => [tp.id, tp]));
    this.todayDay = getTodayInTz(this.board.timezone);

    if (options.canEdit !== undefined) this.canEdit = options.canEdit;
    if (options.baselineTasks !== undefined) this.baselineTasks = options.baselineTasks;
    if (options.baselineCalendar !== undefined) {
      const cal = options.baselineCalendar;
      this.baselineHolidaySet = cal
        ? makeCalendarSet(cal.holidays, cal.special_workdays, cal.work_week)
        : null;
    }
    if (options.showLoad !== undefined) this.showLoad = Boolean(options.showLoad);
    if (options.multiSelectedIds !== undefined) {
      const live = new Set(this.board.tasks.map((task) => task.id));
      this.multiSelected = new Set(options.multiSelectedIds.filter((id) => live.has(id)));
    }
    this.baselineDeltas = this.baselineTasks
      ? computeBaselineDeltas(
          this.board.tasks,
          this.baselineTasks,
          this.holidaySet,
          this.baselineHolidaySet || this.holidaySet
        )
      : null;
    if (options.canRestoreSingleTask !== undefined)
      this.canRestoreSingleTask = options.canRestoreSingleTask;
    if (options.showArchived !== undefined)
      this.showArchived = Boolean(options.showArchived);
    if (options.showKanban !== undefined) this.showKanban = Boolean(options.showKanban);
    if (options.selectedTaskId !== undefined)
      this.selectedTaskId = options.selectedTaskId;
    if (options.hideWeekends !== undefined)
      this.hideWeekends = options.hideWeekends;
    if (options.hideHolidays !== undefined)
      this.hideHolidays = options.hideHolidays;
    if (options.legendFilter !== undefined)
      this.legendFilter = options.legendFilter;

    this.render();
  }

  setFilters({ hideWeekends, hideHolidays }) {
    const centerDay = this.getViewportCenterDay();
    if (hideWeekends !== undefined) this.hideWeekends = hideWeekends;
    if (hideHolidays !== undefined) this.hideHolidays = hideHolidays;
    this.cb.onViewPrefsChange?.(this.getViewPrefs());
    this.render();
    if (centerDay !== null) {
      this.scrollToCenterDay(centerDay);
    }
  }

  setLegendFilter(filter) {
    this.legendFilter = filter || null;
    this._renderBody(this.board.tasks);
  }

  setSelectedTask(taskId) {
    this.selectedTaskId = taskId;
    this._updateSelectionClasses();
  }

  fitToday({ preserveSavedDayWidth = false } = {}) {
    this.todayDay = getTodayInTz(this.board.timezone);
    const preset = SCALE_PRESETS[this.scale];
    this.rangeStart = addMonthsDay(this.todayDay, preset.rangeBefore);
    this.rangeEnd = addMonthsDay(this.todayDay, preset.rangeAfter);

    if (this.scale === 'day') {
      if (preserveSavedDayWidth) {
        this.dayWidth = this.dayScaleWidth;
      } else {
        // Fit ~2 weeks before today + ~4 weeks after so past 2 weeks & upcoming month are visible
        const fitStart = this.todayDay - DEFAULT_PAST_DAYS;
        const fitEnd = this.todayDay + 28;
        const fitDays = buildVisibleDays(fitStart, fitEnd, {
          hideWeekends: this.hideWeekends,
          hideHolidays: this.hideHolidays,
          holidaySet: this.holidaySet,
        });
        const vpW = this.dom.viewport.clientWidth || 960;
        const cols = Math.max(10, fitDays.length);
        this.dayWidth = clamp(Math.floor(vpW / cols), 22, 58);
        this.dayScaleWidth = this.dayWidth;
        this.dayWidthCustomized = false;
        this.cb.onViewPrefsChange?.(this.getViewPrefs());
      }
    } else {
      this.dayWidth = preset.defaultWidth;
    }

    this.render();
    if (this.scale === 'day') {
      this.scrollToDayWithOffset(this.todayDay, DEFAULT_PAST_DAYS);
    } else {
      this.scrollToDayAtFraction(this.todayDay, 1 / 3);
    }
  }

  /** Zoom and scroll so every task on the board (first start to last end) is in view. */
  fitAll() {
    let minDay = null;
    let maxDay = null;
    for (const task of this.board.tasks) {
      const s = parseIsoDay(task.start_date);
      if (s === null) continue;
      const e = endDay(s, task.duration_days, this.holidaySet);
      if (minDay === null || s < minDay) minDay = s;
      if (maxDay === null || e > maxDay) maxDay = e;
    }
    if (minDay === null) {
      this.fitToday({ preserveSavedDayWidth: false });
      return;
    }
    const PAD_DAYS = 2;
    const spanDays = buildVisibleDays(minDay - PAD_DAYS, maxDay + PAD_DAYS, {
      hideWeekends: this.hideWeekends,
      hideHolidays: this.hideHolidays,
      holidaySet: this.holidaySet,
    });
    const view = computeFitAllView({
      columnCount: spanDays.length,
      viewportWidth: this.dom.viewport.clientWidth || 960,
      coarseScales: ['week', 'month', 'quarter'].map((scale) => ({
        scale,
        dayWidth: SCALE_PRESETS[scale].defaultWidth,
      })),
    });
    const scaleChanged = view.scale !== this.scale;
    this.scale = view.scale;
    this.dayWidth = view.dayWidth;
    if (view.scale === 'day') {
      this.dayScaleWidth = view.dayWidth;
      this.dayWidthCustomized = true;
    }
    this.rangeStart = addMonthsDay(minDay, -2);
    this.rangeEnd = addMonthsDay(maxDay, 2);
    this.cb.onViewPrefsChange?.(this.getViewPrefs());
    if (scaleChanged) this.cb.onScaleChanged?.(this.scale);
    this.render();
    const col = findNearestColumnAtOrAfter(minDay - PAD_DAYS, this.visibleDays);
    const vp = this.dom.viewport;
    vp.scrollLeft = Math.max(0, Math.round(col * this.dayWidth));
    this.dom.headWrap.scrollLeft = vp.scrollLeft;
  }

  shiftViewportMonths(deltaMonths) {
    const curCenter = this.getViewportCenterDay() ?? this.todayDay;
    const targetCenter = addMonthsDay(curCenter, deltaMonths);
    const preset = SCALE_PRESETS[this.scale];

    const needStart = addMonthsDay(targetCenter, preset.rangeBefore);
    const needEnd = addMonthsDay(targetCenter, preset.rangeAfter);
    let rangeChanged = false;
    if (needStart < this.rangeStart) {
      this.rangeStart = needStart;
      rangeChanged = true;
    }
    if (needEnd > this.rangeEnd) {
      this.rangeEnd = needEnd;
      rangeChanged = true;
    }
    if (rangeChanged) {
      this.render();
    }
    this.scrollToCenterDay(targetCenter);
  }

  zoom(direction) {
    if (this.scale !== 'day') {
      const curIdx = SCALE_ORDER.indexOf(this.scale);
      const nextIdx = clamp(curIdx + (direction > 0 ? 1 : -1), 0, SCALE_ORDER.length - 1);
      if (nextIdx !== curIdx) {
        this.setScale(SCALE_ORDER[nextIdx]);
        this.cb.onScaleChanged?.(this.scale);
      }
      return;
    }

    const centerDay = this.getViewportCenterDay() ?? this.todayDay;
    const nextW = computeNextZoomWidth(this.dayWidth, direction, ZOOM_STEPS);
    if (nextW === this.dayWidth) return;
    this.dayWidth = nextW;
    this.dayScaleWidth = this.dayWidth;
    this.dayWidthCustomized = true;
    this.cb.onViewPrefsChange?.(this.getViewPrefs());
    this.render();
    this.scrollToCenterDay(centerDay);
  }

  scrollToTask(taskId) {
    const task = this.board.tasks.find((item) => item.id === taskId);
    if (!task) return;
    const s = parseIsoDay(task.start_date);
    if (s === null) return;
    const e = endDay(s, task.duration_days, this.holidaySet);
    const mid = Math.floor((s + e) / 2);
    if (s < this.rangeStart + 14 || e > this.rangeEnd - 14) {
      this.rangeStart = Math.min(this.rangeStart, addMonthsDay(s, -2));
      this.rangeEnd = Math.max(this.rangeEnd, addMonthsDay(e, 2));
      this.render();
    }
    this.scrollToCenterDay(mid);
  }

  ensureTaskVisibleX(taskId) {
    const task =
      this.board.tasks.find((item) => item.id === taskId) ||
      this.board.archived_tasks.find((item) => item.id === taskId);
    if (!task) return;
    const s = parseIsoDay(task.start_date);
    if (s === null) return;
    const e = endDay(s, task.duration_days, this.holidaySet);

    if (s < this.rangeStart + 7 || e > this.rangeEnd - 7) {
      this.rangeStart = Math.min(this.rangeStart, addMonthsDay(s, -2));
      this.rangeEnd = Math.max(this.rangeEnd, addMonthsDay(e, 2));
      this.render();
    }

    const span = mapSpanToColumns(s, e, this.visibleDays);
    if (!span) return;

    const vp = this.dom.viewport;
    const barLeft = span.startCol * this.dayWidth;
    const barRight = (span.endCol + 1) * this.dayWidth;
    const viewLeft = vp.scrollLeft;
    const viewRight = vp.scrollLeft + vp.clientWidth;

    if (barLeft >= viewLeft + 6 && barRight <= viewRight - 6) {
      return;
    }

    const barMid = (barLeft + barRight) / 2;
    const targetLeft = Math.max(0, Math.round(barMid - vp.clientWidth / 2));
    if (typeof vp.scrollTo === 'function') {
      vp.scrollTo({ left: targetLeft, behavior: 'smooth' });
    } else {
      vp.scrollLeft = targetLeft;
    }
  }

  ensureTaskVisible(taskId) {
    this.ensureTaskVisibleX(taskId);
    const esc = CSS.escape ? CSS.escape(taskId) : taskId;
    const node = this.dom.gridBody.querySelector(`[data-task-id="${esc}"]`);
    if (!node) return;
    const vp = this.dom.viewport;
    const topPx = node.offsetTop;
    const bottomPx = topPx + node.offsetHeight;
    if (topPx >= vp.scrollTop + 12 && bottomPx <= vp.scrollTop + vp.clientHeight - 12) {
      return;
    }
    const targetTop = Math.max(
      0,
      Math.round(topPx - vp.clientHeight / 2 + node.offsetHeight / 2)
    );
    vp.scrollTop = targetTop;
    this.dom.ltBodyWrap.scrollTop = targetTop;
  }

  getViewportCenterDay() {
    if (!this.visibleDays.length) return null;
    const vp = this.dom.viewport;
    const centerX = vp.scrollLeft + vp.clientWidth / 2;
    const col = clamp(
      Math.floor(centerX / this.dayWidth),
      0,
      this.visibleDays.length - 1
    );
    return this.visibleDays[col]?.dayNum ?? null;
  }

  scrollToCenterDay(dayNum) {
    if (!this.visibleDays.length) return;
    const col = findNearestColumnAtOrAfter(dayNum, this.visibleDays);
    const vp = this.dom.viewport;
    const targetX = col * this.dayWidth + this.dayWidth / 2 - vp.clientWidth / 2;
    vp.scrollLeft = Math.max(0, Math.round(targetX));
    this.dom.headWrap.scrollLeft = vp.scrollLeft;
  }

  scrollToDayWithOffset(dayNum, calendarDaysBefore = DEFAULT_PAST_DAYS) {
    if (!this.visibleDays.length) return;
    const anchorDay = dayNum - calendarDaysBefore;
    const anchorCol = findNearestColumnAtOrAfter(anchorDay, this.visibleDays);
    const todayCol = findNearestColumnAtOrAfter(dayNum, this.visibleDays);
    const vp = this.dom.viewport;
    vp.scrollLeft = computeDayOffsetScrollLeft({
      todayCol,
      anchorCol,
      dayWidth: this.dayWidth,
      viewportWidth: vp.clientWidth,
    });
    this.dom.headWrap.scrollLeft = vp.scrollLeft;
  }

  scrollToDayAtFraction(dayNum, fraction = 1 / 3) {
    if (!this.visibleDays.length) return;
    const col = findNearestColumnAtOrAfter(dayNum, this.visibleDays);
    const vp = this.dom.viewport;
    const targetX = col * this.dayWidth + this.dayWidth / 2 - vp.clientWidth * fraction;
    vp.scrollLeft = Math.max(0, Math.round(targetX));
    this.dom.headWrap.scrollLeft = vp.scrollLeft;
  }

  _maybeExtendRange() {
    if (this.isExtending || !this.visibleDays.length) return;
    const vp = this.dom.viewport;
    const edgeThreshold = Math.max(180, this.dayWidth * 10);
    const extM = SCALE_PRESETS[this.scale].extendMonths;

    if (vp.scrollLeft < edgeThreshold) {
      this.isExtending = true;
      const oldFirstDay = this.visibleDays[0].dayNum;
      const oldScrollLeft = vp.scrollLeft;
      this.rangeStart = addMonthsDay(this.rangeStart, -extM);
      this.render();
      const newIdx = findDayColumn(oldFirstDay, this.visibleDays);
      if (newIdx > 0) {
        vp.scrollLeft = Math.round(oldScrollLeft + newIdx * this.dayWidth);
        this.dom.headWrap.scrollLeft = vp.scrollLeft;
      }
      this.isExtending = false;
    } else if (vp.scrollWidth - (vp.scrollLeft + vp.clientWidth) < edgeThreshold) {
      this.isExtending = true;
      this.rangeEnd = addMonthsDay(this.rangeEnd, extM);
      this.render();
      this.isExtending = false;
    }
  }

  // -------------------------------------------------------------------------
  // Rendering (Multi-Scale Headers, Sticky Labels, Columns & Tasks)
  // -------------------------------------------------------------------------
  render() {
    const effHideWeekends = this.scale === 'day' && this.hideWeekends;
    const effHideHolidays = this.scale === 'day' && this.hideHolidays;

    this.visibleDays = buildVisibleDays(this.rangeStart, this.rangeEnd, {
      hideWeekends: effHideWeekends,
      hideHolidays: effHideHolidays,
      holidaySet: this.holidaySet,
    });
    this.gapInfo =
      this.scale === 'day'
        ? this._computeGapInfo(this.visibleDays)
        : [];
    this._applyColumnWidths();
    this._renderHeader();
    this._renderBody(this.board.tasks);
    this.dom.headWrap.scrollLeft = this.dom.viewport.scrollLeft;
    this.dom.ltBodyWrap.scrollTop = this.dom.viewport.scrollTop;
    if (this.dom.ltHeadWrap) {
      this.dom.ltHeadWrap.scrollLeft = this.dom.ltBodyWrap.scrollLeft;
    }
  }

  _computeGapInfo(days) {
    const info = new Array(days.length);
    for (let idx = 0; idx < days.length; idx++) {
      if (idx === 0) {
        info[idx] = { isGap: false, isHolidayGap: false };
        continue;
      }
      const prev = days[idx - 1].dayNum;
      const cur = days[idx].dayNum;
      if (cur - prev > 1) {
        let hasHol = false;
        for (let d = prev + 1; d < cur; d++) {
          if (isHoliday(d, this.holidaySet)) {
            hasHol = true;
            break;
          }
        }
        info[idx] = { isGap: true, isHolidayGap: hasHol };
      } else {
        info[idx] = { isGap: false, isHolidayGap: false };
      }
    }
    return info;
  }

  _groupSpans(keyFn, labelFn) {
    const spans = [];
    let i = 0;
    const n = this.visibleDays.length;
    while (i < n) {
      const k = keyFn(this.visibleDays[i]);
      let j = i + 1;
      while (j < n && keyFn(this.visibleDays[j]) === k) {
        j += 1;
      }
      spans.push({
        startIdx: i,
        count: j - i,
        firstDay: this.visibleDays[i],
        label: labelFn(this.visibleDays[i]),
      });
      i = j;
    }
    return spans;
  }

  _groupWeekSpans() {
    const spans = [];
    const n = this.visibleDays.length;
    let i = 0;
    while (i < n) {
      const first = this.visibleDays[i];
      let j = i + 1;
      // Split at every Monday (weekday === 1)
      while (j < n && this.visibleDays[j].weekday !== 1) {
        j += 1;
      }
      const hasToday =
        this.todayDay >= first.dayNum &&
        this.todayDay <= this.visibleDays[j - 1].dayNum;
      spans.push({
        startIdx: i,
        count: j - i,
        firstDay: first,
        hasToday,
        label: `${first.month}/${first.day}`,
      });
      i = j;
    }
    return spans;
  }

  _renderHeader() {
    const { gridHead, ltHead } = this.dom;
    const totalW = Math.round(this.visibleDays.length * this.dayWidth);

    // Left corner table header with collapse-all button & column resize handles
    ltHead.innerHTML = '';

    const hasGroups = this.board.tasks.some((item) => item.kind === 'group');
    const allCollapsed = this.areAllGroupsCollapsed();

    const makeTh = (colKey, labelText, withCollapseAll = false) => {
      const th = el('div', `lt-th lt-col-${colKey}`);
      const content = el('div', 'lt-th-content');
      if (withCollapseAll && hasGroups) {
        const btn = el(
          'button',
          'lt-collapse-all-btn',
          allCollapsed ? '▸' : '▾'
        );
        btn.type = 'button';
        const tip = allCollapsed ? t('expandAll') : t('collapseAll');
        btn.title = tip;
        btn.setAttribute('aria-label', tip);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleAllGroupsCollapse();
        });
        content.appendChild(btn);
      }
      content.appendChild(el('span', 'lt-th-label', labelText));
      th.appendChild(content);

      const resizer = el('div', 'lt-col-resizer');
      resizer.dataset.col = colKey;
      resizer.addEventListener('pointerdown', (e) =>
        this._startColumnResize(colKey, e)
      );
      resizer.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this._autoFitColumn(colKey);
      });
      th.appendChild(resizer);
      return th;
    };

    ltHead.append(
      makeTh('task', t('colTask'), true),
      makeTh('owner', t('colOwner')),
      makeTh('days', t('colDays'))
    );

    // Right adaptive 2-row timeline header with sticky top labels
    gridHead.innerHTML = '';
    gridHead.style.width = `${totalW}px`;

    const topRow = el('div', 'g-month-row');
    topRow.style.width = `${totalW}px`;

    const bottomRow = el('div', 'g-day-row');
    bottomRow.style.width = `${totalW}px`;

    const appendStickyTopCell = (widthPx, label) => {
      const cell = el('div', 'g-month-cell');
      cell.style.width = `${widthPx}px`;
      cell.appendChild(el('span', 'g-sticky-label', label));
      topRow.appendChild(cell);
    };

    if (this.scale === 'day') {
      const monthSpans = this._groupSpans(
        (d) => `${d.year}-${d.month}`,
        (d) => formatMonthHeader(d.year, d.month)
      );
      for (const sp of monthSpans) {
        appendStickyTopCell(sp.count * this.dayWidth, sp.label);
      }

      const weekdays = getWeekdays();
      const showWeekday = this.dayWidth >= 16;
      for (let idx = 0; idx < this.visibleDays.length; idx++) {
        const d = this.visibleDays[idx];
        const gap = this.gapInfo[idx];
        const cls = ['g-day-cell'];
        if (d.isSpecialWorkday) {
          cls.push('is-special-workday');
        } else {
          if (d.isWeekend) cls.push('is-weekend');
          if (d.isHoliday) cls.push('is-holiday');
        }
        if (d.dayNum === this.todayDay) cls.push('is-today');
        if (gap?.isGap) cls.push('is-gap-before');
        if (gap?.isHolidayGap) cls.push('is-gap-holiday');

        const cell = el('div', cls.join(' '));
        cell.style.width = `${this.dayWidth}px`;
        if (d.isSpecialWorkday) {
          const wName = this.specialWorkdayNames?.[d.iso] || t('holidayTypeWorkday');
          cell.title = `${d.iso} (${wName})`;
        } else {
          const hName = this.holidayNames[d.iso];
          cell.title = hName ? `${d.iso} (${hName})` : d.iso;
        }

        const numEl = el('span', 'g-day-num', String(d.day));
        const wdLabel = showWeekday
          ? d.isSpecialWorkday
            ? `${weekdays[d.weekday]}·${t('specialWorkdayMark')}`
            : weekdays[d.weekday]
          : '';
        const wdEl = el('span', 'g-day-wd', wdLabel);
        cell.append(numEl, wdEl);
        bottomRow.appendChild(cell);
      }
    } else if (this.scale === 'week') {
      const monthSpans = this._groupSpans(
        (d) => `${d.year}-${d.month}`,
        (d) => formatMonthHeader(d.year, d.month)
      );
      for (const sp of monthSpans) {
        appendStickyTopCell(sp.count * this.dayWidth, sp.label);
      }

      const weekSpans = this._groupWeekSpans();
      for (const sp of weekSpans) {
        const cell = el('div', `g-day-cell g-scale-tick${sp.hasToday ? ' is-today' : ''}`);
        cell.style.width = `${sp.count * this.dayWidth}px`;
        cell.title = sp.firstDay.iso;
        cell.appendChild(el('span', 'g-day-num', sp.label));
        bottomRow.appendChild(cell);
      }
    } else if (this.scale === 'month') {
      const yearSpans = this._groupSpans(
        (d) => String(d.year),
        (d) => formatYearLabel(d.year)
      );
      for (const sp of yearSpans) {
        appendStickyTopCell(sp.count * this.dayWidth, sp.label);
      }

      const monthSpans = this._groupSpans(
        (d) => `${d.year}-${d.month}`,
        (d) => formatMonthLabel(d.month)
      );
      for (const sp of monthSpans) {
        const lastDay = this.visibleDays[sp.startIdx + sp.count - 1].dayNum;
        const hasToday =
          this.todayDay >= sp.firstDay.dayNum && this.todayDay <= lastDay;
        const cell = el('div', `g-day-cell g-scale-tick${hasToday ? ' is-today' : ''}`);
        cell.style.width = `${sp.count * this.dayWidth}px`;
        cell.appendChild(el('span', 'g-day-num', sp.label));
        bottomRow.appendChild(cell);
      }
    } else {
      // quarter
      const yearSpans = this._groupSpans(
        (d) => String(d.year),
        (d) => formatYearLabel(d.year)
      );
      for (const sp of yearSpans) {
        appendStickyTopCell(sp.count * this.dayWidth, sp.label);
      }

      const qSpans = this._groupSpans(
        (d) => `${d.year}-Q${Math.floor((d.month - 1) / 3) + 1}`,
        (d) => `Q${Math.floor((d.month - 1) / 3) + 1}`
      );
      for (const sp of qSpans) {
        const lastDay = this.visibleDays[sp.startIdx + sp.count - 1].dayNum;
        const hasToday =
          this.todayDay >= sp.firstDay.dayNum && this.todayDay <= lastDay;
        const cell = el('div', `g-day-cell g-scale-tick${hasToday ? ' is-today' : ''}`);
        cell.style.width = `${sp.count * this.dayWidth}px`;
        cell.appendChild(el('span', 'g-day-num', sp.label));
        bottomRow.appendChild(cell);
      }
    }

    gridHead.append(topRow, bottomRow);
  }

  _computeRowLayout(tasks, opts = {}) {
    const topLevel = tasks.filter((item) => !item.parent_id);
    const childrenByParent = new Map();
    for (const item of tasks) {
      if (item.parent_id) {
        if (!childrenByParent.has(item.parent_id)) {
          childrenByParent.set(item.parent_id, []);
        }
        childrenByParent.get(item.parent_id).push(item);
      }
    }

    const rowSet = new Set(topLevel.map((item) => item.row_index));
    if (opts.minRowCount && opts.minRowCount > 0) {
      for (let idx = 0; idx < opts.minRowCount; idx++) {
        rowSet.add(idx);
      }
    }
    const sortedRows = [...rowSet].sort((a, b) => a - b);

    const rows = [];
    let currentY = 0;

    for (const r of sortedRows) {
      const itemsOnRow = topLevel
        .filter((item) => item.row_index === r)
        .sort((a, b) => a.start_date.localeCompare(b.start_date));
      const groups = itemsOnRow.filter((item) => item.kind === 'group');
      const expandedGroups = groups.filter(
        (g) => !this.collapsedGroups.has(g.id)
      );
      const collapsedGroupsOnRow = groups.filter((g) =>
        this.collapsedGroups.has(g.id)
      );
      const tempTasks = itemsOnRow.filter((item) => item.kind !== 'group');

      if (groups.length === 0) {
        const band = {
          kind: 'temp',
          bandKey: `r:${r}`,
          y: currentY,
          height: this.metrics.singleRowH,
          rowIndex: r,
          tasks: tempTasks,
        };
        rows.push({
          rowIndex: r,
          y: currentY,
          height: this.metrics.singleRowH,
          hasGroup: false,
          hasExpandedGroup: false,
          isSpareRow: false,
          groups: [],
          expandedGroups: [],
          collapsedGroups: [],
          tempTasks,
          lanesCount: 0,
          bands: [band],
        });
        currentY += this.metrics.singleRowH;
      } else if (expandedGroups.length === 0) {
        const band = {
          kind: 'group-collapsed',
          bandKey: `r:${r}`,
          y: currentY,
          height: this.metrics.singleRowH,
          rowIndex: r,
          groups,
          tempTasks,
        };
        rows.push({
          rowIndex: r,
          y: currentY,
          height: this.metrics.singleRowH,
          hasGroup: true,
          hasExpandedGroup: false,
          isSpareRow: false,
          groups,
          expandedGroups: [],
          collapsedGroups: collapsedGroupsOnRow,
          tempTasks,
          lanesCount: 0,
          bands: [band],
        });
        currentY += this.metrics.singleRowH;
      } else {
        let maxLanes = 1;
        for (const g of expandedGroups) {
          const kids = childrenByParent.get(g.id) || [];
          const highestKidLane = kids.reduce(
            (m, k) => Math.max(m, k.lane_index + 1),
            0
          );
          let gLanes = Math.max(1, g.lanes || 1, highestKidLane);
          if (opts.minLanesForGroup && opts.minLanesForGroup.id === g.id) {
            gLanes = Math.max(gLanes, opts.minLanesForGroup.count);
          }
          maxLanes = Math.max(maxLanes, gLanes);
        }

        const bands = [];
        bands.push({
          kind: 'group-header',
          bandKey: `r:${r}:h`,
          y: currentY,
          height: this.metrics.groupHeaderH,
          rowIndex: r,
          groups,
          tempTasks,
        });

        let laneY = currentY + this.metrics.groupHeaderH;
        for (let l = 0; l < maxLanes; l++) {
          const laneKids = [];
          for (const g of expandedGroups) {
            const kids = childrenByParent.get(g.id) || [];
            for (const k of kids) {
              if (k.lane_index === l) laneKids.push(k);
            }
          }
          laneKids.sort((a, b) => a.start_date.localeCompare(b.start_date));
          const isDropLane =
            Boolean(opts.minLanesForGroup) &&
            expandedGroups.some((g) => g.id === opts.minLanesForGroup.id) &&
            l === maxLanes - 1 &&
            laneKids.length === 0;

          bands.push({
            kind: isDropLane ? 'drop-lane' : 'lane',
            bandKey: `r:${r}:l:${l}`,
            y: laneY,
            height: this.metrics.laneH,
            rowIndex: r,
            laneIndex: l,
            groups: expandedGroups,
            tasks: laneKids,
          });
          laneY += this.metrics.laneH;
        }

        bands.push({
          kind: 'group-bottom',
          bandKey: null,
          y: laneY,
          height: this.metrics.groupBottomH,
          rowIndex: r,
        });

        const totalH =
          this.metrics.groupHeaderH +
          maxLanes * this.metrics.laneH +
          this.metrics.groupBottomH;
        rows.push({
          rowIndex: r,
          y: currentY,
          height: totalH,
          hasGroup: true,
          hasExpandedGroup: true,
          isSpareRow: false,
          groups,
          expandedGroups,
          collapsedGroups: collapsedGroupsOnRow,
          tempTasks,
          lanesCount: maxLanes,
          bands,
        });
        currentY += totalH;
      }
    }

    // Persistent slim spare bottom strip (zero-jump top-level drop target)
    if (this.canEdit && sortedRows.length > 0) {
      const nextRow = sortedRows[sortedRows.length - 1] + 1;
      const spareBand = {
        kind: 'spare-row',
        bandKey: 'spare:top',
        y: currentY,
        height: this.metrics.spareRowH,
        rowIndex: nextRow,
        tasks: [],
      };
      rows.push({
        rowIndex: nextRow,
        y: currentY,
        height: this.metrics.spareRowH,
        hasGroup: false,
        hasExpandedGroup: false,
        isSpareRow: true,
        groups: [],
        expandedGroups: [],
        collapsedGroups: [],
        tempTasks: [],
        lanesCount: 0,
        bands: [spareBand],
      });
      currentY += this.metrics.spareRowH;
    }

    // Bottom read-only Archived section (when archived filter toggle is ON)
    const archivedList = this.showArchived ? this.board.archived_tasks || [] : [];
    if (archivedList.length > 0) {
      const headerBand = {
        kind: 'archived-header',
        bandKey: 'arch:header',
        y: currentY,
        height: this.metrics.archivedHeaderH,
        count: archivedList.length,
      };
      rows.push({
        rowIndex: -1,
        y: currentY,
        height: this.metrics.archivedHeaderH,
        hasGroup: false,
        hasExpandedGroup: false,
        isSpareRow: false,
        isArchivedSection: true,
        groups: [],
        expandedGroups: [],
        collapsedGroups: [],
        tempTasks: [],
        archivedTask: null,
        lanesCount: 0,
        bands: [headerBand],
      });
      currentY += this.metrics.archivedHeaderH;

      for (const aTask of archivedList) {
        const archBand = {
          kind: 'archived-row',
          bandKey: `arch:${aTask.id}`,
          y: currentY,
          height: this.metrics.archivedRowH,
          task: aTask,
        };
        rows.push({
          rowIndex: -1,
          y: currentY,
          height: this.metrics.archivedRowH,
          hasGroup: false,
          hasExpandedGroup: false,
          isSpareRow: false,
          isArchivedSection: true,
          groups: [],
          expandedGroups: [],
          collapsedGroups: [],
          tempTasks: [],
          archivedTask: aTask,
          lanesCount: 0,
          bands: [archBand],
        });
        currentY += this.metrics.archivedRowH;
      }
    }

    return { rows, totalHeight: currentY, childrenByParent };
  }

  _isTaskMatchingFilter(task, childrenByParent) {
    return taskMatchesLegendFilter(task, childrenByParent.get(task.id) || [], this.legendFilter);
  }

  _renderBody(tasks, opts = {}) {
    const { ltBody, gridBody, emptyState } = this.dom;
    const totalW = Math.round(this.visibleDays.length * this.dayWidth);

    const { rows, totalHeight, childrenByParent } = this._computeRowLayout(
      tasks,
      opts
    );
    this.rowLayouts = rows;
    this.totalBodyHeight = Math.max(totalHeight, 120);

    if (emptyState) {
      const hasArchivedVisible =
        this.showArchived && (this.board.archived_tasks || []).length > 0;
      emptyState.hidden = tasks.length > 0 || hasArchivedVisible;
    }

    // 1. Render Left Table (#LT)
    ltBody.innerHTML = '';
    const ltFrag = document.createDocumentFragment();

    for (const row of rows) {
      for (const band of row.bands) {
        const tr = el('div', `lt-row lt-band-${band.kind}`);
        tr.style.height = `${band.height}px`;
        if (band.bandKey) {
          tr.dataset.bandKey = band.bandKey;
          if (band.bandKey === this.hoveredBandKey) {
            tr.classList.add('is-band-hovered');
          }
          if (band.bandKey === this.dropTargetBandKey) {
            tr.classList.add('is-drop-target');
          }
          if (band.bandKey === this.reorderingBandKey) {
            tr.classList.add('is-reordering');
          }
        }

        if (band.kind === 'group-bottom' || band.kind === 'spare-row') {
          ltFrag.appendChild(tr);
          continue;
        }

        if (band.kind === 'drop-lane') {
          const hint = el('div', 'lt-drop-hint lt-indent', t('newLaneDropHint'));
          tr.appendChild(hint);
          ltFrag.appendChild(tr);
          continue;
        }

        if (band.kind === 'archived-header') {
          const hdr = el(
            'div',
            'lt-archived-header',
            `${t('archivedSectionTitle')} (${band.count})`
          );
          tr.appendChild(hdr);
          ltFrag.appendChild(tr);
          continue;
        }

        if (band.kind === 'archived-row') {
          const item = band.task;
          const owner = this.userMap.get(item.owner_id);
          const ownerColor = owner?.color || '#64748b';
          const ownerName = owner?.display_name || '?';
          const dayText = formatDays(item.duration_days);
          const dimmed = !this._isTaskMatchingFilter(item, childrenByParent);

          const cTask = el('div', 'lt-td lt-col-task');
          const cOwner = el('div', 'lt-td lt-col-owner');
          const cDays = el('div', 'lt-td lt-col-days');
          const cTaskInner = el('div', 'lt-cell-inner');
          const cOwnerInner = el('div', 'lt-cell-inner');
          const cDaysInner = el('div', 'lt-cell-inner');

          const nameBtn = el('span', 'lt-item lt-item-archived');
          nameBtn.dataset.taskId = item.id;
          if (dimmed) nameBtn.classList.add('is-dimmed');
          nameBtn.title = `${item.name} (${item.start_date} · ${dayText})`;
          nameBtn.append(
            el('span', 'arch-icon', '📦'),
            el('span', 'lt-archived-name', item.name)
          );
          nameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._blurActiveControl();
            this.ensureTaskVisibleX(item.id);
          });
          nameBtn.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            this.cb.onOpenDetail?.(item.id);
          });
          cTaskInner.appendChild(nameBtn);

          if (item.is_milestone) {
            const flagEl = el('span', 'lt-row-ms-flag', '🚩');
            flagEl.dataset.taskId = item.id;
            flagEl.title = `🚩 ${item.name} (${item.start_date})`;
            if (dimmed) flagEl.classList.add('is-dimmed');
            flagEl.addEventListener('click', (e) => {
              e.stopPropagation();
              this._blurActiveControl();
              this.ensureTaskVisibleX(item.id);
            });
            flagEl.addEventListener('dblclick', (e) => {
              e.stopPropagation();
              this.cb.onOpenDetail?.(item.id);
            });
            cTask.appendChild(flagEl);
          }

          if (this.canEdit) {
            const actWrap = el('span', 'lt-arch-actions');
            const resBtn = el('button', 'btn btn-xxs btn-secondary', t('archiveUnarchiveBtn'));
            resBtn.type = 'button';
            resBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            resBtn.addEventListener('dblclick', (ev) => ev.stopPropagation());
            resBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              this.cb.onUnarchiveTask?.(item);
            });

            const purgeBtn = el('button', 'btn btn-xxs btn-danger-outline', t('archivePurgeBtn'));
            purgeBtn.type = 'button';
            purgeBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            purgeBtn.addEventListener('dblclick', (ev) => ev.stopPropagation());
            purgeBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              this.cb.onPurgeArchivedTask?.(item);
            });
            actWrap.append(resBtn, purgeBtn);
            cTask.append(cTaskInner, actWrap);
          } else {
            cTask.appendChild(cTaskInner);
          }

          const ownerChip = el('span', 'lt-owner-chip');
          if (dimmed) ownerChip.classList.add('is-dimmed');
          const dot = el('span', 'owner-dot');
          dot.style.backgroundColor = ownerColor;
          ownerChip.append(dot, document.createTextNode(ownerName));
          cOwnerInner.appendChild(ownerChip);

          const daysSpan = el('span', 'lt-days-val', dayText);
          if (dimmed) daysSpan.classList.add('is-dimmed');
          cDaysInner.appendChild(daysSpan);

          cOwner.appendChild(cOwnerInner);
          cDays.appendChild(cDaysInner);
          tr.append(cTask, cOwner, cDays);
          ltFrag.appendChild(tr);
          continue;
        }

        const rowItems =
          band.kind === 'group-header' || band.kind === 'group-collapsed'
            ? [...band.groups, ...band.tempTasks].sort((a, b) =>
                a.start_date.localeCompare(b.start_date)
              )
            : band.tasks;

        const cTask = el('div', 'lt-td lt-col-task');
        const cOwner = el('div', 'lt-td lt-col-owner');
        const cDays = el('div', 'lt-td lt-col-days');

        const cTaskInner = el('div', 'lt-cell-inner');
        const cOwnerInner = el('div', 'lt-cell-inner');
        const cDaysInner = el('div', 'lt-cell-inner');
        // Buttons kept after the clipped text, so a long name cannot push them out of the cell.
        const cTaskTrailing = [];

        if (band.kind === 'lane') {
          cTask.classList.add('lt-indent');
        }
        if (rowItems.length > 1) {
          cDays.classList.add('is-multi');
        }

        // Vertical drag grip + whole-row drag on #LT rows (shown when Edit Mode is ON)
        if (this.canEdit && rowItems.length > 0) {
          cTask.classList.add('has-drag-grip');
          tr.classList.add('is-reorderable');
          const grip = el('span', 'lt-drag-grip', '⋮⋮');
          grip.setAttribute('aria-hidden', 'true');
          grip.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            const dragTarget =
              rowItems.find((it) => it.id === this.selectedTaskId) ||
              rowItems[0];
            this._startLeftGripDrag(dragTarget, e, { splitSingleItem: false });
          });
          cTask.appendChild(grip);

          // Allow dragging anywhere on the left-table row (vertical-intent threshold preserves clicks)
          tr.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button, .lt-drag-grip')) return;
            const itemEl = e.target.closest('.lt-item, .lt-row-ms-flag');
            const clickedItem = itemEl
              ? rowItems.find((it) => it.id === itemEl.dataset.taskId)
              : null;
            const dragTarget =
              clickedItem ||
              rowItems.find((it) => it.id === this.selectedTaskId) ||
              rowItems[0];
            // If dragging one specific task name from a multi-task merged row, split that task cleanly!
            const splitSingleItem = Boolean(
              e.target.closest('.lt-item') && clickedItem && rowItems.length > 1
            );
            this._startLeftGripDrag(dragTarget, e, { splitSingleItem });
          });
        }

        // Pin milestone flag at the far left of the task cell (outside ellipsis clipping)
        // so it stays visible even when the task column is dragged narrow or holds merged items.
        const milestoneItems = rowItems.filter((it) => it.is_milestone);
        if (milestoneItems.length > 0) {
          const primaryMs = milestoneItems[0];
          const flagEl = el('span', 'lt-row-ms-flag', '🚩');
          flagEl.dataset.taskId = primaryMs.id;
          flagEl.title = milestoneItems
            .map((it) => `🚩 ${it.name} (${it.start_date})`)
            .join('\n');
          const allMsDimmed = milestoneItems.every(
            (it) => !this._isTaskMatchingFilter(it, childrenByParent)
          );
          if (allMsDimmed) flagEl.classList.add('is-dimmed');
          flagEl.addEventListener('click', (e) => {
            e.stopPropagation();
            if (Date.now() - (this._lastDragEndAt || 0) < 120) return;
            this._blurActiveControl();
            if (this.canEdit && shouldToggleMultiSelect(e, this.multiSelected.size)) {
              this._toggleMultiSelected(primaryMs.id);
              return;
            }
            if (this.multiSelected.size > 0) this.setMultiSelected([], { notify: true });
            if (this.selectedTaskId !== primaryMs.id) {
              this.selectedTaskId = primaryMs.id;
              this.cb.onSelect?.(primaryMs.id);
              this._updateSelectionClasses();
            }
            this.ensureTaskVisibleX(primaryMs.id);
          });
          flagEl.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            this.cb.onOpenDetail?.(primaryMs.id);
          });
          cTask.appendChild(flagEl);
        }

        if (rowItems.length === 0) {
          cTaskInner.appendChild(el('span', 'lt-empty-dash', '—'));
        } else {
          const taskNames = [];
          const ownerNames = [];
          const dayLabels = [];

          rowItems.forEach((item, idx) => {
            if (idx > 0) {
              cTaskInner.appendChild(el('span', 'lt-sep', ' / '));
              cOwnerInner.appendChild(el('span', 'lt-sep', ' / '));
              cDaysInner.appendChild(el('span', 'lt-sep', '/'));
            }

            const status = getStatusInfo(item.status);
            const owner = this.userMap.get(item.owner_id);
            const ownerColor = owner?.color || '#64748b';
            const ownerName = owner?.display_name || '?';
            const dayText = formatDays(item.duration_days);
            const dimmed = !this._isTaskMatchingFilter(item, childrenByParent);

            taskNames.push(`${status.icon} ${item.name}`);
            ownerNames.push(ownerName);
            dayLabels.push(dayText);

            if (item.kind === 'group') {
              const collapsed = this.isGroupCollapsed(item.id);
              const toggleBtn = el(
                'button',
                'lt-collapse-btn',
                collapsed ? '▸' : '▾'
              );
              toggleBtn.type = 'button';
              const tip = collapsed ? t('expandGroup') : t('collapseGroup');
              toggleBtn.title = tip;
              toggleBtn.setAttribute('aria-label', tip);
              toggleBtn.addEventListener('pointerdown', (e) =>
                e.stopPropagation()
              );
              toggleBtn.addEventListener('dblclick', (e) => e.stopPropagation());
              toggleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleGroupCollapse(item.id);
              });
              cTaskInner.appendChild(toggleBtn);
            }

            const nameBtn = el('span', 'lt-item');
            nameBtn.dataset.taskId = item.id;
            if (item.kind === 'group') nameBtn.classList.add('lt-item-group');
            if (item.is_milestone) nameBtn.classList.add('lt-item-milestone');
            if (item.status === 'done') nameBtn.classList.add('is-done');
            if (item.id === this.selectedTaskId) nameBtn.classList.add('is-selected');
            if (item.id === this.hoveredTaskId) nameBtn.classList.add('is-hovered');
            if (dimmed) nameBtn.classList.add('is-dimmed');
            nameBtn.title = `${status.icon} ${item.is_milestone ? '🚩 ' : ''}${item.name} (${dayText})`;

            const stSpan = el('span', `status-icon status-${status.key}`, status.icon);
            nameBtn.appendChild(stSpan);
            if (item.recurring_rule_id) {
              const rb = el('span', 'rec-badge', '↻');
              if (item.occurrence_date) rb.title = item.occurrence_date;
              nameBtn.appendChild(rb);
            }
            nameBtn.appendChild(document.createTextNode(item.name));

            nameBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              if (Date.now() - (this._lastDragEndAt || 0) < 120) return;
              this._blurActiveControl();
              if (this.canEdit && shouldToggleMultiSelect(e, this.multiSelected.size)) {
                this._toggleMultiSelected(item.id);
                return;
              }
              if (this.multiSelected.size > 0) this.setMultiSelected([], { notify: true });
              this.selectedTaskId = item.id;
              this.cb.onSelect?.(item.id);
              this._updateSelectionClasses();
              this.ensureTaskVisibleX(item.id);
            });
            nameBtn.addEventListener('mousedown', (e) => {
              // Shift + click picks tasks here; keep the browser from selecting the text between.
              if (this.canEdit && e.shiftKey) e.preventDefault();
            });
            nameBtn.addEventListener('dblclick', (e) => {
              e.stopPropagation();
              if (e.ctrlKey || e.metaKey || e.shiftKey || this.multiSelected.size > 0) return;
              this.cb.onOpenDetail?.(item.id);
            });
            cTaskInner.appendChild(nameBtn);

            // A parent task opens its kanban: its tasks in three status columns.
            if (item.kind === 'group' && this.showKanban) {
              const kBtn = el('button', 'lt-kanban-btn');
              kBtn.type = 'button';
              kBtn.title = t('kanbanOpen');
              kBtn.setAttribute('aria-label', `${item.name}: ${t('kanbanOpen')}`);
              kBtn.appendChild(kanbanIcon());
              kBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
              kBtn.addEventListener('dblclick', (ev) => ev.stopPropagation());
              kBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                this.cb.onOpenKanban?.(item.id);
              });
              cTaskTrailing.push(kBtn);
            }

            // In snapshot mode (admin): per-item 1-click restore icon
            if (this.canRestoreSingleTask) {
              const rBtn = el('button', 'lt-restore-btn', '↺');
              rBtn.type = 'button';
              rBtn.title = t('restoreSingleTaskTooltip');
              rBtn.setAttribute('aria-label', t('restoreSingleTaskTooltip'));
              rBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
              rBtn.addEventListener('dblclick', (ev) => ev.stopPropagation());
              rBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                this.cb.onRestoreSingleTask?.(item);
              });
              cTaskInner.appendChild(rBtn);
            }

            const ownerChip = el('span', 'lt-owner-chip');
            ownerChip.dataset.taskId = item.id;
            if (dimmed) ownerChip.classList.add('is-dimmed');
            const dot = el('span', 'owner-dot');
            dot.style.backgroundColor = ownerColor;
            ownerChip.append(dot, document.createTextNode(ownerName));
            cOwnerInner.appendChild(ownerChip);

            const daysSpan = el('span', 'lt-days-val', dayText);
            if (dimmed) daysSpan.classList.add('is-dimmed');
            cDaysInner.appendChild(daysSpan);
          });

          cTask.title = taskNames.join(' / ');
          cOwner.title = ownerNames.join(' / ');
          cDays.title = dayLabels.join(' / ');
        }

        cTask.appendChild(cTaskInner);
        cTask.append(...cTaskTrailing);
        cOwner.appendChild(cOwnerInner);
        cDays.appendChild(cDaysInner);
        tr.append(cTask, cOwner, cDays);
        ltFrag.appendChild(tr);
      }
    }
    ltBody.appendChild(ltFrag);

    // 2. Render Right Gantt Grid (#G)
    gridBody.innerHTML = '';
    gridBody.style.width = `${totalW}px`;
    gridBody.style.height = `${this.totalBodyHeight}px`;

    const gFrag = document.createDocumentFragment();

    // Background columns layer (scale-adaptive so week/month/quarter stay fast)
    const colsLayer = el('div', 'g-cols-layer');
    colsLayer.style.width = `${totalW}px`;
    colsLayer.style.height = `${this.totalBodyHeight}px`;

    if (this.scale === 'day') {
      for (let colIdx = 0; colIdx < this.visibleDays.length; colIdx++) {
        const d = this.visibleDays[colIdx];
        const gap = this.gapInfo[colIdx];
        const cls = ['g-col'];
        if (d.isSpecialWorkday) {
          cls.push('is-special-workday');
        } else {
          if (d.isWeekend) cls.push('is-weekend');
          if (d.isHoliday) cls.push('is-holiday');
        }
        if (d.day === 1) cls.push('is-month-start');
        if (gap?.isGap) cls.push('is-gap-before');
        if (gap?.isHolidayGap) cls.push('is-gap-holiday');
        const colEl = el('div', cls.join(' '));
        colEl.style.left = `${colIdx * this.dayWidth}px`;
        colEl.style.width = `${this.dayWidth}px`;
        colsLayer.appendChild(colEl);
      }
    } else if (this.scale === 'week') {
      const weekSpans = this._groupWeekSpans();
      for (const sp of weekSpans) {
        const colEl = el('div', 'g-col');
        colEl.style.left = `${sp.startIdx * this.dayWidth}px`;
        colEl.style.width = `${sp.count * this.dayWidth}px`;
        colsLayer.appendChild(colEl);
      }
    } else if (this.scale === 'month') {
      const monthSpans = this._groupSpans(
        (d) => `${d.year}-${d.month}`,
        () => ''
      );
      for (const sp of monthSpans) {
        const cls = sp.firstDay.month === 1 ? 'g-col is-month-start' : 'g-col';
        const colEl = el('div', cls);
        colEl.style.left = `${sp.startIdx * this.dayWidth}px`;
        colEl.style.width = `${sp.count * this.dayWidth}px`;
        colsLayer.appendChild(colEl);
      }
    } else {
      const qSpans = this._groupSpans(
        (d) => `${d.year}-Q${Math.floor((d.month - 1) / 3) + 1}`,
        () => ''
      );
      for (const sp of qSpans) {
        const cls = sp.firstDay.month === 1 ? 'g-col is-month-start' : 'g-col';
        const colEl = el('div', cls);
        colEl.style.left = `${sp.startIdx * this.dayWidth}px`;
        colEl.style.width = `${sp.count * this.dayWidth}px`;
        colsLayer.appendChild(colEl);
      }
    }
    gFrag.appendChild(colsLayer);

    // Horizontal row dividers + synchronized hover & drop-target bands
    const rowsLayer = el('div', 'g-rows-layer');
    rowsLayer.style.width = `${totalW}px`;
    rowsLayer.style.height = `${this.totalBodyHeight}px`;

    for (const row of rows) {
      for (const band of row.bands) {
        const bandEl = el('div', `g-band g-band-${band.kind}`);
        bandEl.style.top = `${band.y}px`;
        bandEl.style.height = `${band.height}px`;
        bandEl.style.width = `${totalW}px`;
        if (band.bandKey) {
          bandEl.dataset.bandKey = band.bandKey;
          if (band.bandKey === this.hoveredBandKey) {
            bandEl.classList.add('is-band-hovered');
          }
          if (band.bandKey === this.dropTargetBandKey) {
            bandEl.classList.add('is-drop-target');
          }
        }
        rowsLayer.appendChild(bandEl);
      }
    }
    gFrag.appendChild(rowsLayer);

    // Today vertical red line
    const todayLineX = this._computeTodayLineX();
    if (todayLineX !== null) {
      const todayLine = el('div', 'g-today-line');
      todayLine.style.left = `${todayLineX}px`;
      todayLine.style.height = `${this.totalBodyHeight}px`;
      gFrag.appendChild(todayLine);
    }

    // Tasks layer
    const tasksLayer = el('div', 'g-tasks-layer');
    tasksLayer.style.width = `${totalW}px`;
    tasksLayer.style.height = `${this.totalBodyHeight}px`;

    for (const row of rows) {
      // Expanded groups
      for (const group of row.expandedGroups) {
        const gStart = parseIsoDay(group.start_date);
        if (gStart === null) continue;
        const gEnd = endDay(gStart, group.duration_days, this.holidaySet);
        const span = mapSpanToColumns(gStart, gEnd, this.visibleDays);
        if (!span) continue;

        const owner = this.userMap.get(group.owner_id);
        const ownerColor = owner?.color || '#64748b';
        const status = getStatusInfo(group.status);
        const dimmed = !this._isTaskMatchingFilter(group, childrenByParent);
        const isOverdue = group.status !== 'done' && gEnd < this.todayDay;
        const isConflict =
          this.conflictOverflowGroups.has(group.id) ||
          this.conflictOverlaps.has(group.id);

        const frame = el('div', 'g-group-frame');
        frame.dataset.taskId = group.id;
        if (group.id === this.selectedTaskId) frame.classList.add('is-selected');
        if (group.id === this.hoveredTaskId) frame.classList.add('is-hovered');
        if (group.status === 'done') frame.classList.add('is-done');
        if (isOverdue) frame.classList.add('is-overdue');
        if (isConflict) frame.classList.add('is-conflict');
        if (dimmed) frame.classList.add('is-dimmed');
        if (this._isFlashing(group.id)) frame.classList.add('is-hit-flash');
        if (span.clippedLeft) frame.classList.add('is-clipped-left');
        if (span.clippedRight) frame.classList.add('is-clipped-right');
        if (this.canEdit) frame.classList.add('is-editable');

        const leftPx = Math.round(span.startCol * this.dayWidth) + 1;
        const widthPx = Math.max(
          16,
          Math.round(span.colSpan * this.dayWidth) - 2
        );
        const topPx = row.y + this.metrics.barPadY;
        const heightPx = Math.max(54, row.height - this.metrics.groupBottomH - 2);

        frame.style.left = `${leftPx}px`;
        frame.style.width = `${widthPx}px`;
        frame.style.top = `${topPx}px`;
        frame.style.height = `${heightPx}px`;
        frame.style.setProperty('--owner-color', ownerColor);
        if (widthPx < 86) frame.classList.add('is-narrow');

        const head = el('div', 'g-group-head');
        const gProg = Math.max(0, Math.min(100, Math.round(Number(group.progress) || 0)));
        head.title = this._formatTaskTooltip(group, gEnd, owner, null, `${gProg}%`);

        const dot = el('span', 'owner-dot');
        dot.style.backgroundColor = ownerColor;
        const stSpan = el('span', `status-icon status-${status.key}`, status.icon);
        const titleSpan = el('span', 'g-group-title', group.name);
        head.append(dot, stSpan, titleSpan);
        if (widthPx >= 112) {
          head.appendChild(el('span', 'g-group-pct', `${gProg}%`));
        }
        if (widthPx >= 86) {
          head.appendChild(el('span', 'g-group-dur', formatDays(group.duration_days)));
        }
        frame.appendChild(head);

        if (this.canEdit) {
          if (!span.clippedLeft) frame.appendChild(el('div', 'g-handle-l'));
          if (!span.clippedRight) frame.appendChild(el('div', 'g-handle-r'));
        }

        tasksLayer.appendChild(frame);

        const kids = childrenByParent.get(group.id) || [];
        for (const child of kids) {
          if (child.is_milestone) {
            const guide = this._createMilestoneGuide(child, topPx, heightPx);
            if (guide) tasksLayer.appendChild(guide);
          }
          const barY =
            row.y +
            this.metrics.groupHeaderH +
            child.lane_index * this.metrics.laneH +
            this.metrics.barPadY;
          const barEl = this._createTaskBar(
            child,
            barY,
            this.metrics.barH,
            childrenByParent
          );
          if (barEl) tasksLayer.appendChild(barEl);
        }
      }

      // Collapsed groups
      for (const group of row.collapsedGroups) {
        const collapsedY =
          row.y +
          Math.max(
            2,
            Math.round((this.metrics.singleRowH - this.metrics.collapsedBarH) / 2)
          );
        const barEl = this._createCollapsedGroupBar(
          group,
          collapsedY,
          this.metrics.collapsedBarH,
          childrenByParent
        );
        if (barEl) tasksLayer.appendChild(barEl);
      }

      // Temporary top-level tasks
      for (const temp of row.tempTasks) {
        if (temp.is_milestone) {
          const guide = this._createMilestoneGuide(temp, row.y, row.height);
          if (guide) tasksLayer.appendChild(guide);
        }
        const barY = row.y + this.metrics.tempPadY;
        const barEl = this._createTaskBar(
          temp,
          barY,
          this.metrics.tempBarH,
          childrenByParent
        );
        if (barEl) tasksLayer.appendChild(barEl);
      }

      // Read-only hatched archived task bar
      if (row.archivedTask) {
        const archY =
          row.y +
          Math.max(
            2,
            Math.round((this.metrics.archivedRowH - this.metrics.tempBarH) / 2)
          );
        const barEl = this._createArchivedBar(
          row.archivedTask,
          archY,
          this.metrics.tempBarH,
          childrenByParent
        );
        if (barEl) tasksLayer.appendChild(barEl);
      }
    }

    gFrag.appendChild(tasksLayer);
    gridBody.appendChild(gFrag);
    // Drawn from where the bars ended up, so the lines follow a drag preview too.
    this._renderDependencyLines(tasks);
    this._renderBaseline();
    this._renderLoad(tasks);
    if (this.multiSelected.size > 0) this._updateSelectionClasses();
  }

  // --- Dependencies: lines between bars, and dragging a new one from a bar's link handle ---

  // Where a task is drawn, in grid coordinates. A task hidden inside a collapsed group is
  // represented by its group's bar; a group by its heading line.
  _dependencyBox(taskId, tasksById, originRect, nodes) {
    const find = (id) => nodes.get(String(id)) || null;
    let node = find(taskId);
    if (!node) {
      const parentId = tasksById.get(taskId)?.parent_id;
      if (parentId) node = find(parentId);
    }
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    let top = rect.top;
    let bottom = rect.bottom;
    const head = node.classList.contains('g-group-frame') ? node.querySelector('.g-group-head') : null;
    if (head) {
      const headRect = head.getBoundingClientRect();
      top = headRect.top;
      bottom = headRect.bottom;
    }
    return {
      node,
      left: rect.left - originRect.left,
      right: rect.right - originRect.left,
      top: top - originRect.top,
      bottom: bottom - originRect.top,
    };
  }

  _renderDependencyLines(tasks) {
    const { gridBody } = this.dom;
    this.lateSuccessorIds = new Set();
    const deps = visibleDependencies(tasks, this.board.dependencies);
    if (deps.length === 0) return;
    const late = findLateDependencies(tasks, deps, this.holidaySet);
    const lateIds = new Set(late.map((item) => item.id));
    this.lateSuccessorIds = new Set(late.map((item) => item.successor_id));

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'g-deps');
    svg.setAttribute('width', String(Math.round(this.visibleDays.length * this.dayWidth)));
    svg.setAttribute('height', String(this.totalBodyHeight));
    svg.setAttribute('aria-hidden', 'true');
    const defs = document.createElementNS(SVG_NS, 'defs');
    for (const kind of ['ok', 'late']) {
      const marker = document.createElementNS(SVG_NS, 'marker');
      marker.setAttribute('id', `g-dep-arrow-${kind}`);
      marker.setAttribute('class', `g-dep-arrow is-${kind}`);
      marker.setAttribute('viewBox', '0 0 8 8');
      marker.setAttribute('refX', '7');
      marker.setAttribute('refY', '4');
      marker.setAttribute('markerUnits', 'userSpaceOnUse');
      marker.setAttribute('markerWidth', '8');
      marker.setAttribute('markerHeight', '8');
      marker.setAttribute('orient', 'auto');
      const tip = document.createElementNS(SVG_NS, 'path');
      tip.setAttribute('d', 'M0 0L8 4L0 8Z');
      marker.appendChild(tip);
      defs.appendChild(marker);
    }
    svg.appendChild(defs);

    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const originRect = gridBody.getBoundingClientRect();
    // One pass over the bars instead of a query per link end.
    const nodes = new Map();
    for (const node of gridBody.querySelectorAll('[data-task-id]')) {
      if (!nodes.has(node.dataset.taskId)) nodes.set(node.dataset.taskId, node);
    }
    const boxes = new Map();
    const boxOf = (id) => {
      if (!boxes.has(id)) boxes.set(id, this._dependencyBox(id, tasksById, originRect, nodes));
      return boxes.get(id);
    };
    for (const dep of deps) {
      const from = boxOf(dep.predecessor_id);
      const to = boxOf(dep.successor_id);
      // Two tasks inside one collapsed group resolve to the same bar: no line to draw.
      if (!from || !to || from.node === to.node) continue;
      const isLate = lateIds.has(dep.id);
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', `g-dep${isLate ? ' is-late' : ''}`);
      path.setAttribute('d', buildDependencyPath(from, to));
      path.setAttribute('marker-end', `url(#g-dep-arrow-${isLate ? 'late' : 'ok'})`);
      svg.appendChild(path);
    }
    gridBody.appendChild(svg);
    for (const id of this.lateSuccessorIds) {
      nodes.get(String(id))?.classList.add('is-dep-late');
    }
  }

  // --- Baseline: where each task was in the chosen snapshot, and how far its end has moved ---
  _renderBaseline() {
    if (!this.baselineDeltas || this.baselineDeltas.size === 0) return;
    const { gridBody } = this.dom;
    const originRect = gridBody.getBoundingClientRect();
    const frag = document.createDocumentFragment();
    for (const [taskId, delta] of this.baselineDeltas) {
      if (!hasBaselineChange(delta)) continue;
      const bar = gridBody.querySelector(`.g-bar[data-task-id="${CSS.escape(String(taskId))}"]`);
      if (!bar) continue;
      const rect = bar.getBoundingClientRect();
      const top = rect.top - originRect.top;
      const span = mapSpanToColumns(delta.startDay, delta.endDay, this.visibleDays);
      if (span) {
        const strip = el('div', 'g-baseline');
        const left = Math.round(span.startCol * this.dayWidth) + 1;
        const width = Math.max(4, Math.round((span.endCol - span.startCol + 1) * this.dayWidth) - 2);
        strip.style.left = `${left}px`;
        strip.style.width = `${width}px`;
        strip.style.top = `${Math.round(top + rect.height)}px`;
        frag.appendChild(strip);
      }
      if (delta.endDelta !== 0) {
        const pill = el(
          'div',
          `g-base-delta ${delta.endDelta > 0 ? 'is-late' : 'is-early'}`,
          `${formatSignedDays(delta.endDelta)}${t('daysUnit')}`
        );
        pill.style.left = `${Math.round(rect.right - originRect.left)}px`;
        pill.style.top = `${Math.round(top)}px`;
        frag.appendChild(pill);
      }
      bar.title = `${bar.title}\n${t('baselineTip', { start: delta.start_date, end: delta.end_date })}`;
    }
    gridBody.appendChild(frag);
  }

  // --- Workload: one row per owner under the grid, coloured by tasks at once per day ---
  _renderLoad(tasks) {
    const { loadRow, loadNames, loadGrid, loadGridWrap, viewport } = this.dom;
    if (!loadRow) return;
    const rows = this.showLoad
      ? computeOwnerLoad(tasks, this.board.users, this.visibleDays, this.holidaySet)
      : [];
    loadRow.hidden = rows.length === 0;
    loadNames.innerHTML = '';
    loadGrid.innerHTML = '';
    if (rows.length === 0) return;
    loadGrid.style.width = `${Math.round(this.visibleDays.length * this.dayWidth)}px`;
    const names = document.createDocumentFragment();
    const grid = document.createDocumentFragment();
    for (const row of rows) {
      const nameEl = el('div', 'load-name');
      const dot = el('span', 'owner-dot');
      if (row.color) dot.style.background = row.color;
      nameEl.append(dot, el('span', 'load-name-text', row.name));
      nameEl.title = t('loadPeakTip', { name: row.name, count: row.peak });
      names.appendChild(nameEl);

      const line = el('div', 'load-line');
      for (const seg of row.segments) {
        const left = Math.round(seg.startCol * this.dayWidth);
        const width = Math.round((seg.endCol + 1) * this.dayWidth) - left;
        const cell = el('div', `load-seg is-l${loadLevel(seg.count)}`);
        cell.style.left = `${left}px`;
        cell.style.width = `${width}px`;
        if (width >= 14) cell.textContent = String(seg.count);
        line.appendChild(cell);
      }
      grid.appendChild(line);
    }
    loadNames.appendChild(names);
    loadGrid.appendChild(grid);
    loadGridWrap.scrollLeft = viewport.scrollLeft;
  }

  _startLinkDrag(taskId, e) {
    const { gridBody } = this.dom;
    const originRect = gridBody.getBoundingClientRect();
    const bar = e.target.closest('[data-task-id]').getBoundingClientRect();
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'g-deps g-deps-drag');
    svg.setAttribute('width', String(gridBody.scrollWidth));
    svg.setAttribute('height', String(gridBody.scrollHeight));
    const line = document.createElementNS(SVG_NS, 'path');
    line.setAttribute('class', 'g-dep is-drawing');
    svg.appendChild(line);
    gridBody.appendChild(svg);
    this.linkDrag = {
      pointerId: e.pointerId,
      fromId: taskId,
      x1: bar.right - originRect.left,
      y1: (bar.top + bar.bottom) / 2 - originRect.top,
      svg,
      line,
      targetEl: null,
    };
    gridBody.classList.add('is-linking');
    this._onLinkDragMove(e);
  }

  _linkTargetAt(clientX, clientY, fromId) {
    const hit = document.elementFromPoint(clientX, clientY)?.closest?.('[data-task-id]');
    if (!hit || !this.dom.gridBody.contains(hit)) return null;
    const id = hit.dataset.taskId;
    if (id === fromId) return null;
    // Only tasks of the live board can be linked (not archived rows).
    return this.board.tasks.some((task) => task.id === id) ? hit : null;
  }

  _onLinkDragMove(e) {
    const drag = this.linkDrag;
    const originRect = this.dom.gridBody.getBoundingClientRect();
    const x = e.clientX - originRect.left;
    const y = e.clientY - originRect.top;
    drag.line.setAttribute('d', `M${Math.round(drag.x1)} ${Math.round(drag.y1)}L${Math.round(x)} ${Math.round(y)}`);
    const target = this._linkTargetAt(e.clientX, e.clientY, drag.fromId);
    if (target !== drag.targetEl) {
      drag.targetEl?.classList.remove('is-link-target');
      target?.classList.add('is-link-target');
      drag.targetEl = target;
    }
  }

  _onLinkDragEnd(e, cancelled) {
    const drag = this.linkDrag;
    this.linkDrag = null;
    const target = cancelled ? null : this._linkTargetAt(e.clientX, e.clientY, drag.fromId);
    drag.targetEl?.classList.remove('is-link-target');
    drag.svg.remove();
    this.dom.gridBody.classList.remove('is-linking');
    this._lastDragEndAt = Date.now();
    if (target) this.cb.onCreateDependency?.(drag.fromId, target.dataset.taskId);
  }

  _createCollapsedGroupBar(group, topPx, heightPx, childrenByParent) {
    const s = parseIsoDay(group.start_date);
    if (s === null) return null;
    const e = endDay(s, group.duration_days, this.holidaySet);
    const span = mapSpanToColumns(s, e, this.visibleDays);
    if (!span) return null;

    const owner = this.userMap.get(group.owner_id);
    const ownerColor = owner?.color || '#64748b';
    const status = getStatusInfo(group.status);
    const kids = childrenByParent.get(group.id) || [];
    const totalKids = kids.length;
    const doneKids = kids.filter((k) => k.status === 'done').length;
    const dimmed = !this._isTaskMatchingFilter(group, childrenByParent);
    const isOverdue = group.status !== 'done' && e < this.todayDay;
    const isConflict =
      this.conflictOverflowGroups.has(group.id) ||
      this.conflictOverlaps.has(group.id);

    const bar = el('div', 'g-bar g-group-collapsed');
    bar.dataset.taskId = group.id;
    if (group.id === this.selectedTaskId) bar.classList.add('is-selected');
    if (group.id === this.hoveredTaskId) bar.classList.add('is-hovered');
    if (group.status === 'done') bar.classList.add('is-done');
    if (isOverdue) bar.classList.add('is-overdue');
    if (isConflict) bar.classList.add('is-conflict');
    if (dimmed) bar.classList.add('is-dimmed');
    if (this._isFlashing(group.id)) bar.classList.add('is-hit-flash');
    if (span.clippedLeft) bar.classList.add('is-clipped-left');
    if (span.clippedRight) bar.classList.add('is-clipped-right');
    if (this.canEdit) bar.classList.add('is-editable');

    const padX = this.scale === 'day' ? 2 : 1;
    const leftPx = Math.round(span.startCol * this.dayWidth) + padX;
    const widthPx = Math.max(
      14,
      Math.round(span.colSpan * this.dayWidth) - padX * 2
    );

    const isTiny = widthPx < 42;
    const isNarrow = !isTiny && widthPx < 84;
    if (isTiny) bar.classList.add('is-tiny');
    else if (isNarrow) bar.classList.add('is-narrow');
    if (widthPx < 28) bar.classList.add('is-narrow-handles');

    const gProg = Math.max(0, Math.min(100, Math.round(Number(group.progress) || 0)));
    bar.style.left = `${leftPx}px`;
    bar.style.top = `${topPx}px`;
    bar.style.width = `${widthPx}px`;
    bar.style.height = `${heightPx}px`;
    bar.style.background = buildGroupProgressBackground(gProg);
    bar.style.color = 'var(--text-primary)';
    bar.style.borderLeftColor = ownerColor;
    bar.title = this._formatTaskTooltip(
      group,
      e,
      owner,
      null,
      totalKids > 0 ? `${gProg}% (${doneKids}/${totalKids})` : `${gProg}%`
    );

    const content = el('div', 'g-bar-content');
    const expBtn = el('button', 'g-expand-btn', '▸');
    expBtn.type = 'button';
    expBtn.title = t('expandGroup');
    expBtn.setAttribute('aria-label', t('expandGroup'));
    expBtn.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    expBtn.addEventListener('dblclick', (ev) => ev.stopPropagation());
    expBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.toggleGroupCollapse(group.id);
    });

    const stSpan = el(
      'span',
      `g-bar-status status-icon status-${status.key}`,
      status.icon
    );

    if (isTiny) {
      content.appendChild(expBtn);
    } else if (isNarrow) {
      content.append(expBtn, stSpan, el('span', 'g-bar-name', group.name));
    } else {
      content.append(expBtn, stSpan, el('span', 'g-bar-name', group.name));
      if (widthPx >= 112) {
        content.appendChild(
          el(
            'span',
            'g-group-count',
            totalKids > 0 ? `${gProg}% · ${doneKids}/${totalKids}` : `${gProg}%`
          )
        );
      }
      content.appendChild(el('span', 'g-bar-dur', formatDays(group.duration_days)));
    }
    bar.appendChild(content);

    const track = el('div', 'g-progress-track');
    const fill = el('div', 'g-progress-fill');
    fill.style.width = `${gProg}%`;
    track.appendChild(fill);
    bar.appendChild(track);

    if (this.canEdit) {
      if (!span.clippedLeft) bar.appendChild(el('div', 'g-handle-l'));
      if (!span.clippedRight) bar.appendChild(el('div', 'g-handle-r'));
    }

    return bar;
  }

  _createMilestoneGuide(task, topPx, heightPx) {
    const s = parseIsoDay(task.start_date);
    if (s === null) return null;
    const e = endDay(s, task.duration_days, this.holidaySet);
    const span = mapSpanToColumns(s, e, this.visibleDays);
    if (!span) return null;
    const padX = this.scale === 'day' ? (task.parent_id ? 3 : 2) : 1;
    const geo = computeMilestoneGeometry(
      span,
      this.dayWidth,
      this.metrics.milestonePinSz,
      padX
    );
    const guide = el('div', 'g-milestone-guide');
    guide.style.left = `${geo.guideX}px`;
    guide.style.top = `${topPx}px`;
    guide.style.height = `${heightPx}px`;
    return guide;
  }

  _createTaskBar(task, topPx, heightPx, childrenByParent) {
    const s = parseIsoDay(task.start_date);
    if (s === null) return null;
    const e = endDay(s, task.duration_days, this.holidaySet);
    const span = mapSpanToColumns(s, e, this.visibleDays);
    if (!span) return null;

    const owner = this.userMap.get(task.owner_id);
    const ownerColor = owner?.color || '#64748b';
    const typeObj = this.typeMap.get(task.type_id);
    const typeColor = typeObj?.color || '#94a3b8';
    const progress = Math.max(0, Math.min(100, Math.round(Number(task.progress) || 0)));
    const status = getStatusInfo(task.status);
    const dimmed = !this._isTaskMatchingFilter(task, childrenByParent);
    const isOverdue = task.status !== 'done' && e < this.todayDay;
    const isConflict =
      this.conflictOutOfBounds.has(task.id) || this.conflictOverlaps.has(task.id);

    // Distinct Milestone marker (red flag + crimson diamond + overflowing right label)
    if (task.is_milestone) {
      const ms = el('div', 'g-bar g-milestone');
      ms.dataset.taskId = task.id;
      if (task.id === this.selectedTaskId) ms.classList.add('is-selected');
      if (task.id === this.hoveredTaskId) ms.classList.add('is-hovered');
      if (task.status === 'done') ms.classList.add('is-done');
      if (isOverdue) ms.classList.add('is-overdue');
      if (isConflict) ms.classList.add('is-conflict');
      if (dimmed) ms.classList.add('is-dimmed');
      if (this._isFlashing(task.id)) ms.classList.add('is-hit-flash');
      if (this.canEdit) ms.classList.add('is-editable');

      const padX = this.scale === 'day' ? (task.parent_id ? 3 : 2) : 1;
      const geo = computeMilestoneGeometry(
        span,
        this.dayWidth,
        this.metrics.milestonePinSz,
        padX
      );
      if (geo.hasSpanBand && task.duration_days > 1) {
        ms.classList.add('has-span-band');
      }
      ms.style.left = `${geo.leftPx}px`;
      ms.style.top = `${topPx}px`;
      ms.style.width = `${geo.widthPx}px`;
      ms.style.height = `${heightPx}px`;
      ms.title = this._formatTaskTooltip(task, e, owner, typeObj, `🚩 ${progress}%`);

      const pin = el('span', 'g-milestone-pin');
      pin.appendChild(el('span', 'g-milestone-flag', '🚩'));

      const lbl = el('span', 'g-milestone-label');
      const oDot = el('span', 'owner-dot');
      oDot.style.backgroundColor = ownerColor;
      lbl.append(
        oDot,
        el('span', `status-icon status-${status.key}`, status.icon),
        el('span', 'g-milestone-name', task.name)
      );
      ms.append(pin, lbl);
      if (this.canEdit && geo.hasSpanBand && task.duration_days > 1) {
        if (!span.clippedLeft) ms.appendChild(el('div', 'g-handle-l'));
        if (!span.clippedRight) ms.appendChild(el('div', 'g-handle-r'));
      }
      return ms;
    }

    const bar = el('div', 'g-bar');
    bar.dataset.taskId = task.id;
    if (task.id === this.selectedTaskId) bar.classList.add('is-selected');
    if (task.id === this.hoveredTaskId) bar.classList.add('is-hovered');
    if (task.status === 'done') bar.classList.add('is-done');
    if (isOverdue) bar.classList.add('is-overdue');
    if (isConflict) bar.classList.add('is-conflict');
    if (dimmed) bar.classList.add('is-dimmed');
    if (this._isFlashing(task.id)) bar.classList.add('is-hit-flash');
    if (span.clippedLeft) bar.classList.add('is-clipped-left');
    if (span.clippedRight) bar.classList.add('is-clipped-right');
    if (this.canEdit) bar.classList.add('is-editable');

    const padX = this.scale === 'day' ? (task.parent_id ? 3 : 2) : 1;
    const leftPx = Math.round(span.startCol * this.dayWidth) + padX;
    const widthPx = Math.max(
      12,
      Math.round(span.colSpan * this.dayWidth) - padX * 2
    );

    const isTiny = widthPx < 36;
    const isNarrow = !isTiny && widthPx < 78;
    if (isTiny) bar.classList.add('is-tiny');
    else if (isNarrow) bar.classList.add('is-narrow');
    if (widthPx < 28) bar.classList.add('is-narrow-handles');

    const textStyle = getTaskBarTextStyle(typeColor, progress);
    bar.style.left = `${leftPx}px`;
    bar.style.top = `${topPx}px`;
    bar.style.width = `${widthPx}px`;
    bar.style.height = `${heightPx}px`;
    bar.style.background = buildTaskProgressBackground(typeColor, progress);
    bar.style.color = textStyle.color;
    if (textStyle.isDarkFill) bar.classList.add('is-dark-fill');
    if (textStyle.isSplitDark) bar.classList.add('is-split-dark');
    if (textStyle.isSplitLight) bar.classList.add('is-split-light');
    bar.style.borderLeftColor = ownerColor;
    bar.title = this._formatTaskTooltip(task, e, owner, typeObj, `${progress}%`);

    const content = el('div', 'g-bar-content');
    const stSpan = el(
      'span',
      `g-bar-status status-icon status-${status.key}`,
      status.icon
    );

    const hasLink = (task.custom_fields || []).some(
      (cf) => cf.type === 'url' && typeof cf.value === 'string' && cf.value.trim()
    );

    if (isTiny) {
      if (widthPx >= 18) content.appendChild(stSpan);
    } else if (isNarrow) {
      const nameSpan = el('span', 'g-bar-name', task.name);
      content.append(stSpan);
      if (task.recurring_rule_id) {
        const rb = el('span', 'rec-badge', '↻');
        if (task.occurrence_date) rb.title = task.occurrence_date;
        content.appendChild(rb);
      }
      content.appendChild(nameSpan);
    } else {
      const nameSpan = el('span', 'g-bar-name', task.name);
      const durSpan = el('span', 'g-bar-dur', formatDays(task.duration_days));
      content.append(stSpan);
      if (task.recurring_rule_id) {
        const rb = el('span', 'rec-badge', '↻');
        if (task.occurrence_date) rb.title = task.occurrence_date;
        content.appendChild(rb);
      }
      content.appendChild(nameSpan);
      if (hasLink) {
        content.appendChild(el('span', 'g-link-badge', '↗'));
      }
      content.appendChild(durSpan);
    }
    bar.appendChild(content);

    if (this.canEdit) {
      if (!span.clippedLeft) bar.appendChild(el('div', 'g-handle-l'));
      if (!span.clippedRight) {
        bar.appendChild(el('div', 'g-handle-r'));
        const link = el('div', 'g-link-handle');
        link.title = t('depLinkHandleTip');
        bar.appendChild(link);
      }
    }

    return bar;
  }

  _createArchivedBar(task, topPx, heightPx, childrenByParent) {
    const s = parseIsoDay(task.start_date);
    if (s === null) return null;
    const e = endDay(s, task.duration_days, this.holidaySet);
    const span = mapSpanToColumns(s, e, this.visibleDays);
    if (!span) return null;

    const owner = this.userMap.get(task.owner_id);
    const ownerColor = owner?.color || '#64748b';
    const typeObj = this.typeMap.get(task.type_id);
    const dimmed = !this._isTaskMatchingFilter(task, childrenByParent);

    const bar = el('div', 'g-bar g-bar-archived');
    bar.dataset.taskId = task.id;
    if (task.id === this.hoveredTaskId) bar.classList.add('is-hovered');
    if (dimmed) bar.classList.add('is-dimmed');
    if (span.clippedLeft) bar.classList.add('is-clipped-left');
    if (span.clippedRight) bar.classList.add('is-clipped-right');

    const padX = this.scale === 'day' ? 2 : 1;
    const leftPx = Math.round(span.startCol * this.dayWidth) + padX;
    const widthPx = Math.max(
      14,
      Math.round(span.colSpan * this.dayWidth) - padX * 2
    );

    bar.style.left = `${leftPx}px`;
    bar.style.top = `${topPx}px`;
    bar.style.width = `${widthPx}px`;
    bar.style.height = `${heightPx}px`;
    bar.style.borderLeftColor = ownerColor;
    bar.title = this._formatTaskTooltip(task, e, owner, typeObj);

    const content = el('div', 'g-bar-content');
    if (task.is_milestone) {
      content.appendChild(el('span', 'ms-badge', '🚩'));
    }
    if (widthPx >= 36) {
      content.appendChild(el('span', 'g-bar-name', task.name));
    }
    if (widthPx >= 84) {
      content.appendChild(el('span', 'g-bar-dur', formatDays(task.duration_days)));
    }
    bar.appendChild(content);
    return bar;
  }

  _formatTaskTooltip(task, endDayNum, owner, typeObj, progressText = null) {
    const status = getStatusInfo(task.status);
    const headLine = progressText
      ? `${task.name} [${getKindLabel(task.kind, task.parent_id)} · ${progressText}]`
      : `${task.name} [${getKindLabel(task.kind, task.parent_id)}]`;
    const lines = [
      headLine,
      `${task.start_date} ~ ${formatIsoDay(endDayNum)} (${formatDays(task.duration_days)})`,
      `${t('colOwner')}: ${owner?.display_name || '?'} | ${t('fieldStatus')}: ${status.icon} ${status.label}`,
    ];
    if (typeObj) {
      lines.push(`${t('typeLabel')}: ${getTypeName(typeObj)}`);
    }
    for (const cf of task.custom_fields || []) {
      const val = (cf.value || '').trim();
      if (val) {
        lines.push(`${cf.label || cf.type}: ${val}`);
      }
    }
    if (task.note) {
      lines.push(task.note.slice(0, 120));
    }
    return lines.join('\n');
  }

  _computeTodayLineX() {
    if (!this.visibleDays.length) return null;
    const first = this.visibleDays[0].dayNum;
    const last = this.visibleDays[this.visibleDays.length - 1].dayNum;
    if (this.todayDay < first || this.todayDay > last) return null;

    const exactCol = findDayColumn(this.todayDay, this.visibleDays);
    if (exactCol !== -1) {
      return Math.round(exactCol * this.dayWidth + this.dayWidth / 2);
    }
    const nextCol = findNearestColumnAtOrAfter(this.todayDay, this.visibleDays);
    return Math.round(nextCol * this.dayWidth);
  }

  _updateSelectionClasses() {
    const sel = this.selectedTaskId;
    const multi = this.multiSelected;
    this.dom.gridBody.querySelectorAll('[data-task-id]').forEach((node) => {
      node.classList.toggle('is-selected', node.dataset.taskId === sel);
      node.classList.toggle('is-multi', multi.has(node.dataset.taskId));
    });
    this.dom.ltBody.querySelectorAll('.lt-item[data-task-id]').forEach((node) => {
      node.classList.toggle('is-selected', node.dataset.taskId === sel);
      node.classList.toggle('is-multi', multi.has(node.dataset.taskId));
    });
  }

  // Several tasks picked for a bulk action (live tasks only).
  setMultiSelected(ids, { notify = false } = {}) {
    const live = new Set(this.board.tasks.map((task) => task.id));
    this.multiSelected = new Set((ids || []).filter((id) => live.has(id)));
    this._updateSelectionClasses();
    if (notify) this.cb.onMultiSelect?.([...this.multiSelected]);
  }

  _toggleMultiSelected(taskId) {
    const next = new Set(this.multiSelected);
    // The task that was selected the ordinary way joins the selection it starts.
    if (next.size === 0 && this.selectedTaskId && this.selectedTaskId !== taskId) {
      next.add(this.selectedTaskId);
    }
    if (next.has(taskId)) next.delete(taskId);
    else next.add(taskId);
    this.setMultiSelected([...next], { notify: true });
  }
}
