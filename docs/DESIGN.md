# Design & UX Principles (`worklog-gantt`)

## Visual & Copy Philosophy

1. **Minimalist, High-Signal UI**: Avoid unnecessary secondary labels, verbose helper prose, and redundant badges. If a field name or icon is self-explanatory, omit descriptive filler text.
2. **One Color, One Meaning**:
   - Task bars use solid **task-type** colors with a **50% white translucent overlay** over the completed left portion (`0% → progress%`) so remaining work stays vivid; the left edge stripe indicates **owner**.
   - Switch dark-bar label text to dark + `.is-split-light` halo once `progress >= 50%` so text stays legible across the completed mask.
3. **3-Tier UI Scale (`compact` / `standard` / `large`)**:
   - Size all typography and controls strictly through CSS custom properties (`--fs-*`, `--ctrl-h-xxs/xs/sm/md`, etc.)—never hardcode pixel heights on inputs, selects, buttons, or color pickers.
   - At `1280×800`, `.toolbar-main` and `.toolbar-quick-add` must remain on a **single row with zero overlap** across all 3 scales.
   - Keep native `<select>` single-arrow rendering (never combine `appearance: none` with a custom SVG chevron).
   - Keep far-left milestone flags (`🚩`) outside `.lt-cell-inner` (`flex-shrink: 0`) without duplicating inline flags.

## Reference Interaction Patterns

- **Archive View (n8n-style)**: Toggle archived tasks via a toolbar filter synced to `?archived=1`, rendering archived items read-only in a dedicated bottom section with row-level Restore / Permanent Delete and a post-archive Undo toast.
- **Custom Properties (Focalboard-style)**: Manage per-task custom fields (`text`, `url`, `date`, `datetime`, colored `select`) via clean field-name click popovers and `+ プロパティを追加` / `+ 添加属性`—no cluttered always-visible management chrome.
- **Direct Manipulation**: Support intuitive drag-to-reorder (including promoting temp tasks/children to #1 and splitting merged rows) while preserving vertical-intent thresholds so minor click jitter never triggers unintended row splits.
- **Today Anchor**: Keep Today toward the left (~2 weeks prior visible in day scale; left 1/3 in wider scales).

## Reports & Notifications UX

- **Mattermost Daily Digest**: One compact digest per channel formatted as **per-owner 3-column Markdown tables** (`区分 | 親タスク | タスク`), `@mention` once per owner heading, grouped by parent task (fullwidth `－` for standalone) and ordered `🚨 超過` → `📌 当日` → `⏳ 間近` → `🚀 開始`. No noisy multi-line cards.
- **Confluence / Progress Report**: Clean plain-background output with `――概況――` / `――詳細――`, `◇`/`◆`/`■` status symbols, `┗` child prefixes, `[MM/DD - MM/DD]` dates, and no redundant inline percentage clutter.

## Bilingual & Theme Parity

- Maintain **100% JA / ZH i18n key parity** in `frontend/js/core/i18n.js` and full Light / Dark theme legibility on every UI change.
