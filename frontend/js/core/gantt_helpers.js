// Pure Gantt bar visual, geometry, and UI-scale view-pref helpers (zero DOM dependencies)

export const MIN_DAY_WIDTH = 16;
export const MAX_DAY_WIDTH = 84;
export const LEGACY_DAY_DEFAULT_WIDTH = 28;
export const DEFAULT_PAST_DAYS = 14;

export const UI_SCALE_METRICS = {
  compact: {
    singleRowH: 38,
    groupHeaderH: 36,
    laneH: 34,
    groupBottomH: 8,
    spareRowH: 10,
    barH: 26,
    tempBarH: 28,
    barPadY: 4,
    tempPadY: 5,
    collapsedBarH: 30,
    archivedHeaderH: 32,
    archivedRowH: 36,
    milestonePinSz: 22,
    dayDefaultWidth: 28,
    colDefaults: { task: 176, owner: 86, days: 62 },
  },
  standard: {
    singleRowH: 44,
    groupHeaderH: 42,
    laneH: 40,
    groupBottomH: 10,
    spareRowH: 10,
    barH: 30,
    tempBarH: 32,
    barPadY: 5,
    tempPadY: 6,
    collapsedBarH: 34,
    archivedHeaderH: 36,
    archivedRowH: 42,
    milestonePinSz: 26,
    dayDefaultWidth: 34,
    colDefaults: { task: 205, owner: 98, days: 70 },
  },
  large: {
    singleRowH: 48,
    groupHeaderH: 46,
    laneH: 44,
    groupBottomH: 10,
    spareRowH: 12,
    barH: 34,
    tempBarH: 36,
    barPadY: 5,
    tempPadY: 6,
    collapsedBarH: 38,
    archivedHeaderH: 40,
    archivedRowH: 46,
    milestonePinSz: 28,
    dayDefaultWidth: 38,
    colDefaults: { task: 225, owner: 108, days: 76 },
  },
};

export function normalizeUiScale(scale) {
  return UI_SCALE_METRICS[scale] ? scale : 'standard';
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// Direction A: base color is the task type color; completed portion (0%..progress%) is faded
// with a 50% white translucent mask, while remaining work stays vivid in the base color.
export function buildTaskProgressBackground(baseColor, progress) {
  const c = baseColor || '#94a3b8';
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  if (pct <= 0) {
    return c;
  }
  if (pct >= 100) {
    return `linear-gradient(90deg, rgba(255, 255, 255, 0.5) 0%, rgba(255, 255, 255, 0.5) 100%), ${c}`;
  }
  return `linear-gradient(90deg, rgba(255, 255, 255, 0.5) 0%, rgba(255, 255, 255, 0.5) ${pct}%, transparent ${pct}%, transparent 100%), ${c}`;
}

// Determine legible text style across 0% (pure base), 1-94% (split mask/base), and 95-100% (faded).
export function getTaskBarTextStyle(hex, progress = 0) {
  if (!hex || typeof hex !== 'string') {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false, isSplitLight: false };
  }
  let clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    clean = clean
      .split('')
      .map((ch) => ch + ch)
      .join('');
  }
  if (clean.length !== 6) {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false, isSplitLight: false };
  }
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false, isSplitLight: false };
  }

  const baseYiq = (r * 299 + g * 587 + b * 114) / 1000;
  if (baseYiq >= 125) {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false, isSplitLight: false };
  }

  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  if (pct >= 50) {
    // Task title sits across the left half; once >= 50% is lightened by the 50% white overlay,
    // check blended luminance so dark text stays WCAG-legible over the faded left side.
    const br = Math.round((r + 255) / 2);
    const bg = Math.round((g + 255) / 2);
    const bb = Math.round((b + 255) / 2);
    const blendedYiq = (br * 299 + bg * 587 + bb * 114) / 1000;
    if (blendedYiq >= 135) {
      return {
        color: '#0f172a',
        isDarkFill: false,
        isSplitDark: false,
        isSplitLight: pct < 95,
      };
    }
  }

  return {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: pct > 0 && pct < 95,
    isSplitLight: false,
  };
}

export function getTaskContrastTextColor(hex, progress = 0) {
  return getTaskBarTextStyle(hex, progress).color;
}

