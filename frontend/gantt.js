// Self-drawn WBS Gantt grid + strictly aligned resizable Left Table (#LT)
// + group collapse/expand summary bars + smooth pointer drag/resize/reorder
// + live date pill + synchronized task/row hover + wheel zoom/pan + legend filter.

import {
  addMonthsDay,
  applyDragPreview,
  buildVisibleDays,
  cloneTasks,
  endDay,
  findDayColumn,
  findNearestColumnAtOrAfter,
  formatIsoDay,
  getDayParts,
  getTodayInTz,
  isHoliday,
  isWorkingDay,
  mapSpanToColumns,
  nextWorkingDay,
  parseIsoDay,
  prevWorkingDay,
  workingDaysInclusive,
} from './calendar.js';
import {
  formatDays,
  formatMonthHeader,
  getKindLabel,
  getStatusInfo,
  getTypeName,
  getWeekdays,
  t,
  translateError,
} from './i18n.js';

const SINGLE_ROW_H = 38;
const GROUP_HEADER_H = 36;
const LANE_H = 34;
const GROUP_BOTTOM_H = 8;

const ZOOM_STEPS = [18, 22, 26, 30, 36, 44, 54, 66, 84];
const MIN_DAY_WIDTH = 16;
const MAX_DAY_WIDTH = 84;
const DRAG_THRESHOLD_PX = 4;

const COLLAPSE_STORAGE_KEY = 'wbs_collapsed_groups';
const COLS_STORAGE_KEY = 'wbs_lt_cols';

const COL_DEFAULTS = { task: 176, owner: 86, days: 62 };
const COL_MINS = { task: 72, owner: 48, days: 44 };
const COL_MAX = 640;

function nextStatusValue(status) {
  if (status === 'todo') return 'in_progress';
  if (status === 'in_progress') return 'done';
  return 'todo';
}

function getContrastTextColor(hex) {
  if (!hex || typeof hex !== 'string') return '#0f172a';
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) return '#0f172a';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '#0f172a';
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 145 ? '#0f172a' : '#ffffff';
}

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

