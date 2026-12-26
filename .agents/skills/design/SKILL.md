---
name: design
description: >-
  Design-and-visual-review loop for worklog-gantt: read the design tokens,
  build with them, render the real page on an isolated temp server at desktop,
  tablet, and mobile widths, screenshot, review, fix, and re-verify. Use before
  and after any change to frontend/index.html, frontend/styles/main.css, or
  frontend/js/ui/* that affects what a page looks like, and whenever asked to
  review or polish the UI.
---

# Design `worklog-gantt`

A UI change is not done until it has been **rendered and looked at**. Reasoning about CSS is not verification.

## 1. Read Before Writing

1. Read [`docs/DESIGN.md`](../../../docs/DESIGN.md) in full: design-system basis, token tables, breakpoints, component states.
2. Open the `:root` blocks at the top of `frontend/styles/main.css` to see the live tokens. Anything DESIGN.md marks **Proposed** is a target, not current behavior.
3. Find the nearest existing component and reuse its classes before writing new CSS.

## 2. Build With Tokens

| Property | Rule |
| --- | --- |
| Color | Semantic token only (`var(--text-muted)`, `var(--accent)`); no hex outside the `:root` token blocks |
| `font-size` | `var(--fs-*)` only |
| Control height | `var(--ctrl-h-*)`; selects also set `line-height: calc(var(--ctrl-h-*) - 2px)` |
| `padding` / `margin` / `gap` | `var(--space-*)` only (`0` and `1px` hairlines excepted); negatives as `calc(-1 * var(--space-N))` |
| Radius | `var(--radius-xs/sm/md/lg/pill)` or `50%` |
| Shadow | `var(--shadow-sm/md/lg)` |
| `z-index` | `var(--z-*)` only; add a new role token rather than a number |
| `transition` duration | `var(--motion-fast/base/slow)` |
| Media queries | `(max-width: 671.98px)` and `(max-width: 1055.98px)` only |
| Layout | Header/toolbars fixed height; left table fixed width; only the chart scrolls horizontally |
| Text | New strings go through `i18n.js` with full key parity; no decorative helper prose |

Check your own diff for literals before rendering (host-side read-only search):

```bash
git diff -U0 -- frontend/styles/main.css | grep -E '^\+' | grep -nE 'font-size: *[0-9.]+px|#[0-9a-fA-F]{3,8}\b|(padding|margin|gap)[a-z-]*:[^;]*[2-9][0-9]*px|z-index: *[0-9]|border-radius: *[0-9]+px|transition:[^;]*[0-9]s'
```

Any line printed is a token violation in code you just added. Lines inside the `:root` token blocks are expected.

The whole file is clean today; this must print nothing (it skips the token blocks, which end at the first `*,` selector):

```bash
awk '/^\*,/{body=1} body' frontend/styles/main.css | grep -nE 'font-size: *[0-9.]+px|#[0-9a-fA-F]{3,8}\b|^ *(padding|margin|gap)[a-z-]*:[^;(]*[2-9][0-9]*px|z-index: *[0-9]|border-radius: *[0-9]+px|transition:[^;]*[0-9]s'
```

## 3. Render

Start an isolated server (never use `./data`):

```bash
AGENT_PORT=18099 DATA_DIR=/workspace/.cache/e2e_design ADMIN_PASSWORD=admin123 SEED_DEMO_DATA=true bash .agent/run.sh uv run uvicorn backend.main:app --host 0.0.0.0 --port 18099
```

Run it as a background task, wait for `GET http://127.0.0.1:18099/api/health` to return `200`, then open `http://localhost:18099/` in the browser tool and log in as `admin` / `admin123` (the throwaway demo accounts these two variables create; without them the app shows the first-run setup wizard).

## 4. Screenshot Matrix

Always cover the three widths. Reload after each resize so load-time layout re-runs.

| Viewport | Class | Must hold |
| --- | --- | --- |
| `1280×800` | `lg` | `.toolbar-main` and `.toolbar-quick-add` each on one row, no overlap — at **all three UI scales** |
| `768×1024` | `md` | No overlap, no clipped controls, chart still usable |
| `375×812` | `sm` | No overlap, no horizontal page scroll, content readable |

Add to the matrix what your change touches:

- CSS tokens, colors, or any new component → repeat in **dark theme**.
- Sizing or typography → repeat `1280×800` at `compact` and `large` (Settings → Display Size).
- A modal → open it at all three widths; check it fits the viewport and scrolls internally.
- Text → check both JA and ZH; try a very long task title.

At each stop, take a screenshot **and** run [`audit.js`](./audit.js) (paste its contents into the browser tool's JavaScript evaluation). Also read the console for errors.

## 5. Review

Read the audit result first:

| Field | Pass condition |
| --- | --- |
| `pageScrollsHorizontally` | `false` |
| `offscreenCount`, `overlapsCount`, `clippedTextCount` | `0` |
| `chrome[...].height` at `lg` | One control row each (no wrap) |
| `chrome.totalHeight` | Leaves most of the viewport height for the chart |
| `smallTargets.under44` | `0` when `coarsePointer` is `true` |

Then look at the screenshot and answer each question:

1. **Alignment** — do controls in a row share a baseline and height? Do columns share key lines?
2. **Spacing** — is related content closer together than unrelated content? Any cramped or stranded element?
3. **Hierarchy** — is the chart the dominant region? Is the primary action in each group the most prominent?
4. **Overflow** — any truncated label without an ellipsis, text touching a border, or wrapped button label?
5. **Consistency** — same radius, border, and height as neighbouring controls? Single native arrow on each `<select>`?
6. **Theme and scale** — legible in dark theme? Does everything grow and shrink together across the three scales?
7. **States** — hover, focus-visible, disabled, and read-only mode all look intentional?

## 6. Fix and Re-Verify

Fix every problem your change introduced, then repeat Steps 4–5 for the affected stops until the audit is clean and the screenshots pass. Do not stop at the first clean screenshot if other stops were affected.

Problems that existed **before** your change are out of scope for the fix loop: add them to [`docs/BACKLOG.md`](../../../docs/BACKLOG.md) under `UI` with the viewport and measurement, unless the task is that backlog item.

## 7. Finish

1. Reset the browser viewport to its default.
2. `bash .agent/run.sh cleanup` — this also stops the temp server; confirm a second run reports `removed 0 container(s)`.
3. Run the [`verify`](../verify/SKILL.md) skill for the quality gate and the functional E2E checks.
4. If you added or changed a token, update the token tables in `docs/DESIGN.md` in the same change.
5. Report: viewports, scales, and themes covered; audit numbers before and after; what was fixed; what was logged to the backlog.