export function buildGroupProgressBackground(progress) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  if (pct <= 0) {
    return 'var(--bg-group-collapsed)';
  }
  return `linear-gradient(90deg, color-mix(in srgb, var(--accent) 18%, var(--bg-group-collapsed)) 0%, color-mix(in srgb, var(--accent) 18%, var(--bg-group-collapsed)) ${pct}%, var(--bg-group-collapsed) ${pct}%, var(--bg-group-collapsed) 100%)`;
}

// Compute exact milestone geometry so the diamond pin ALWAYS centers on guideX across every scale/zoom.
export function computeMilestoneGeometry(span, dayWidth, pinSize = 26, padX = 2) {
  const guideX = Math.round((span.startCol + span.colSpan / 2) * dayWidth);
  const rawWidth = Math.round(span.colSpan * dayWidth) - padX * 2;
  const minW = Math.max(22, Math.round(pinSize));
  if (rawWidth >= minW) {
    return {
      guideX,
      leftPx: Math.round(span.startCol * dayWidth) + padX,
      widthPx: rawWidth,
      hasSpanBand: rawWidth > minW + 6,
      pinSize: minW,
    };
  }
  return {
    guideX,
    leftPx: Math.round(guideX - minW / 2),
    widthPx: minW,
    hasSpanBand: false,
    pinSize: minW,
  };
}

// Resolve persisted view preferences against active UI scale (handles legacy 28px upgrade cleanly).
export function resolveViewPrefs(prefs = {}, uiScale = 'standard') {
  const normScale = normalizeUiScale(uiScale);
  const metrics = UI_SCALE_METRICS[normScale];
  const defaultW = metrics.dayDefaultWidth;

  let dayScaleWidth = defaultW;
  let dayWidthCustomized = false;

  if (Number.isFinite(prefs?.dayWidth)) {
    const savedW = clamp(Math.round(prefs.dayWidth), MIN_DAY_WIDTH, MAX_DAY_WIDTH);
    if (prefs.dayWidthCustomized === false) {
      dayScaleWidth = defaultW;
      dayWidthCustomized = false;
    } else if (prefs.dayWidthCustomized === true) {
      dayScaleWidth = savedW;
      dayWidthCustomized = true;
    } else if (savedW === LEGACY_DAY_DEFAULT_WIDTH && normScale !== 'compact') {
      // Legacy pre-UI-scale default (28px): upgrade seamlessly to the new scale's default width.
      dayScaleWidth = defaultW;
      dayWidthCustomized = false;
    } else {
      dayScaleWidth = savedW;
      dayWidthCustomized = savedW !== defaultW;
    }
  }

  return { dayScaleWidth, dayWidthCustomized };
}

export function computeUiScaleTransition({
  nextScale,
  currentTimelineScale = 'day',
  hasSavedColWidths = false,
  maxPanelWidth = 640,
}) {
  const uiScale = normalizeUiScale(nextScale);
  const metrics = UI_SCALE_METRICS[uiScale];
  const result = {
    uiScale,
    metrics,
    dayScaleWidth: metrics.dayDefaultWidth,
    dayWidthCustomized: false,
    dayWidth: currentTimelineScale === 'day' ? metrics.dayDefaultWidth : null,
    colWidths: null,
    ltPanelWidth: null,
  };
  if (!hasSavedColWidths) {
    const colWidths = { ...metrics.colDefaults };
    const totalCols = colWidths.task + colWidths.owner + colWidths.days;
    result.colWidths = colWidths;
    result.ltPanelWidth = clamp(totalCols, 160, maxPanelWidth);
  }
  return result;
}

