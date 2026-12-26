---
name: verify
description: >-
  End-to-end verification for worklog-gantt: runs the full Docker quality gate
  (Ruff, ty, pytest, frontend & extension Node tests), live browser stress
  testing across all 3 UI scales (compact/standard/large) on an isolated temp
  server, and Docker cleanup. Use before shipping or committing any code, UI,
  config, or extension change in worklog-gantt (skip live browser E2E for
  docs-only changes).
---

# Verify `worklog-gantt`

Verify **what actually changed** and actively try to break it before shipping. Never run Python, `uv`, `pytest`, or `node` directly on the host—always go through `bash .agent/run.sh` or `make`.

## 1. Determine Scope

```bash
git status --short
git diff --stat
```

- **Docs / skills / rules only**: Confirm referenced paths/commands exist, run `make check` if unsure, and skip Step 3.
- **Backend / domain / services / API**: Run Step 2; also run Step 3 if response shape, auth/RBAC, holidays, reminders, or board layout changed.
- **Frontend (`frontend/`) or Extension (`extension/`)**: Run both Step 2 and Step 3 (mandatory).

## 2. Automated Quality Gate (Zero Errors / Zero Warnings)

Run the full gate:

```bash
make check
```

(`make check` executes via `bash .agent/run.sh`: `ruff check backend tests`, `ruff format --check backend tests`, `ty check backend tests`, `pytest -v`, `node --test tests/*.mjs`, and `node --test extension/tests/*.test.mjs`.)

If any check fails, find the root cause, fix it with a behavioral regression test, and re-run `make check` until green.

## 3. Live Browser E2E ("Try to Break It")

Start an **isolated** temporary server (never mount or mutate `./data/`):

```bash
AGENT_PORT=18099 DATA_DIR=/workspace/.cache/e2e_verify ADMIN_PASSWORD=admin123 SEED_DEMO_DATA=true \
  bash .agent/run.sh uv run uvicorn backend.main:app --host 0.0.0.0 --port 18099
```

`ADMIN_PASSWORD` + `SEED_DEMO_DATA=true` give the throwaway server the demo accounts used below (`admin` / `admin123`, `member_a` / `user123`). Omit both to exercise the first-run setup wizard on an empty instance instead.

Delegate live verification to the `browser` subagent (`http://localhost:18099`, viewport `1280×800`):

1. **Auth & Health**: Login as `admin` / `admin123`, verify version pill (`v...`) renders, confirm **0 console errors, 0 uncaught exceptions, and 0 HTTP 5xx** responses. Verify default read-only mode before toggling Edit Mode ON.
2. **3-Tier UI Scale Stress Check** (`compact` / `standard` / `large` in Settings):
   - Both `.toolbar-main` and `.toolbar-quick-add` remain on a **single row with zero overlap** at `1280×800`.
   - Native `<select>` controls display a **single vertically centered arrow** matching sibling input/button heights.
   - Far-left milestone flags (`🚩`) stay visible even when the task column is narrow (no duplicate inline flag).
3. **Adversarial Feature Checks** (focus on changed paths + nearest neighbors):
   - Try odd/extreme inputs (very long JA/ZH titles, 0% / 50% / 100% progress text contrast, boundary dates).
   - If dragging/layout changed: test creating a top-level/child task (lands at Row 0 / Lane 0), vertical reorder to #1, merged-row split, and confirm a small horizontal click jitter does not split rows or fire a modal click after drag.
   - If filters/URL/modals changed: verify URL query sync (`?owner=...&archived=1&task=...`), reload round-trip, and modal open/close without stale state.
   - If RBAC changed: test `member_a` / `user123` to confirm structure edits (drag, add, archive) stay hidden/blocked, that the task dialog unlocks only status / progress / note / custom-field values on their own tasks, and that other members' tasks open read-only.
   - If setup/auth changed: start a second server without `ADMIN_PASSWORD` on a fresh `DATA_DIR` and walk the setup wizard; create a member as admin and confirm the forced password-change dialog cannot be dismissed.

Stop the temporary server task when done.

## 4. Cleanup Gate (Mandatory)

```bash
bash .agent/run.sh cleanup
```

Confirm zero leftover ephemeral containers (`removed 0 container(s)` on a clean check) and no `.cache/e2e*` residue.

## 5. Report

Report concisely:
- Exact checks run and pass/fail status
- Live browser scenarios exercised (including 3 UI scales) and any anomalies caught & fixed
- Confirmation that cleanup left 0 containers/temp data
