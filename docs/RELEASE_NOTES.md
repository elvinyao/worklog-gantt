# Release notes: `66f50d6` → current

What changed between commit `66f50d6` (2026-12-25, the last build identified only by its build time, i.e. 0.1.0) and the current code: release 0.2.0 plus everything under **Unreleased** in [CHANGELOG.md](../CHANGELOG.md). 26 commits. The changelog has the full per-item list; this page is the summary and the upgrade answer for an installation still running `66f50d6`.

## Is my existing data compatible?

Yes. Replace the image (or pull and `make deploy`) and start it on the same `./data` folder. No manual step and no export / import is needed.

| What you have | After the upgrade |
| --- | --- |
| `data/wbs.db` | Migrated in place on first start (schema 0 → 6). Before anything is changed, a copy is written to `data/backups/pre-upgrade-s0-to-s6-<timestamp>.db` |
| Tasks, groups, archive, snapshots, recurring rules | Unchanged, now on the default board "Main". The board revision carries over, and existing URLs open that board |
| Accounts and passwords | Unchanged. Nobody is forced to change a password |
| Task types | The Japanese / Chinese name pair becomes one name plus per-language names; both old names are kept, and the four built-in types gain an English name |
| Templates, notification channel, audit log, `holidays.json` | Unchanged. The Mattermost channel keeps working; Japan stays the holiday source |
| Rolling backups (`wbs-*.db`) and JSON exports (`format_version` 1 and 2) | Still restore on the current release |

Checked on 2026-12-27 by creating a database with the `66f50d6` code and starting the current code on it: every row of every table was identical after the migration (only the two version stamps were added to `meta`), both seeded accounts signed in with their old passwords, and the old release's JSON export restored on a fresh installation. The automated suite covers older layouts as well (`tests/test_backup.py`, `tests/test_release.py`).

### What to know before upgrading

- **One way.** The old code cannot read an upgraded database. To go back, stop the container, put the `pre-upgrade-*` copy back as `data/wbs.db` and start the old build, as described in [UPGRADE.md](UPGRADE.md#rollback). Changes made after the upgrade are not in that copy, and everyone signs in again.
- **Defaults that changed** (existing databases are not affected, new installations are):
  - `ADMIN_PASSWORD` has no default any more. A new installation creates its administrator in the first-run wizard, or from `ADMIN_PASSWORD` if you set it. Scripts that relied on `admin123` must set it.
  - `SEED_DEMO_DATA` defaults to `false`.
  - `APP_VERSION` now supplies only the build-time part of the version label. Unset it, or set it to a timestamp.
- **Members can now write.** A member may change status, progress, note and custom-field values of tasks assigned to them. Everything else stays administrator-only.
- **Passwords set from now on** need at least 8 characters, and an account whose password an administrator sets must choose a new one at its next sign-in.
- **API.** `GET /api/task-types` returns `name` and `names` instead of `name_ja` / `name_zh` (the old pair is still accepted on write). `/api/version` returns `semver`, `build_time` and `schema_version`. Board endpoints accept `?board=<id>`; without it they use the default board. JSON exports are now `format_version: 3`, which the old code cannot restore.
- **New, off by default.** `SHARE_LINKS_ENABLED=true` turns on read-only view links and iCal feeds, the only part of the app that answers without a sign-in.
- **Browser extension.** Not changed; no reinstall needed.

## What is new

### Planning
- **Multiple boards** in one instance, each with its own tasks, archive, snapshots and recurring rules. Users, task types, holidays, templates and notification channels are shared.
- **Dependencies** (Finish-to-Start, with an optional gap in working days). Drag from the end of a bar to the task that waits for it. Nothing moves on its own: a late link turns red and **Shift them** moves the waiting tasks.
- **Baseline**: keep a snapshot as the original plan and see where each task was and how many working days it slipped or gained.
- **Workload** rows per owner under the chart.
- **Bulk actions**: select several tasks, then set owner or status, shift by working days, or archive.
- **Undo / redo** for administrators (30 steps per page session).
- **Search and saved views**: task-name search (`/`), and named filter combinations.
- **Show all tasks** zoom, and a **configurable working week**.

### Getting data in and out
- **CSV** export and import of tasks, and a **Print / PDF** layout of the whole chart.
- **Read-only share links and iCal feeds** (opt-in, see above).
- **Notifications** to Slack, Microsoft Teams and any JSON webhook next to Mattermost, per-owner **e-mail** over SMTP, channels limited to chosen boards, and reminder text in Japanese, Chinese or English.
- **Holidays** from any iCal feed, with country presets.

### Interface
- **English** next to Japanese and Chinese; task types can carry a name per language.
- **Tablet and phone layouts**: secondary actions behind `⋯` below 1056px, a read-only view below 672px, 44px touch targets.
- Dialogs keep keyboard focus, text contrast meets WCAG AA, and the stylesheet is built on design tokens.
- The product is now called **WBS Gantt**.

### Operations and security
- **First-run setup wizard**, no built-in passwords, forced change of administrator-set passwords.
- **Semantic version** shown in the header and at `/api/version`; **schema versioning** with a pre-upgrade copy, and a refusal to start on a database from a newer release or after a failed migration.
- **`/api/health`** reports database and background-loop state (`503` when unusable); it is what the container health check calls.
- **Members** can update their own tasks, with a "my tasks" filter.

### Fixed
- Escape closing a dialog no longer clears the board filter.
- The "no tasks yet" message was drawn below the visible area on an empty board.
- The Chinese report export used Japanese section headings.