// Resolve top-level vertical drag target:
// - Top/bottom edge of any row (or above row 0 / below last row) -> insert as its own row
// - Middle of a row -> merge onto that row if non-overlapping, with automatic insert fallback
export function resolveTopVerticalDrop(realRows, relY) {
  const n = realRows.length;
  if (n === 0) {
    return { insert: true, insertIndex: 0, rowIndex: 0, lineY: 2 };
  }
  const first = realRows[0];
  const last = realRows[n - 1];
  const firstEdge = first.hasExpandedGroup
    ? Math.min(28, Math.max(12, Math.round(first.height * 0.22)))
    : Math.min(14, Math.max(8, Math.round(first.height * 0.28)));
  const lastEdge = last.hasExpandedGroup
    ? Math.min(28, Math.max(12, Math.round(last.height * 0.22)))
    : Math.min(14, Math.max(8, Math.round(last.height * 0.28)));

  if (relY < first.y + firstEdge) {
    return {
      insert: true,
      insertIndex: first.rowIndex,
      rowIndex: first.rowIndex,
      lineY: Math.max(2, Math.round(first.y)),
    };
  }
  if (relY >= last.y + last.height - lastEdge) {
    return {
      insert: true,
      insertIndex: last.rowIndex + 1,
      rowIndex: last.rowIndex + 1,
      lineY: Math.max(2, Math.round(last.y + last.height - 2)),
    };
  }

  for (let i = 0; i < n; i++) {
    const r = realRows[i];
    if (relY < r.y || relY >= r.y + r.height) continue;
    const edge = r.hasExpandedGroup
      ? Math.min(28, Math.max(12, Math.round(r.height * 0.22)))
      : Math.min(14, Math.max(8, Math.round(r.height * 0.28)));
    if (relY < r.y + edge) {
      return {
        insert: true,
        insertIndex: r.rowIndex,
        rowIndex: r.rowIndex,
        lineY: Math.max(2, Math.round(r.y - 1)),
      };
    }
    if (relY >= r.y + r.height - edge) {
      return {
        insert: true,
        insertIndex: r.rowIndex + 1,
        rowIndex: r.rowIndex + 1,
        lineY: Math.max(2, Math.round(r.y + r.height - 1)),
      };
    }
    const upperHalf = relY < r.y + r.height / 2;
    return {
      insert: false,
      rowIndex: r.rowIndex,
      fallbackInsertIndex: upperHalf ? r.rowIndex : r.rowIndex + 1,
      fallbackLineY: upperHalf
        ? Math.max(2, Math.round(r.y - 1))
        : Math.max(2, Math.round(r.y + r.height - 1)),
    };
  }

  return {
    insert: true,
    insertIndex: last.rowIndex + 1,
    rowIndex: last.rowIndex + 1,
    lineY: Math.max(2, Math.round(last.y + last.height - 2)),
  };
}

// Resolve child-lane vertical drag target inside a parent group:
// - Top/bottom edge of any lane (or above lane 0 / below last lane) -> insert as its own lane
// - Middle of a lane -> merge onto that lane if non-overlapping, with automatic insert fallback
export function resolveChildVerticalDrop({ lanesTopY, laneH, lanesCount, relY }) {
  const n = Math.max(1, lanesCount || 1);
  const edge = Math.min(12, Math.max(8, Math.round(laneH * 0.28)));
  const bottomY = lanesTopY + n * laneH;

  if (relY < lanesTopY + edge) {
    return {
      insert: true,
      insertIndex: 0,
      laneIndex: 0,
      lineY: Math.max(2, Math.round(lanesTopY)),
    };
  }
  if (relY >= bottomY - edge) {
    return {
      insert: true,
      insertIndex: n,
      laneIndex: n,
      lineY: Math.max(2, Math.round(bottomY - 1)),
    };
  }

  const lane = clamp(Math.floor((relY - lanesTopY) / laneH), 0, n - 1);
  const laneTop = lanesTopY + lane * laneH;
  const offset = relY - laneTop;
  if (offset < edge) {
    return {
      insert: true,
      insertIndex: lane,
      laneIndex: lane,
      lineY: Math.max(2, Math.round(laneTop - 1)),
    };
  }
  if (offset >= laneH - edge) {
    return {
      insert: true,
      insertIndex: lane + 1,
      laneIndex: lane + 1,
      lineY: Math.max(2, Math.round(laneTop + laneH - 1)),
    };
  }
  const upperHalf = offset < laneH / 2;
  return {
    insert: false,
    laneIndex: lane,
    fallbackInsertIndex: upperHalf ? lane : lane + 1,
    fallbackLineY: upperHalf
      ? Math.max(2, Math.round(laneTop - 1))
      : Math.max(2, Math.round(laneTop + laneH - 1)),
  };
}

