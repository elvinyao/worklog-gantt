# Design & UX Principles (`worklog-gantt`)

Before changing any page, read this file and follow [`.agents/skills/design/SKILL.md`](../.agents/skills/design/SKILL.md) (design → build → render → screenshot → review → fix loop).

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

## Design System Basis

`worklog-gantt` is an information-dense, desktop-first data tool for a small engineering team, built with plain CSS custom properties and no component library. The four reference systems were compared against that profile:

| System | Fit | What we take from it |
| --- | --- | --- |
| **IBM Carbon** | **Primary.** Built for dense enterprise data UIs; its 2x Grid treats headers, toolbars, side panels, and data tables as fixed/fluid hybrids, which is exactly the Gantt shell | Layout model (fixed-height header/toolbar, fixed-width left table, fluid chart), key-line alignment, density-first spacing use, breakpoints `672` / `1056` / `1312` |
| **Microsoft Fluent 2** | Secondary | The 4px spacing ramp including its `2 / 6 / 10` exceptions (the existing CSS already clusters on `8, 10, 2, 4, 6, 12`), component interaction states, `44×44` minimum touch target on web |
| **Material Design 3** | Reference only | The breakpoint questions (what to reveal, divide, resize, reposition, swap) and "single pane below medium width" |
| **Apple HIG** | Reference only | Visual hierarchy (most important content top-leading), progressive disclosure, grouping by negative space before lines |

We keep the existing visual identity (blue accent, soft radii, light shadows). Carbon's square corners and IBM Plex type are **not** adopted.

## Design Tokens

All tokens live in `:root` of [`frontend/styles/main.css`](../frontend/styles/main.css), with overrides in `:root[data-ui-scale="compact"|"large"]` and `:root[data-theme="dark"]`.

Every token below is **Live** (defined in `main.css`) unless its heading says **Proposed**; a proposed item is tracked in [BACKLOG.md](./BACKLOG.md) and must not be relied on yet.

### Color (Live)

Semantic names only; never write a hex value outside the token blocks.

| Group | Tokens |
| --- | --- |
| Surfaces | `--bg-app`, `--bg-surface`, `--bg-subtle`, `--bg-hover`, `--bg-selected`, `--bg-header` |
| Grid | `--bg-grid-month`, `--bg-grid-day`, `--bg-weekend`, `--bg-holiday`, `--bg-special-workday`, `--bg-today-col`, `--bg-group*`, `--bg-drop-zone`, `--row-hover` |
| Text | `--text-primary`, `--text-secondary`, `--text-muted`, `--text-weekend`, `--text-holiday`, `--text-special-workday` |
| Borders | `--border`, `--border-strong`, `--border-grid`, `--border-month`, `--group-border`, `--gap-weekend`, `--gap-holiday` |
| Accent | `--accent`, `--accent-hover`, `--accent-soft`, `--accent-soft-text` |
| Filled controls | `--accent-fill`, `--accent-fill-hover`, `--danger-fill`, `--danger-fill-hover` — backgrounds that carry `--on-accent` text (use these, not `--accent` / `--danger`, which are lighter in dark theme) |
| Feedback | `--danger*`, `--success*`, `--warning`, `--warning-*`, `--today-line`, `--overdue-ring`, `--hit-amber`, `--progress-track`, `--progress-fill` |
| On-color & inverse | `--on-accent` (text/knobs on accent, danger, toast fills), `--inverse-bg`, `--inverse-text` (drag date pill) |
| Status | `--status-in-progress`, `--status-done` |
| Milestone | `--milestone`, `--milestone-text`, `--milestone-pin-bg`, `--milestone-label-bg` |
| Toast | `--toast-bg`, `--toast-success`, `--toast-error`, `--toast-info` |
| Brand & fallbacks | `--brand-from`, `--brand-to`, `--owner-stripe-fallback`, `--group-stripe-fallback` |

Text and filled-control pairs must reach **4.5:1** contrast in both themes; `tests/test_frontend_logic.mjs` computes this from the token blocks, so add any new text/background pair to that test. No font token goes below 10px at any scale.

Task-type and owner colors are user data, not tokens. A color that differs between themes gets its dark value in `:root[data-theme="dark"]`; do not write per-component dark override rules for color alone.

### Typography (Live)

Font stack: system UI with JA/ZH fallbacks (`-apple-system … "Hiragino Sans", "Noto Sans JP", "PingFang SC", "Microsoft YaHei"`); `.mono` for dates and numbers with `tabular-nums`. Body line-height `1.45`.

| Token | compact | standard | large | Use |
| --- | --- | --- | --- | --- |
| `--fs-3xs` | 10 | 11 | 11.5 | Dense badges, weekday labels |
| `--fs-2xs` | 10.5 | 12 | 13 | Secondary meta |
| `--fs-xs` | 11.5 | 13 | 14 | Table cells, chips |
| `--fs-sm` | 12 | 13.5 | 14.5 | Controls, labels |
| `--fs-base` | 13 | 14.5 | 15.5 | Body |
| `--fs-title` | 15 | 17 | 18 | App title |
| `--fs-modal-title` | 15.5 | 17 | 18 | Modal and settings page headings |
| `--fs-display` | 18 | 20 | 22 | Login title only |

