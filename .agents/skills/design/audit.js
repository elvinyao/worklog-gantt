// Layout audit snippet for the design skill.
// Paste into the browser tool's JavaScript evaluation (or DevTools console) on a logged-in board page.
// It only reads the DOM. The last expression is the result object.
(() => {
  const vw = document.documentElement.clientWidth;
  const out = {
    viewport: `${vw}x${document.documentElement.clientHeight}`,
    scale: document.documentElement.dataset.uiScale || 'standard',
    theme: document.documentElement.dataset.theme || 'light',
    // Must be false: the document itself never scrolls horizontally.
    pageScrollsHorizontally: document.documentElement.scrollWidth > vw,
    chrome: {},
    offscreen: [],
    overlaps: [],
    clippedText: [],
    smallTargets: { total: 0, under44: 0 },
  };

  // 1. Height of each chrome row (a row taller than one control line has wrapped).
  let chromeTotal = 0;
  for (const sel of ['.app-header', '.toolbar-main', '.toolbar-quick-add', '.legend-bar']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const box = el.getBoundingClientRect();
    out.chrome[sel] = { height: Math.round(box.height), overflowX: el.scrollWidth > el.clientWidth };
    chromeTotal += box.height;
  }
  out.chrome.totalHeight = Math.round(chromeTotal);

  const label = (el) => (el.id ? `#${el.id}` : String(el.className || el.tagName).slice(0, 48));
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };

  // 2. Chrome elements pushed past the right edge.
  const chromeEls = [...document.querySelectorAll('.app-header *, .toolbar-main *, .toolbar-quick-add *')].filter(visible);
  for (const el of chromeEls) {
    const box = el.getBoundingClientRect();
    if (box.right > vw + 1) out.offscreen.push(`${label(el)} right=${Math.round(box.right)}`);
  }

  // 3. Sibling controls that overlap each other inside the header and toolbars.
  for (const sel of ['.app-header', '.toolbar-main', '.toolbar-quick-add']) {
    const row = document.querySelector(sel);
    if (!row) continue;
    const items = [...row.querySelectorAll('button, select, input, label, .app-title, .app-version, .user-pill')].filter(visible);
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        if (items[i].contains(items[j]) || items[j].contains(items[i])) continue;
        const a = items[i].getBoundingClientRect();
        const b = items[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 2 && h > 2) out.overlaps.push(`${label(items[i])} × ${label(items[j])}`);
      }
    }
  }

  // 4. Text clipped without an ellipsis (content wider than its box, overflow hidden).
  for (const el of document.querySelectorAll('button, label, .btn, .chip, th, .modal-title')) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflow !== 'visible' && cs.textOverflow !== 'ellipsis') {
      out.clippedText.push(label(el));
    }
  }

  // 5. Pointer targets under 44x44 (only a defect under `pointer: coarse`).
  for (const el of document.querySelectorAll('button, select, input, a[href]')) {
    if (!visible(el)) continue;
    const box = el.getBoundingClientRect();
    out.smallTargets.total += 1;
    if (box.width < 44 || box.height < 44) out.smallTargets.under44 += 1;
  }
  out.coarsePointer = matchMedia('(pointer: coarse)').matches;

  for (const key of ['offscreen', 'overlaps', 'clippedText']) {
    out[`${key}Count`] = out[key].length;
    out[key] = out[key].slice(0, 15);
  }
  return out;
})();