// Compute day-scale scrollLeft showing `anchorCol` on the left while guaranteeing
// Today (`todayCol`) never gets pushed past `maxTodayFraction` of the viewport
// (prevents Today from scrolling off-screen when zoomed in or showing weekends).
export function computeDayOffsetScrollLeft({
  todayCol,
  anchorCol,
  dayWidth,
  viewportWidth,
  maxTodayFraction = 0.65,
}) {
  const idealLeft = anchorCol * dayWidth;
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return Math.max(0, Math.round(idealLeft));
  }
  const todayCenterX = todayCol * dayWidth + dayWidth / 2;
  const minLeftToKeepTodayVisible = todayCenterX - viewportWidth * maxTodayFraction;
  return Math.max(0, Math.round(Math.max(idealLeft, minLeftToKeepTodayVisible)));
}

// Require clear vertical drag intent before activating #LT row/item reorder,
// preventing 5px horizontal mouse jitter on clicks from accidentally splitting merged rows.
export function shouldActivateLeftReorderDrag({ dx, dy, splitSingleItem = false }) {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (splitSingleItem) {
    return absY >= 12 && absY > absX;
  }
  return absY >= 6 && absY >= absX * 0.75;
}

// Reconcile a Gantt bar vertical drop zone with drag direction & own-row occupancy:
// - Suppresses accidental self-row edge inserts during predominantly horizontal date drags
//   (critical for expanded group headers and merged rows).
// - Normalizes sole-item self-row edge drops to `insert: false` so horizontal moves don't emit
//   spurious `insert: true` payloads.
export function resolveVerticalMoveIntent({
  drop,
  ownIndex,
  peerCount = 1,
  dx = 0,
  dy = 0,
}) {
  if (!drop) {
    return { insert: false, targetIndex: ownIndex, lineY: null, fallback: null };
  }
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (drop.insert) {
    const isOwnBoundary = drop.insertIndex === ownIndex || drop.insertIndex === ownIndex + 1;
    if (isOwnBoundary) {
      // Sole task on its row/lane inserting right above/below itself is a no-op -> keep merge mode
      if (peerCount <= 1) {
        return { insert: false, targetIndex: ownIndex, lineY: null, fallback: null };
      }
      // On a merged row/lane, require deliberate vertical pull rather than horizontal drift
      if (absY < 14 || absX >= absY) {
        return { insert: false, targetIndex: ownIndex, lineY: null, fallback: null };
      }
    }
    return {
      insert: true,
      targetIndex: drop.insertIndex,
      lineY: drop.lineY,
      fallback: null,
    };
  }

  return {
    insert: false,
    targetIndex: drop.rowIndex ?? drop.laneIndex ?? ownIndex,
    lineY: null,
    fallback: {
      index: drop.fallbackInsertIndex,
      lineY: drop.fallbackLineY,
    },
  };
}

// Compute next day-column width for zoom buttons (+/-) without boundary inversion
// when `currentWidth` sits below `steps[0]` (e.g. 16px reached via Ctrl+wheel).
/**
 * Pick the timeline scale and day width that show `columnCount` day columns inside
 * `viewportWidth` ("zoom to all tasks"). Stays on the day scale while a column can be at least
 * MIN_DAY_WIDTH wide; otherwise falls back to the finest coarser scale that fits.
 * `coarseScales` is ordered finest first: [{ scale, dayWidth }].
 */
export function computeFitAllView({
  columnCount,
  viewportWidth,
  coarseScales = [],
  maxDayWidth = 58,
}) {
  const cols = Math.max(1, Math.round(Number(columnCount) || 1));
  const vpW = Math.max(1, Number(viewportWidth) || 1);
  const fitW = Math.floor(vpW / cols);
  if (fitW >= MIN_DAY_WIDTH || !coarseScales.length) {
    return { scale: 'day', dayWidth: clamp(fitW, MIN_DAY_WIDTH, Math.min(maxDayWidth, MAX_DAY_WIDTH)) };
  }
  const fitting = coarseScales.find((s) => s.dayWidth * cols <= vpW);
  const chosen = fitting || coarseScales[coarseScales.length - 1];
  return { scale: chosen.scale, dayWidth: chosen.dayWidth };
}

// Height the app shell needs so the chart viewport shows all of its content without scrolling.
export function computePrintShellHeight(shellHeight, viewportHeight, contentHeight) {
  const chrome = Math.max(0, (Number(shellHeight) || 0) - (Number(viewportHeight) || 0));
  return Math.ceil(chrome + Math.max(Number(contentHeight) || 0, Number(viewportHeight) || 0));
}