Every `font-size` must be one of these tokens. A literal `px` font size is a defect because it ignores the UI scale.

### Control Sizing (Live)

| Token | compact | standard | large | Use |
| --- | --- | --- | --- | --- |
| `--ctrl-h-xxs` | 22 | 26 | 28 | Inline chips, tiny toggles |
| `--ctrl-h-xs` | 28 | 34 | 36 | Toolbar controls |
| `--ctrl-h-sm` | 30 | 36 | 38 | Form controls |
| `--ctrl-h-md` | 34 | 38 | 42 | Primary modal controls |

Related: `--scale-btn-h`, `--icon-btn-sm`, `--tb-date-w`, `--qa-target-w`, `--header-h`, `--month-row-h`, `--day-row-h`, `--group-head-h`, `--checkbox-sz`, `--color-dot-sz`, `--collapse-btn-sz`, `--legend-swatch-sz`, `--milestone-pin-sz`, `--milestone-flag-fs`, `--edit-track-*`.

### Radius & Elevation (Live)

| Token | Value | Use |
| --- | --- | --- |
| `--radius-xs` | 3px | Swatches, tiny badges, grips |
| `--radius-sm` | 5px | Controls, bars, chips |
| `--radius-md` | 8px | Popovers, cards |
| `--radius-lg` | 12px | Modals, login card |
| `--shadow-sm` | `0 1px 2px` | Resting controls |
| `--shadow-md` | `0 8px 24px` | Popovers, toasts |
| `--shadow-lg` | `0 20px 50px` | Modals |

Fully round shapes use `var(--radius-pill)` (pills) or `50%` (dots). No other radius values.

### Spacing

Fluent 2 ramp, base unit 4px. Use only these tokens for `padding`, `margin`, and `gap`; they do not change with the UI scale. Negative offsets are written `calc(-1 * var(--space-N))`.

| Token | Value | Typical use |
| --- | --- | --- |
| `--space-2` | 2px | Icon-to-edge optical nudges |
| `--space-4` | 4px | Icon ↔ label, tight inline groups |
| `--space-6` | 6px | Chip padding, compact control groups |
| `--space-8` | 8px | Default gap between sibling controls |
| `--space-10` | 10px | Control horizontal padding |
| `--space-12` | 12px | Toolbar and cell padding |
| `--space-16` | 16px | Section padding, modal body gutters (Carbon standard padding) |
| `--space-20` | 20px | Modal header/footer padding |
| `--space-24` | 24px | Between form sections |
| `--space-28`, `--space-32` | 28px, 32px | Page-level separation |
| `--space-48` | 48px | Empty-state padding |

`1px` is allowed for hairlines only. `3 / 5 / 7 / 9 / 14 / 18px` are off-ramp: never write them.

### Layers

One token per role, so the whole stacking order is readable in one place. Never write a numeric `z-index`; add a token between two existing ones if a new layer is needed.

| Token | Value | Use |
| --- | --- | --- |
| `--z-raise` | 1 | Local lift inside a component |
| `--z-col-resizer` | 4 | Left-table column resizers |
| `--z-group-frame` | 5 | Parent group dashed frame |
| `--z-milestone-guide` | 9 | Milestone vertical guide |
| `--z-milestone` | 11 | Milestone marker (below regular bars) |
| `--z-bar` | 12 | Task bar at rest |
| `--z-group-collapsed` | 14 | Collapsed group summary bar |
| `--z-milestone-selected` | 15 | Selected milestone |
| `--z-bar-hover` | 17 | Hovered bar |
| `--z-bar-selected` | 18 | Selected bar |
| `--z-bar-handle` | 20 | Resize handle |
| `--z-bar-flash` | 22 | Boundary-hit flash |
| `--z-today-line` | 25 | Today line |
| `--z-drag` | 45 | Reorder drop line, drag date pill |
| `--z-popover` | 500 | Combo menus |
| `--z-modal` | 1000 | Modal overlay |
| `--z-modal-top` | 1100 | Modal stacked on a modal |
| `--z-popover-top` | 1150 | Popovers opened from inside a modal |
| `--z-toast` | 1200 | Toasts |

### Motion

| Token | Value | Use |
| --- | --- | --- |
| `--motion-fast` | 0.1s | Hover, press |
| `--motion-base` | 0.14s | Toggles, color/border transitions |
| `--motion-slow` | 0.2s | Popover/modal enter |

Use these in `transition` declarations. A global `prefers-reduced-motion: reduce` block collapses all transitions and animations, so components need no per-rule handling.

### Breakpoints & Layout

