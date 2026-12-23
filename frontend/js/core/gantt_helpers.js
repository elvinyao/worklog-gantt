// Pure Gantt bar visual & geometry helpers (zero DOM dependencies for direct unit testing)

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

export function getTaskContrastTextColor(hex, progress = 0) {
  if (!hex || typeof hex !== 'string') return '#0f172a';
  const clean = hex.replace('#', '').trim();
  if (clean.length !== 6) return '#0f172a';
  let r = parseInt(clean.slice(0, 2), 16);
  let g = parseInt(clean.slice(2, 4), 16);
  let b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '#0f172a';
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  if (pct >= 40) {
    // Task title sits primarily across the left half; when 40%+ is covered by the 50% white mask,
    // evaluate blended luminance so dark custom colors stay readable over the lightened left side.
    r = Math.round((r + 255) / 2);
    g = Math.round((g + 255) / 2);
    b = Math.round((b + 255) / 2);
  }
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 125 ? '#0f172a' : '#ffffff';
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