export function computeNextZoomWidth(
  currentWidth,
  direction,
  steps = [18, 22, 26, 30, 36, 44, 54, 66, 84]
) {
  const cur = clamp(Math.round(Number(currentWidth) || steps[0]), MIN_DAY_WIDTH, MAX_DAY_WIDTH);
  if (direction > 0) {
    const nextStep = steps.find((w) => w > cur);
    return nextStep !== undefined ? nextStep : clamp(cur + 6, MIN_DAY_WIDTH, MAX_DAY_WIDTH);
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i] < cur) return steps[i];
  }
  return clamp(cur - 6, MIN_DAY_WIDTH, MAX_DAY_WIDTH);
}

// ---------------------------------------------------------------------------
// Legend filter (type / status / owner / open-only) and member edit scope
// ---------------------------------------------------------------------------
const LEGEND_FILTER_STATUSES = new Set(['todo', 'in_progress', 'done']);

export function normalizeLegendFilter(f) {
  if (!f) return null;
  const typeId = f.typeId !== null && f.typeId !== undefined ? Number(f.typeId) : null;
  const status = f.status && LEGEND_FILTER_STATUSES.has(f.status) ? f.status : null;
  const ownerId = f.ownerId !== null && f.ownerId !== undefined ? Number(f.ownerId) : null;
  // "Open only" hides done tasks, so it cannot be combined with the Done status chip.
  const openOnly = Boolean(f.openOnly) && status !== 'done';
  const query = normalizeSearchQuery(f.query);
  if (typeId === null && status === null && ownerId === null && !openOnly && !query) return null;
  return { typeId, status, ownerId, openOnly, query };
}

export const MAX_SEARCH_QUERY_LENGTH = 80;

// Task-name search text as stored in the filter: trimmed, single-spaced, length-capped.
export function normalizeSearchQuery(raw) {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SEARCH_QUERY_LENGTH);
}

// Case- and width-insensitive (NFKC) folding so "ＡＰＩ" finds "api" and half-width kana match.
function foldForSearch(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase();
}

// Every space-separated word of the query must occur in the task name.
export function taskNameMatchesQuery(name, query) {
  const q = normalizeSearchQuery(query);
  if (!q) return true;
  const hay = foldForSearch(name);
  return foldForSearch(q)
    .split(' ')
    .every((word) => hay.includes(word));
}

// `children` are the task's child items when it is a group (ignored otherwise).
export function taskMatchesLegendFilter(task, children, filter) {
  const f = normalizeLegendFilter(filter);
  if (!f) return true;
  const hasType = f.typeId !== null;
  const hasStatus = f.status !== null;
  const hasOwner = f.ownerId !== null;

  const matchesOwnFields = (item, { checkType }) => {
    if (checkType && hasType && item.type_id !== f.typeId) return false;
    if (hasStatus && item.status !== f.status) return false;
    if (hasOwner && item.owner_id !== f.ownerId) return false;
    if (f.openOnly && item.status === 'done') return false;
    if (f.query && !taskNameMatchesQuery(item.name, f.query)) return false;
    return true;
  };

  if (task.kind === 'group') {
    if ((children || []).some((kid) => matchesOwnFields(kid, { checkType: true }))) return true;
    // Groups carry no type, so a type filter only ever matches through children.
    return hasType ? false : matchesOwnFields(task, { checkType: false });
  }
  return matchesOwnFields(task, { checkType: true });
}

export function isMyOpenTasksFilter(filter, userId) {
  const f = normalizeLegendFilter(filter);
  return Boolean(f) && userId !== null && userId !== undefined && f.ownerId === Number(userId) && f.openOnly;
}

// One-click "my tasks": owner = me and not done. Clicking again clears those two dimensions only.
export function toggleMyOpenTasksFilter(filter, userId) {
  const cur = normalizeLegendFilter(filter) || {
    typeId: null,
    status: null,
    ownerId: null,
    openOnly: false,
    query: '',
  };
  if (isMyOpenTasksFilter(cur, userId)) {
    return normalizeLegendFilter({ ...cur, ownerId: null, openOnly: false });
  }
  return normalizeLegendFilter({
    ...cur,
    ownerId: Number(userId),
    openOnly: true,
    status: cur.status === 'done' ? null : cur.status,
  });
}