CSS custom properties cannot be used in media queries, so these are fixed numbers. Write them as `(max-width: 671.98px)` and `(max-width: 1055.98px)`; no other breakpoint values.

| Class | Width | Review viewport | Layout (Live) |
| --- | --- | --- | --- |
| `sm` | < 672px | 375×812 | Read-only board (no drag, quick add, archive or undo; the task dialog still follows the edit switch). Header: brand + `Filter` + `☰` menu holding the header actions. Toolbar: scale switch, Today, `⋯`. Legend hidden until `Filter` is pressed. Left table shows the task column only at 42% of the width |
| `md` | 672–1055px | 768×1024 | Full editing. Toolbar keeps scale switch, ±1M, Today and the repair alert; everything else opens with `⋯`. Quick add is one `＋ Add` button with the form as a popover. Legend is a single row that scrolls sideways. Narrow left table, stacked settings nav, 2-column admin grids |
| `lg` | ≥ 1056px | 1280×800 | Full editing; both toolbars on one row each; none of the toggles above exist. The legend is a single row here too: chips that do not fit scroll sideways and the search / views tools stay pinned at the right end |

Each chrome row (header, toolbar, quick add, legend) is one control line high at `md` and `sm` in all three UI scales. `resolveLayoutClass()` in `gantt_helpers.js` gives scripts the same three classes; keep its numbers equal to the media queries.

Shell layout (Carbon hybrid model): header and toolbars are fluid width × fixed height; the left table is fixed width × fluid height; the chart is fluid in both directions and is the only region that scrolls horizontally. The document itself must never scroll horizontally.

Pointer targets: mouse density follows `--ctrl-h-*`. Under `@media (pointer: coarse)` the `--ctrl-h-*`, `--scale-btn-h` and `--icon-btn-sm` tokens are all `44px` in every UI scale, and buttons get `min-width: 44px`, so a new control sized with those tokens meets the 44×44px touch target without extra rules. The left-table collapse arrows (`--collapse-btn-sz`) are the exception: the glyph and the label after it stay in place, and the touch area extends 44px wide over the start of the label and as high as the row allows (37px in a 42px group row). A cell that clips its content also clips touches, so measure such a target with `elementFromPoint`, not its bounding box.

## Component States

Live: a global `:focus-visible` rule gives buttons, links, selects, and `[tabindex]` elements a 2px `--accent` outline; text inputs keep their own border/shadow focus treatment. Do not add `outline: none` without providing an equally visible replacement.

Live: every modal opened through `pushModal()` keeps Tab / Shift+Tab inside the top modal and returns focus to the element that opened it on close (`frontend/js/core/focus_trap.js`). Read-only values (`.static-value`) share the height of sibling inputs.

Target (not yet audited per component): every interactive control defines rest, hover, `:focus-visible`, active/pressed, selected, and disabled (reduced opacity, `cursor: not-allowed`, no hover change). Read-only mode uses the disabled treatment for edit controls rather than hiding them, so layout does not shift when Edit Mode toggles.

## Reference Interaction Patterns

- **Archive View (n8n-style)**: Toggle archived tasks via a toolbar filter synced to `?archived=1`, rendering archived items read-only in a dedicated bottom section with row-level Restore / Permanent Delete and a post-archive Undo toast.
- **Custom Properties (Focalboard-style)**: Manage per-task custom fields (`text`, `url`, `date`, `datetime`, colored `select`) via clean field-name click popovers and `+ プロパティを追加` / `+ 添加属性`—no cluttered always-visible management chrome.
- **Direct Manipulation**: Support intuitive drag-to-reorder (including promoting temp tasks/children to #1 and splitting merged rows) while preserving vertical-intent thresholds so minor click jitter never triggers unintended row splits.
- **Today Anchor**: Keep Today toward the left (~2 weeks prior visible in day scale; left 1/3 in wider scales).

## Reports & Notifications UX

- **Mattermost Daily Digest**: One compact digest per channel formatted as **per-owner 3-column Markdown tables** (`区分 | 親タスク | タスク`), `@mention` once per owner heading, grouped by parent task (fullwidth `－` for standalone) and ordered `🚨 超過` → `📌 当日` → `⏳ 間近` → `🚀 開始`. No noisy multi-line cards.
- **Confluence / Progress Report**: Clean plain-background output with `――概況――` / `――詳細――`, `◇`/`◆`/`■` status symbols, `┗` child prefixes, `[MM/DD - MM/DD]` dates, and no redundant inline percentage clutter.

## Language & Theme Parity

- Maintain **100% JA / ZH / EN i18n key parity** (`frontend/js/core/i18n.js` for JA and ZH, `i18n_en.js` for EN; enforced by a Node test). English labels are the longest: keep toolbar wording short (scale buttons are `D` / `W` / `M` / `Q` with full-word tooltips) and re-check the single-row toolbars at 1280×800 in English and full Light / Dark theme legibility on every UI change.
