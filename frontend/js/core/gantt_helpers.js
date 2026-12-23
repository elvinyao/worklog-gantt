// Pure Gantt bar visual, geometry, and UI-scale view-pref helpers (zero DOM dependencies)

export const MIN_DAY_WIDTH = 16;
export const MAX_DAY_WIDTH = 84;
export const LEGACY_DAY_DEFAULT_WIDTH = 28;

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
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false };
  }
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false };
  }
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false };
  }

  const baseYiq = (r * 299 + g * 587 + b * 114) / 1000;
  if (baseYiq >= 125) {
    return { color: '#0f172a', isDarkFill: false, isSplitDark: false };
  }

  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  if (pct >= 95) {
    const br = Math.round((r + 255) / 2);
    const bg = Math.round((g + 255) / 2);
    const bb = Math.round((b + 255) / 2);
    const blendedYiq = (br * 299 + bg * 587 + bb * 114) / 1000;
    if (blendedYiq >= 125) {
      return { color: '#0f172a', isDarkFill: false, isSplitDark: false };
    }
  }

  return {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: pct > 0 && pct < 95,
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