// ---------------------------------------------------------------------------
// Saved views: a named filter combination, stored as the filter part of the board URL
// (`owner=member_a&open=1&q=api`) so applying a view is the same as opening that link.
// ---------------------------------------------------------------------------
export const VIEW_QUERY_KEYS = ['owner', 'status', 'type', 'open', 'q', 'archived'];
export const MAX_SAVED_VIEWS = 20;
export const MAX_VIEW_NAME_LENGTH = 40;

// Keep only filter parameters, in a fixed order, so equal filters give equal strings.
export function buildViewQuery(search) {
  const src = new URLSearchParams(String(search ?? '').replace(/^\?/, ''));
  const out = new URLSearchParams();
  for (const key of VIEW_QUERY_KEYS) {
    const val = src.get(key);
    if (val !== null && val !== '') out.set(key, val);
  }
  return out.toString();
}

export function normalizeViewName(name) {
  return String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_VIEW_NAME_LENGTH);
}

// Accepts whatever localStorage held; drops malformed entries and duplicates (first wins).
export function normalizeSavedViews(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const views = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const name = normalizeViewName(item.name);
    const query = buildViewQuery(item.query);
    if (!name || !query || seen.has(name)) continue;
    seen.add(name);
    views.push({ name, query });
    if (views.length >= MAX_SAVED_VIEWS) break;
  }
  return views;
}

// Saving under an existing name replaces that view in place; a new name is appended.
export function upsertSavedView(views, name, search) {
  const cleanName = normalizeViewName(name);
  const query = buildViewQuery(search);
  const list = normalizeSavedViews(views);
  if (!cleanName || !query) return list;
  const idx = list.findIndex((v) => v.name === cleanName);
  if (idx >= 0) {
    list[idx] = { name: cleanName, query };
    return list;
  }
  return normalizeSavedViews([...list, { name: cleanName, query }]);
}

export function removeSavedView(views, name) {
  const cleanName = normalizeViewName(name);
  return normalizeSavedViews(views).filter((v) => v.name !== cleanName);
}

// The saved view whose filter equals the current URL filter, if any.
export function findActiveSavedView(views, search) {
  const query = buildViewQuery(search);
  if (!query) return null;
  return normalizeSavedViews(views).find((v) => v.query === query) || null;
}

// Boards ---------------------------------------------------------------------
export const MAX_BOARD_NAME_LENGTH = 60;

// `?board=` value -> board id, or null (= the default board) for anything that is not a positive integer.
export function parseBoardParam(raw) {
  const text = String(raw ?? '').trim();
  if (!/^[1-9]\d{0,9}$/.test(text)) return null;
  return Number(text);
}

// What the header board switcher offers. Members only see it once there is a choice to make;
// administrators always do, because creating the second board starts there.
export function buildBoardSwitcherModel(boards, current, { isAdmin = false } = {}) {
  const list = Array.isArray(boards) ? boards.filter((b) => b && Number.isInteger(b.id)) : [];
  const active = list.filter((b) => !b.archived);
  const archived = list.filter((b) => b.archived);
  // A board opened by link that the list does not carry (archived, for a member) is still shown.
  if (current && Number.isInteger(current.id) && !list.some((b) => b.id === current.id)) {
    (current.archived ? archived : active).push(current);
  }
  const actions = [];
  if (isAdmin) {
    actions.push('new');
    if (current) {
      actions.push('rename');
      if (current.archived) actions.push('unarchive');
      else if (!current.is_default) actions.push('archive');
    }
  }
  return {
    visible: isAdmin || active.length + archived.length > 1,
    active,
    archived,
    actions,
  };
}

// Layout class for a viewport width (docs/DESIGN.md breakpoints; keep in step with the media queries).
// 'sm' is the read-only phone view, 'md' hides secondary controls behind toggles, 'lg' is full editing.
export const BREAKPOINT_SM = 672;
export const BREAKPOINT_LG = 1056;

export function resolveLayoutClass(width) {
  const w = Number(width);
  if (!Number.isFinite(w) || w >= BREAKPOINT_LG) return 'lg';
  return w < BREAKPOINT_SM ? 'sm' : 'md';
}