function loadColWidths() {
  const cols = { ...COL_DEFAULTS };
  try {
    const raw = localStorage.getItem(COLS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      for (const k of ['task', 'owner', 'days']) {
        const v = Number(parsed?.[k]);
        if (Number.isFinite(v)) {
          cols[k] = clamp(Math.round(v), COL_MINS[k], COL_MAX);
        }
      }
    }
  } catch {
    // ignore
  }
  return cols;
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
      users: [],
      task_types: [],
      holidays: [],
      timezone: 'Asia/Tokyo',
    };
    this.holidaySet = new Set();
    this.userMap = new Map();
    this.typeMap = new Map();

    this.hideWeekends = true;
    this.hideHolidays = true;
    this.canEdit = false;
    this.selectedTaskId = null;
    this.legendFilter = null;

    this.collapsedGroups = loadCollapsedGroups();
    this.colWidths = loadColWidths();
    this.ltPanelWidth =
      this.colWidths.task + this.colWidths.owner + this.colWidths.days;

    const today = getTodayInTz('Asia/Tokyo');
    this.todayDay = today;
    this.rangeStart = addMonthsDay(today, -3);
    this.rangeEnd = addMonthsDay(today, 4);
    this.dayWidth = 30;
    this.visibleDays = [];
    this.gapInfo = [];
    this.rowLayouts = [];
    this.totalBodyHeight = 0;

    this.hoveredTaskId = null;
    this.hoveredBandKey = null;

    this.isExtending = false;
    this.drag = null;
    this.dragErrorTimer = null;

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
      saveColWidths(this.colWidths);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }

  _autoFitColumn(colKey) {
    const selector = `.lt-col-${colKey}`;
    let maxNeeded = COL_MINS[colKey];

    // Measure header label width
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

    // Measure every rendered body cell's full unclipped text width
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
      maxNeeded = Math.max(maxNeeded, contentW + pad + 10);
    }

    const nextColW = clamp(Math.ceil(maxNeeded), COL_MINS[colKey], COL_MAX);
    this.colWidths[colKey] = nextColW;
    const totalCols =
      this.colWidths.task + this.colWidths.owner + this.colWidths.days;
    this.ltPanelWidth = clamp(totalCols, 160, this._getMaxPanelWidth());
    this._applyColumnWidths();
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
  // Scroll, Splitter, Wheel Zoom/Pan & Synchronized Hover
  // -------------------------------------------------------------------------
  _bindScrollAndSplitter() {
    const { viewport, headWrap, ltHeadWrap, ltBodyWrap, splitter, workspace } =
      this.dom;

    viewport.addEventListener('scroll', () => {
      headWrap.scrollLeft = viewport.scrollLeft;
      ltBodyWrap.scrollTop = viewport.scrollTop;
      if (!this.drag) {
        this._maybeExtendRange();
      }
    });

    // Keep left-table horizontal scroll synced between header and body
    ltBodyWrap.addEventListener('scroll', () => {
      if (ltHeadWrap) {
        ltHeadWrap.scrollLeft = ltBodyWrap.scrollLeft;
      }
    });

    // Forward vertical wheel scrolling from left table to right viewport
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

    // Full-height splitter between Left Table panel and Right Gantt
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

      // Resolve bandKey by Y coordinate (works even while hovering bars/groups)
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
  // Pointer Events (Selection, Drag, Resize, Vertical Reorder, Double-Click)
  // -------------------------------------------------------------------------
  _blurActiveControl() {
    const ae = document.activeElement;
    if (ae && ae !== document.body && typeof ae.blur === 'function') {
      ae.blur();
    }
  }

  _bindPointerEvents() {
    const { gridBody, ltBody } = this.dom;

    // Clicking empty space in left table also deselects cleanly
    ltBody.addEventListener('click', (e) => {
      if (e.target.closest('[data-task-id], button')) return;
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
      if (!task) return;

      // Always select on click
      if (this.selectedTaskId !== taskId) {
        this.selectedTaskId = taskId;
        this.cb.onSelect?.(taskId);
        this._updateSelectionClasses();
      }

      if (!this.canEdit) return;

      let mode = 'move';
      if (handleEl?.classList.contains('g-handle-l')) mode = 'resize_left';
      else if (handleEl?.classList.contains('g-handle-r')) mode = 'resize_right';

      // For an expanded group, only drag move from group header or resize handle;
      // for a collapsed group, dragging anywhere on .g-group-collapsed moves it!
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

      this.drag = {
        pointerId: e.pointerId,
        taskId,
        mode,
        startX: e.clientX,
        startY: e.clientY,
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
        renderDragOpts: null,
        lastValidPayload: null,
        lastValidTasks: null,
        lastValidStartDay: origStartDay,
        lastValidDuration: task.duration_days,
        lastBlockedCode: null,
      };
    });

    window.addEventListener('pointermove', (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      this._onDragMove(e);
    });

    const onEnd = (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointerId) return;
      this._onDragEnd(e.type === 'pointercancel');
    };
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);

    // Double-click opens Task Detail Modal
    gridBody.addEventListener('dblclick', (e) => {
      if (e.target.closest('.g-expand-btn, .status-icon.is-clickable')) return;
      const target = e.target.closest('[data-task-id]');
      if (!target) return;
      const taskId = target.dataset.taskId;
      const task = this.board.tasks.find((item) => item.id === taskId);
      if (!task) return;
      if (
        task.kind === 'group' &&
        !e.target.closest('.g-group-head, .g-group-collapsed')
      ) {
        return;
      }
      e.stopPropagation();
      this.cb.onOpenDetail?.(taskId);
    });
  }

  _onDragMove(e) {
    const drag = this.drag;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.active) {
      if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
      drag.active = true;
      this._clearHover?.();
      document.body.classList.add('is-dragging');
      if (drag.mode !== 'move') {
        document.body.classList.add('is-resizing-bar');
      }

      const isTopMove = drag.mode === 'move' && !drag.origTask.parent_id;
      const isChildMove = drag.mode === 'move' && Boolean(drag.origTask.parent_id);

      const baseLayout = this._computeRowLayout(drag.origTasks, {
        extraTopRow: isTopMove,
        extraLaneForGroupId: isChildMove ? drag.origTask.parent_id : null,
      });
      drag.baseRowLayouts = baseLayout.rows;
      drag.renderDragOpts = {
        minRowCount: isTopMove ? baseLayout.rows.length : 0,
        minLanesForGroup: isChildMove
          ? {
              id: drag.origTask.parent_id,
              count:
                baseLayout.rows.find((r) =>
                  r.groups.some((g) => g.id === drag.origTask.parent_id)
                )?.lanesCount || 1,
            }
          : null,
      };
      this._renderBody(drag.origTasks, drag.renderDragOpts);
      this._updateDragDatePill(
        drag.taskId,
        drag.origStartDay,
        drag.origTask.duration_days
      );
    }

    const scrollDx = this.dom.viewport.scrollLeft - drag.startScrollLeft;
    const totalDx = dx + scrollDx;
    const dCol = Math.round(totalDx / this.dayWidth);

    let newStartDay = drag.origStartDay;
    let newDuration = drag.origTask.duration_days;
    let newRowIndex = drag.origTask.row_index;
    let newLaneIndex = drag.origTask.lane_index;

    const maxCol = Math.max(0, this.visibleDays.length - 1);

    if (drag.mode === 'move') {
      const targetCol = clamp(drag.origStartCol + dCol, 0, maxCol);
      let candidateDay = this.visibleDays[targetCol].dayNum;
      if (!isWorkingDay(candidateDay, this.holidaySet)) {
        candidateDay =
          dCol >= 0
            ? nextWorkingDay(candidateDay, this.holidaySet)
            : prevWorkingDay(candidateDay, this.holidaySet);
      }
      newStartDay = candidateDay;

      const rect = this.dom.gridBody.getBoundingClientRect();
      const relY = e.clientY - rect.top;

      if (!drag.origTask.parent_id) {
        const rows = drag.baseRowLayouts;
        let hitRow = drag.origTask.row_index;
        if (rows.length > 0) {
          if (relY < rows[0].y) {
            hitRow = rows[0].rowIndex;
          } else if (
            relY >=
            rows[rows.length - 1].y + rows[rows.length - 1].height
          ) {
            hitRow = rows[rows.length - 1].rowIndex;
          } else {
            for (const r of rows) {
              if (relY >= r.y && relY < r.y + r.height) {
                hitRow = r.rowIndex;
                break;
              }
            }
          }
        }
        newRowIndex = hitRow;
      } else {
        const parentRow = drag.baseRowLayouts.find((r) =>
          r.groups.some((g) => g.id === drag.origTask.parent_id)
        );
        if (parentRow && parentRow.lanesCount > 0) {
          const lanesTopY = parentRow.y + GROUP_HEADER_H;
          const rawLane = Math.floor((relY - lanesTopY) / LANE_H);
          newLaneIndex = clamp(rawLane, 0, parentRow.lanesCount - 1);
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

    const preview = applyDragPreview(drag.origTasks, this.holidaySet, {
      taskId: drag.taskId,
      mode: drag.mode,
      startDay: newStartDay,
      durationDays: newDuration,
      rowIndex: newRowIndex,
      laneIndex: newLaneIndex,
    });

    if (preview.ok) {
      drag.lastValidPayload = preview.movePayload;
      drag.lastValidTasks = preview.tasks;
      drag.lastValidStartDay = newStartDay;
      drag.lastValidDuration = newDuration;
      drag.lastBlockedCode = null;
      this._hideDragNotice();
      this._renderBody(preview.tasks, drag.renderDragOpts || {});
      this._updateDragDatePill(drag.taskId, newStartDay, newDuration);
    } else {
      if (drag.lastBlockedCode !== preview.error_code) {
        drag.lastBlockedCode = preview.error_code;
        this._showDragNotice(translateError({ error_code: preview.error_code }));
      }
      this._updateDragDatePill(
        drag.taskId,
        drag.lastValidStartDay,
        drag.lastValidDuration
      );
    }
  }

  _onDragEnd(cancelled) {
    const drag = this.drag;
    this.drag = null;
    document.body.classList.remove('is-dragging', 'is-resizing-bar');
    this._hideDragNotice();
    this._hideDragDatePill();

    if (!drag || !drag.active) return;

    const payload = drag.lastValidPayload;
    const orig = drag.origTask;
    const changed =
      !cancelled &&
      payload &&
      (payload.start_date !== orig.start_date ||
        payload.duration_days !== orig.duration_days ||
        (!orig.parent_id && payload.row_index !== orig.row_index) ||
        (orig.parent_id && payload.lane_index !== orig.lane_index));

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

  _showDragNotice(msg) {
    const notice = this.dom.dragNotice;
    if (!notice) return;
    notice.textContent = msg;
    notice.classList.add('is-visible');
    clearTimeout(this.dragErrorTimer);
    this.dragErrorTimer = setTimeout(() => this._hideDragNotice(), 2200);
  }

  _hideDragNotice() {
    const notice = this.dom.dragNotice;
    if (!notice) return;
    clearTimeout(this.dragErrorTimer);
    notice.classList.remove('is-visible');
  }

  // -------------------------------------------------------------------------
  // Public State Setters & Navigation
  // -------------------------------------------------------------------------
  setData(board, options = {}) {
    this.board = {
      tasks: board.tasks || [],
      users: board.users || [],
      task_types: board.task_types || [],
      holidays: board.holidays || [],
      timezone: board.timezone || this.board.timezone || 'Asia/Tokyo',
    };
    this.holidaySet = new Set(this.board.holidays);
    this.userMap = new Map(this.board.users.map((u) => [u.id, u]));
    this.typeMap = new Map(this.board.task_types.map((tp) => [tp.id, tp]));
    this.todayDay = getTodayInTz(this.board.timezone);

    if (options.canEdit !== undefined) this.canEdit = options.canEdit;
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

  fitToday() {
    this.todayDay = getTodayInTz(this.board.timezone);
    const fitStart = addMonthsDay(this.todayDay, -1);
    const fitEnd = addMonthsDay(this.todayDay, 1);

    this.rangeStart = addMonthsDay(this.todayDay, -3);
    this.rangeEnd = addMonthsDay(this.todayDay, 4);

    const fitDays = buildVisibleDays(fitStart, fitEnd, {
      hideWeekends: this.hideWeekends,
      hideHolidays: this.hideHolidays,
      holidaySet: this.holidaySet,
    });
    const vpW = this.dom.viewport.clientWidth || 960;
    const cols = Math.max(10, fitDays.length);
    this.dayWidth = clamp(Math.floor(vpW / cols), 20, 58);

    this.render();
    this.scrollToCenterDay(this.todayDay);
  }

  shiftViewportMonths(deltaMonths) {
    const curCenter = this.getViewportCenterDay() ?? this.todayDay;
    const targetCenter = addMonthsDay(curCenter, deltaMonths);

    const needStart = addMonthsDay(targetCenter, -3);
    const needEnd = addMonthsDay(targetCenter, 3);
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
    const centerDay = this.getViewportCenterDay() ?? this.todayDay;
    let idx = ZOOM_STEPS.findIndex((w) => w >= this.dayWidth);
    if (idx === -1) idx = ZOOM_STEPS.length - 1;
    if (direction > 0) {
      idx = Math.min(ZOOM_STEPS.length - 1, idx + 1);
    } else {
      idx = Math.max(0, idx - 1);
    }
    const nextW = ZOOM_STEPS[idx];
    if (nextW === this.dayWidth) {
      const clamped = clamp(
        this.dayWidth + direction * 6,
        MIN_DAY_WIDTH,
        MAX_DAY_WIDTH
      );
      if (clamped === this.dayWidth) return;
      this.dayWidth = clamped;
    } else {
      this.dayWidth = nextW;
    }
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

  // Smoothly scroll horizontally ONLY if bar is outside or clipped by #W
  ensureTaskVisibleX(taskId) {
    const task = this.board.tasks.find((item) => item.id === taskId);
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
      return; // Already fully visible — do not jolt
    }

    const barMid = (barLeft + barRight) / 2;
    const targetLeft = Math.max(0, Math.round(barMid - vp.clientWidth / 2));
    if (typeof vp.scrollTo === 'function') {
      vp.scrollTo({ left: targetLeft, behavior: 'smooth' });
    } else {
      vp.scrollLeft = targetLeft;
    }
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

  _maybeExtendRange() {
    if (this.isExtending || !this.visibleDays.length) return;
    const vp = this.dom.viewport;
    const edgeThreshold = Math.max(180, this.dayWidth * 10);

    if (vp.scrollLeft < edgeThreshold) {
      this.isExtending = true;
      const oldFirstDay = this.visibleDays[0].dayNum;
      const oldScrollLeft = vp.scrollLeft;
      this.rangeStart = addMonthsDay(this.rangeStart, -3);
      this.render();
      const newIdx = findDayColumn(oldFirstDay, this.visibleDays);
      if (newIdx > 0) {
        vp.scrollLeft = oldScrollLeft + newIdx * this.dayWidth;
        this.dom.headWrap.scrollLeft = vp.scrollLeft;
      }
      this.isExtending = false;
    } else if (vp.scrollWidth - (vp.scrollLeft + vp.clientWidth) < edgeThreshold) {
      this.isExtending = true;
      this.rangeEnd = addMonthsDay(this.rangeEnd, 3);
      this.render();
      this.isExtending = false;
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  render() {
    this.visibleDays = buildVisibleDays(this.rangeStart, this.rangeEnd, {
      hideWeekends: this.hideWeekends,
      hideHolidays: this.hideHolidays,
      holidaySet: this.holidaySet,
    });
    this.gapInfo = this._computeGapInfo(this.visibleDays);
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

  _renderHeader() {
    const { gridHead, ltHead } = this.dom;
    const totalW = this.visibleDays.length * this.dayWidth;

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

    // Right month + day header
    gridHead.innerHTML = '';
    gridHead.style.width = `${totalW}px`;

    const monthRow = el('div', 'g-month-row');
    monthRow.style.width = `${totalW}px`;

    const dayRow = el('div', 'g-day-row');
    dayRow.style.width = `${totalW}px`;

    const weekdays = getWeekdays();
    let i = 0;
    while (i < this.visibleDays.length) {
      const { year, month } = this.visibleDays[i];
      let j = i + 1;
      while (
        j < this.visibleDays.length &&
        this.visibleDays[j].year === year &&
        this.visibleDays[j].month === month
      ) {
        j += 1;
      }
      const spanCols = j - i;
      const cell = el('div', 'g-month-cell', formatMonthHeader(year, month));
      cell.style.width = `${spanCols * this.dayWidth}px`;
      monthRow.appendChild(cell);
      i = j;
    }

    const showWeekday = this.dayWidth >= 16;
    for (let idx = 0; idx < this.visibleDays.length; idx++) {
      const d = this.visibleDays[idx];
      const gap = this.gapInfo[idx];
      const cls = ['g-day-cell'];
      if (d.isWeekend) cls.push('is-weekend');
      if (d.isHoliday) cls.push('is-holiday');
      if (d.dayNum === this.todayDay) cls.push('is-today');
      if (gap?.isGap) cls.push('is-gap-before');
      if (gap?.isHolidayGap) cls.push('is-gap-holiday');

      const cell = el('div', cls.join(' '));
      cell.style.width = `${this.dayWidth}px`;
      cell.title = d.iso;

      const numEl = el('span', 'g-day-num', String(d.day));
      const wdEl = el('span', 'g-day-wd', showWeekday ? weekdays[d.weekday] : '');
      cell.append(numEl, wdEl);
      dayRow.appendChild(cell);
    }

    gridHead.append(monthRow, dayRow);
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
    const maxExistingRow = rowSet.size > 0 ? Math.max(...rowSet) : -1;
    if (opts.extraTopRow) {
      rowSet.add(maxExistingRow + 1);
    }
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
      const isExtraDropRow =
        (opts.extraTopRow || (opts.minRowCount && opts.minRowCount > 0)) &&
        itemsOnRow.length === 0;

      if (groups.length === 0) {
        const band = {
          kind: isExtraDropRow ? 'drop-row' : 'temp',
          bandKey: isExtraDropRow ? null : `r:${r}`,
          y: currentY,
          height: SINGLE_ROW_H,
          rowIndex: r,
          tasks: tempTasks,
        };
        rows.push({
          rowIndex: r,
          y: currentY,
          height: SINGLE_ROW_H,
          hasGroup: false,
          hasExpandedGroup: false,
          isExtraDropRow,
          groups: [],
          expandedGroups: [],
          collapsedGroups: [],
          tempTasks,
          lanesCount: 0,
          bands: [band],
        });
        currentY += SINGLE_ROW_H;
      } else if (expandedGroups.length === 0) {
        // ALL groups on this row are collapsed -> compact single-row height!
        const band = {
          kind: 'group-collapsed',
          bandKey: `r:${r}`,
          y: currentY,
          height: SINGLE_ROW_H,
          rowIndex: r,
          groups,
          tempTasks,
        };
        rows.push({
          rowIndex: r,
          y: currentY,
          height: SINGLE_ROW_H,
          hasGroup: true,
          hasExpandedGroup: false,
          isExtraDropRow: false,
          groups,
          expandedGroups: [],
          collapsedGroups: collapsedGroupsOnRow,
          tempTasks,
          lanesCount: 0,
          bands: [band],
        });
        currentY += SINGLE_ROW_H;
      } else {
        // At least one group on this row is expanded; size lanes only from expandedGroups
        let maxLanes = 1;
        for (const g of expandedGroups) {
          const kids = childrenByParent.get(g.id) || [];
          const highestKidLane = kids.reduce(
            (m, k) => Math.max(m, k.lane_index + 1),
            0
          );
          let gLanes = Math.max(1, g.lanes || 1, highestKidLane);
          if (opts.extraLaneForGroupId === g.id) {
            gLanes = Math.max(gLanes, highestKidLane + 1);
          }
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
          height: GROUP_HEADER_H,
          rowIndex: r,
          groups,
          tempTasks,
        });

        let laneY = currentY + GROUP_HEADER_H;
        for (let l = 0; l < maxLanes; l++) {
          const laneKids = [];
          for (const g of expandedGroups) {
            const kids = childrenByParent.get(g.id) || [];
            for (const k of kids) {
              if (k.lane_index === l) laneKids.push(k);
            }
          }
          laneKids.sort((a, b) => a.start_date.localeCompare(b.start_date));
          const isExtraDropLane =
            (Boolean(opts.extraLaneForGroupId) || Boolean(opts.minLanesForGroup)) &&
            expandedGroups.some(
              (g) =>
                g.id === opts.extraLaneForGroupId ||
                g.id === opts.minLanesForGroup?.id
            ) &&
            laneKids.length === 0;

          bands.push({
            kind: isExtraDropLane ? 'drop-lane' : 'lane',
            bandKey: isExtraDropLane ? null : `r:${r}:l:${l}`,
            y: laneY,
            height: LANE_H,
            rowIndex: r,
            laneIndex: l,
            groups: expandedGroups,
            tasks: laneKids,
          });
          laneY += LANE_H;
        }

        bands.push({
          kind: 'group-bottom',
          bandKey: null,
          y: laneY,
          height: GROUP_BOTTOM_H,
          rowIndex: r,
        });

        const totalH = GROUP_HEADER_H + maxLanes * LANE_H + GROUP_BOTTOM_H;
        rows.push({
          rowIndex: r,
          y: currentY,
          height: totalH,
          hasGroup: true,
          hasExpandedGroup: true,
          isExtraDropRow: false,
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

    return { rows, totalHeight: currentY, childrenByParent };
  }

  _isTaskMatchingFilter(task, childrenByParent) {
    const f = this.legendFilter;
    if (!f) return true;
    if (f.kind === 'type') {
      if (task.kind === 'group') {
        const kids = childrenByParent.get(task.id) || [];
        return kids.some((k) => k.type_id === f.id);
      }
      return task.type_id === f.id;
    }
    if (f.kind === 'status') {
      if (task.kind === 'group') {
        if (task.status === f.value) return true;
        const kids = childrenByParent.get(task.id) || [];
        return kids.some((k) => k.status === f.value);
      }
      return task.status === f.value;
    }
    return true;
  }

  _attachStatusCycle(statusEl, task) {
    if (!this.canEdit) return;
    statusEl.classList.add('is-clickable');
    statusEl.title = t('cycleStatusTooltip');
    statusEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    statusEl.addEventListener('dblclick', (e) => e.stopPropagation());
    statusEl.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cb.onCycleStatus?.(task.id, nextStatusValue(task.status));
    });
  }

  _renderBody(tasks, opts = {}) {
    const { ltBody, gridBody, emptyState } = this.dom;
    const totalW = this.visibleDays.length * this.dayWidth;

    const { rows, totalHeight, childrenByParent } = this._computeRowLayout(
      tasks,
      opts
    );
    this.rowLayouts = rows;
    this.totalBodyHeight = Math.max(totalHeight, 120);

    if (emptyState) {
      emptyState.hidden = tasks.length > 0;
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
        }

        if (band.kind === 'group-bottom') {
          ltFrag.appendChild(tr);
          continue;
        }

        if (band.kind === 'drop-row') {
          const hint = el('div', 'lt-drop-hint', t('newRowDropHint'));
          tr.appendChild(hint);
          ltFrag.appendChild(tr);
          continue;
        }

        if (band.kind === 'drop-lane') {
          const hint = el('div', 'lt-drop-hint lt-indent', t('newLaneDropHint'));
          tr.appendChild(hint);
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

        if (band.kind === 'lane') {
          cTask.classList.add('lt-indent');
        }
        if (rowItems.length > 1) {
          cDays.classList.add('is-multi');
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
            if (item.status === 'done') nameBtn.classList.add('is-done');
            if (item.id === this.selectedTaskId) nameBtn.classList.add('is-selected');
            if (item.id === this.hoveredTaskId) nameBtn.classList.add('is-hovered');
            if (dimmed) nameBtn.classList.add('is-dimmed');
            nameBtn.title = `${status.icon} ${item.name} (${dayText})`;

            const stSpan = el('span', `status-icon status-${status.key}`, status.icon);
            this._attachStatusCycle(stSpan, item);
            nameBtn.append(stSpan, document.createTextNode(item.name));

            nameBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              this._blurActiveControl();
              this.selectedTaskId = item.id;
              this.cb.onSelect?.(item.id);
              this._updateSelectionClasses();
              this.ensureTaskVisibleX(item.id);
            });
            nameBtn.addEventListener('dblclick', (e) => {
              e.stopPropagation();
              this.cb.onOpenDetail?.(item.id);
            });
            cTaskInner.appendChild(nameBtn);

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

    // Background columns layer (gridlines + off-day shading + hidden gap dividers)
    const colsLayer = el('div', 'g-cols-layer');
    colsLayer.style.width = `${totalW}px`;
    colsLayer.style.height = `${this.totalBodyHeight}px`;

    for (let colIdx = 0; colIdx < this.visibleDays.length; colIdx++) {
      const d = this.visibleDays[colIdx];
      const gap = this.gapInfo[colIdx];
      const cls = ['g-col'];
      if (d.isWeekend) cls.push('is-weekend');
      if (d.isHoliday) cls.push('is-holiday');
      if (d.day === 1) cls.push('is-month-start');
      if (gap?.isGap) cls.push('is-gap-before');
      if (gap?.isHolidayGap) cls.push('is-gap-holiday');
      const colEl = el('div', cls.join(' '));
      colEl.style.left = `${colIdx * this.dayWidth}px`;
      colEl.style.width = `${this.dayWidth}px`;
      colsLayer.appendChild(colEl);
    }
    gFrag.appendChild(colsLayer);

    // Horizontal row dividers + synchronized row hover bands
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
      // Expanded groups -> dashed frame + visible child bars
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

        const frame = el('div', 'g-group-frame');
        frame.dataset.taskId = group.id;
        if (group.id === this.selectedTaskId) frame.classList.add('is-selected');
        if (group.id === this.hoveredTaskId) frame.classList.add('is-hovered');
        if (group.status === 'done') frame.classList.add('is-done');
        if (dimmed) frame.classList.add('is-dimmed');
        if (span.clippedLeft) frame.classList.add('is-clipped-left');
        if (span.clippedRight) frame.classList.add('is-clipped-right');
        if (this.canEdit) frame.classList.add('is-editable');

        const leftPx = span.startCol * this.dayWidth + 2;
        const widthPx = Math.max(20, span.colSpan * this.dayWidth - 4);
        const topPx = row.y + 4;
        const heightPx = Math.max(54, row.height - GROUP_BOTTOM_H - 2);

        frame.style.left = `${leftPx}px`;
        frame.style.width = `${widthPx}px`;
        frame.style.top = `${topPx}px`;
        frame.style.height = `${heightPx}px`;
        frame.style.setProperty('--owner-color', ownerColor);
        if (widthPx < 86) frame.classList.add('is-narrow');

        const head = el('div', 'g-group-head');
        head.title = this._formatTaskTooltip(group, gEnd, owner, null);

        const dot = el('span', 'owner-dot');
        dot.style.backgroundColor = ownerColor;
        const stSpan = el('span', `status-icon status-${status.key}`, status.icon);
        this._attachStatusCycle(stSpan, group);
        const titleSpan = el('span', 'g-group-title', group.name);
        head.append(dot, stSpan, titleSpan);
        if (widthPx >= 86) {
          head.appendChild(el('span', 'g-group-dur', formatDays(group.duration_days)));
        }
        frame.appendChild(head);

        if (this.canEdit) {
          if (!span.clippedLeft) frame.appendChild(el('div', 'g-handle-l'));
          if (!span.clippedRight) frame.appendChild(el('div', 'g-handle-r'));
        }

        tasksLayer.appendChild(frame);

        // Child task bars for this expanded group
        const kids = childrenByParent.get(group.id) || [];
        for (const child of kids) {
          const barY = row.y + GROUP_HEADER_H + child.lane_index * LANE_H + 4;
          const barEl = this._createTaskBar(child, barY, 26, childrenByParent);
          if (barEl) tasksLayer.appendChild(barEl);
        }
      }

      // Collapsed groups -> compact summary bar with progress indicator
      for (const group of row.collapsedGroups) {
        const barEl = this._createCollapsedGroupBar(
          group,
          row.y + 5,
          28,
          childrenByParent
        );
        if (barEl) tasksLayer.appendChild(barEl);
      }

      // Temporary top-level tasks on this row
      for (const temp of row.tempTasks) {
        const barY = row.y + 5;
        const barEl = this._createTaskBar(temp, barY, 28, childrenByParent);
        if (barEl) tasksLayer.appendChild(barEl);
      }
    }

    gFrag.appendChild(tasksLayer);
    gridBody.appendChild(gFrag);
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

    const bar = el('div', 'g-bar g-group-collapsed');
    bar.dataset.taskId = group.id;
    if (group.id === this.selectedTaskId) bar.classList.add('is-selected');
    if (group.id === this.hoveredTaskId) bar.classList.add('is-hovered');
    if (group.status === 'done') bar.classList.add('is-done');
    if (dimmed) bar.classList.add('is-dimmed');
    if (span.clippedLeft) bar.classList.add('is-clipped-left');
    if (span.clippedRight) bar.classList.add('is-clipped-right');
    if (this.canEdit) bar.classList.add('is-editable');

    const leftPx = span.startCol * this.dayWidth + 2;
    const widthPx = Math.max(20, span.colSpan * this.dayWidth - 4);

    const isTiny = widthPx < 42;
    const isNarrow = !isTiny && widthPx < 84;
    if (isTiny) bar.classList.add('is-tiny');
    else if (isNarrow) bar.classList.add('is-narrow');

    bar.style.left = `${leftPx}px`;
    bar.style.top = `${topPx}px`;
    bar.style.width = `${widthPx}px`;
    bar.style.height = `${heightPx}px`;
    bar.style.borderLeftColor = ownerColor;
    bar.title = this._formatTaskTooltip(
      group,
      e,
      owner,
      null,
      totalKids > 0 ? `${doneKids}/${totalKids}` : null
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
    this._attachStatusCycle(stSpan, group);

    if (isTiny) {
      content.appendChild(expBtn);
    } else if (isNarrow) {
      content.append(expBtn, stSpan, el('span', 'g-bar-name', group.name));
    } else {
      content.append(expBtn, stSpan, el('span', 'g-bar-name', group.name));
      if (totalKids > 0 && widthPx >= 112) {
        content.appendChild(
          el('span', 'g-group-count', `${doneKids}/${totalKids}`)
        );
      }
      content.appendChild(el('span', 'g-bar-dur', formatDays(group.duration_days)));
    }
    bar.appendChild(content);

    // Bottom 3px progress track & fill bar (when children exist)
    if (totalKids > 0) {
      const pct = Math.round((doneKids / totalKids) * 100);
      const track = el('div', 'g-progress-track');
      const fill = el('div', 'g-progress-fill');
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      bar.appendChild(track);
    }

    if (this.canEdit) {
      if (!span.clippedLeft) bar.appendChild(el('div', 'g-handle-l'));
      if (!span.clippedRight) bar.appendChild(el('div', 'g-handle-r'));
    }

    return bar;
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
    const bgColor = typeObj?.color || '#94a3b8';
    const fgColor = getContrastTextColor(bgColor);
    const status = getStatusInfo(task.status);
    const dimmed = !this._isTaskMatchingFilter(task, childrenByParent);

    const bar = el('div', 'g-bar');
    bar.dataset.taskId = task.id;
    if (task.id === this.selectedTaskId) bar.classList.add('is-selected');
    if (task.id === this.hoveredTaskId) bar.classList.add('is-hovered');
    if (task.status === 'done') bar.classList.add('is-done');
    if (dimmed) bar.classList.add('is-dimmed');
    if (span.clippedLeft) bar.classList.add('is-clipped-left');
    if (span.clippedRight) bar.classList.add('is-clipped-right');
    if (this.canEdit) bar.classList.add('is-editable');

    const padX = task.parent_id ? 3 : 2;
    const leftPx = span.startCol * this.dayWidth + padX;
    const widthPx = Math.max(18, span.colSpan * this.dayWidth - padX * 2);

    const isTiny = widthPx < 36;
    const isNarrow = !isTiny && widthPx < 78;
    if (isTiny) bar.classList.add('is-tiny');
    else if (isNarrow) bar.classList.add('is-narrow');

    bar.style.left = `${leftPx}px`;
    bar.style.top = `${topPx}px`;
    bar.style.width = `${widthPx}px`;
    bar.style.height = `${heightPx}px`;
    bar.style.backgroundColor = bgColor;
    bar.style.color = fgColor;
    bar.style.borderLeftColor = ownerColor;
    bar.title = this._formatTaskTooltip(task, e, owner, typeObj);

    const content = el('div', 'g-bar-content');
    const stSpan = el(
      'span',
      `g-bar-status status-icon status-${status.key}`,
      status.icon
    );
    this._attachStatusCycle(stSpan, task);

    if (isTiny) {
      content.appendChild(stSpan);
    } else if (isNarrow) {
      const nameSpan = el('span', 'g-bar-name', task.name);
      content.append(stSpan, nameSpan);
    } else {
      const nameSpan = el('span', 'g-bar-name', task.name);
      const durSpan = el('span', 'g-bar-dur', formatDays(task.duration_days));
      content.append(stSpan, nameSpan, durSpan);
    }
    bar.appendChild(content);

    if (this.canEdit) {
      if (!span.clippedLeft) bar.appendChild(el('div', 'g-handle-l'));
      if (!span.clippedRight) bar.appendChild(el('div', 'g-handle-r'));
    }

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
      return exactCol * this.dayWidth + Math.floor(this.dayWidth / 2);
    }
    const nextCol = findNearestColumnAtOrAfter(this.todayDay, this.visibleDays);
    return nextCol * this.dayWidth;
  }

  _updateSelectionClasses() {
    const sel = this.selectedTaskId;
    this.dom.gridBody.querySelectorAll('[data-task-id]').forEach((node) => {
      node.classList.toggle('is-selected', node.dataset.taskId === sel);
    });
    this.dom.ltBody.querySelectorAll('.lt-item[data-task-id]').forEach((node) => {
      node.classList.toggle('is-selected', node.dataset.taskId === sel);
    });
  }
}