// What the signed-in user may edit in a task's detail dialog:
// 'full' (admin), 'values' (member on a task they own: status / progress / note / custom field values), or 'none'.
export function resolveTaskEditScope({ user, task, editMode, isSnapshot = false, isArchived = false }) {
  if (!user || !task || !editMode || isSnapshot || isArchived) return 'none';
  if (user.role === 'admin') return 'full';
  return task.owner_id === user.id ? 'values' : 'none';
}

// A task's place in the hierarchy as one value: 'top' (ad hoc task), 'group', or 'child:<group id>'.
export function hierarchyValueOf(task) {
  if (task?.kind === 'group') return 'group';
  return task?.parent_id ? `child:${task.parent_id}` : 'top';
}

// The request body that moves a task to `value`.
export function hierarchyRequestFor(value) {
  if (value === 'group') return { kind: 'group', parent_id: null };
  if (String(value).startsWith('child:')) return { kind: 'task', parent_id: String(value).slice(6) };
  return { kind: 'task', parent_id: null };
}

// Every place `task` could take, in board order. A group that still has tasks can only stay a group.
export function hierarchyChoices(task, tasks) {
  const list = tasks || [];
  const locked = task.kind === 'group' && list.some((item) => item.parent_id === task.id);
  const groups = list
    .filter((item) => item.kind === 'group' && item.id !== task.id)
    .sort((a, b) => (a.row_index || 0) - (b.row_index || 0));
  return [
    { value: 'top', disabled: locked },
    { value: 'group', disabled: false },
    ...groups.map((group) => ({ value: `child:${group.id}`, name: group.name, disabled: locked })),
  ];
}

// The board's custom fields a task does not hold yet, in board order: what "add property" offers.
export function unusedBoardFields(boardFields, taskFields) {
  const used = new Set((taskFields || []).map((cf) => cf.id));
  return (boardFields || []).filter((field) => !used.has(field.id));
}

// A board field as a new, empty entry of a task.
export function boardFieldEntry(field) {
  return {
    id: field.id,
    label: field.label || '',
    type: field.type,
    value: '',
    options: (field.options || []).map((opt) => ({ ...opt })),
  };
}

// PATCH body for a 'values' edit. Field definitions (id / label / type / options) are copied from the
// stored task, and from the board for a field added to the task, so only values can differ — the
// server rejects anything else with 403. Added fields follow the task's own, in the order added.
export function buildMemberTaskPatch({
  status,
  progress,
  note,
  originalFields = [],
  editedFields = [],
  boardFields = [],
}) {
  const editedById = new Map((editedFields || []).map((cf) => [cf.id, cf]));
  const valueOf = (cf, fallback) => String((cf ? cf.value : fallback) ?? '').trim();
  const kept = (originalFields || []).map((cf) => ({ ...cf, value: valueOf(editedById.get(cf.id), cf.value) }));
  const keptIds = new Set(kept.map((cf) => cf.id));
  const offered = new Map(unusedBoardFields(boardFields, kept).map((field) => [field.id, field]));
  const added = [];
  for (const cf of editedFields || []) {
    const field = offered.get(cf.id);
    // A member cannot take a saved field off again, so one left empty is not put on the task.
    if (!field || keptIds.has(cf.id) || !valueOf(cf, '')) continue;
    keptIds.add(cf.id);
    added.push({ ...boardFieldEntry(field), value: valueOf(cf, '') });
  }
  const payload = {
    status,
    note: note ?? '',
    custom_fields: [...kept, ...added],
  };
  if (progress !== null && progress !== undefined) {
    const pVal = parseInt(progress, 10);
    payload.progress = Number.isInteger(pVal) ? clamp(pVal, 0, 100) : 0;
  }
  return payload;
}

// Whether a press on a task adds it to / takes it from the selection of several tasks instead
// of selecting it alone. A touch screen has no modifier keys: there a long press starts the
// selection and, while one exists, every tap changes it.
export function shouldToggleMultiSelect(event, selectionSize) {
  if (!event) return false;
  if (event.ctrlKey || event.metaKey || event.shiftKey) return true;
  return event.pointerType === 'touch' && selectionSize > 0;
}

export const LONG_PRESS_MS = 500;
