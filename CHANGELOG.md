# Changelog

Notable changes per release. Versions follow [Semantic Versioning](https://semver.org/): a MAJOR bump means an upgrade needs manual steps, MINOR adds features, PATCH fixes bugs. Entries marked **Upgrade note** describe what an existing installation has to know; see [docs/UPGRADE.md](docs/UPGRADE.md) for the procedure.

## [Unreleased]

### Changed
- Custom properties belong to the board instead of to each task. A property added on one task is offered by **Add property** on every other task of that board; renaming it or editing its dropdown options applies to all tasks; the type of an existing property is fixed. The property-name popover has **Remove from this task** and **Delete from board** (administrators; deletes its value on every task, not undoable). Undo and snapshot restore bring values back, not earlier names or option lists. **Upgrade note**: the database schema moves from version 6 to 7 and a `pre-upgrade-*` copy is written first. Existing properties are merged per board by name and type (dropdown options are combined); where one name was used with different types, or twice on one task, the later ones become `Name (2)`, `Name (3)`. JSON backups from before this change still restore.

### Added
- Members can add custom properties the board already has to tasks assigned to them: in edit mode, **Add property** in the task dialog lists them; one left without a value is not saved. Creating a property, renaming it, editing dropdown options and taking a saved property off a task stay with administrators.
- Kanban of a parent task: the column icon after a parent task's name in the task list (also in its dialog) opens its subtasks as cards in three columns — to do, in progress, done. In edit mode a card moves by dragging it or with the arrows on it; the edit switch is repeated in the kanban's header. Moving a card is the same as changing the task's status: members move their own cards, administrators any card, and an administrator can undo it. A card moved to done becomes 100%; taken back out it returns to the progress it had (90% at most). Phone widths show one column at a time. The address carries `?kanban=<parent task id>`, so the link opens the same kanban. No database change.
- A task can change its level: in edit mode, the **Level** field at the top of the task dialog turns an ad hoc task into a parent task or a subtask of any parent task, moves a subtask to another parent task, or takes it out again. The task keeps its dates (a parent task that does not cover them is stretched); **Change** saves the new level right away and it can be undone. A parent task that still has subtasks (archived ones too) or recurring rules stays a parent task until they are moved out. Administrators only.

### Fixed
- Restoring a snapshot (the whole board, or one parent task) no longer deletes the archived subtasks and recurring rules of parent tasks. If the restored board no longer has the parent task, its archived subtasks stay in the archive as ad hoc tasks and its recurring rules are removed.
- The legend bar stays on one row at every width; chips that do not fit scroll sideways while search and saved views stay at the right end. In English it used to wrap to two rows at 1280px.
- On touch screens the collapse arrows in the task list are easier to hit: the touch area grew from 16×16px to 44px wide and the full height of the row.

## [0.3.0] - 2026-12-27

**Upgrade note**: the database schema moves from version 1 to 6, or from 0 to 6 for a database last opened by a build older than 0.2.0, which [docs/RELEASE_NOTES.md](docs/RELEASE_NOTES.md) covers (multiple boards, task type names, user e-mail addresses, share links, task dependencies). The first start writes `backups/pre-upgrade-s1-to-s6-*.db`, turns each task type's Japanese / Chinese name pair into one name plus per-language names (nothing is lost; `GET /api/task-types` now returns `name` and `names` instead of `name_ja` / `name_zh`, which are still accepted on write), and puts all existing tasks, snapshots and recurring rules on the default board "Main"; existing links keep working. JSON exports are now `format_version: 3`; files exported by 0.2.0 and earlier still restore (into the default board), but a v3 file cannot be restored on 0.2.0.

### Added
- Bulk actions: in edit mode, Ctrl / Cmd / Shift + click picks several tasks; a strip at the bottom of the chart sets their owner or status, moves them by a number of working days, or archives them together. A selected group stands for all its tasks.
- Baseline: while looking at a snapshot, **Use as baseline** keeps it as the original plan. Back on the live board, every task that moved shows a grey line where it was planned and a badge with how many working days its end slipped (red) or came forward (green). The choice is kept per browser and board.
- Workload: the **Workload** chip in the legend adds a row per owner under the chart, coloured by how many tasks that person has on each day.
- Finish-to-Start dependencies between tasks, with an optional gap in working days. In edit mode, drag from the dot at the right end of a bar to the task that waits for it; the task dialog lists what a task waits for and what waits for it, and lets an administrator change the gap, remove a link or add one. Loops are refused. Nothing moves on its own: when a task starts before the one it waits for has ended, the line turns red, a notice appears above the board, and **Shift them** moves the waiting tasks back (undoable). Dependencies are part of snapshots, JSON backups and share links.
- Read-only sharing, off unless `SHARE_LINKS_ENABLED=true`: an administrator can create a **view link** (the board without signing in, without notes, custom fields or account names) and **calendar feeds** (iCal, for a whole board or one owner). Links can expire, are revoked in Settings → Share links, are stored as hashes only, and every use is counted and written to the audit log. A link stops working while its board is archived and after any restore (JSON or `.db`); the share view follows the browser's language; tokens are masked in the server's access log.
- Multiple boards in one instance: a board selector in the header, with create / rename / archive for administrators. Each board has its own tasks, archive, snapshots, recurring rules and revision; users, task types, holidays, templates and notification channels stay shared. `?board=<id>` selects a board; no parameter opens the default board.
- Notification channels can be limited to chosen boards; a digest covering several boards has one section per board, and task links open the right board.
- English interface, selectable on the sign-in page and in Settings → Display.
- Tablet and phone layouts: below 1056px secondary toolbar actions open with `⋯`, quick add is a popover and the legend scrolls in one row; below 672px the board is a read-only view with a header menu. Touch screens get 44px controls.
- Holiday sync from any iCal feed: country presets (Japan stays the default) or a custom address, with a configurable list of event categories that count as holidays.
- Undo / redo for administrators in edit mode (`Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`), up to 30 steps per page session; refused when someone else changed the board in between.
- Task-name search in the legend bar (`/` to focus, kept in the URL as `?q=`) and named saved views for filter combinations, stored per browser.
- "Show all tasks" button (⤢) next to the zoom buttons: picks the scale and column width that fit the whole plan.
- Reminder messages in Japanese, Chinese or English, chosen per notification channel (Japanese stays the default).

- Configurable working week (Settings → Holidays → Working days). Monday to Friday stays the default; "hide weekends" hides whichever weekdays are not worked.
- Task types have one name plus optional names per interface language, so the English interface shows English type names (the four built-in types get them on upgrade).
- Notification channels for Slack, Microsoft Teams and any JSON webhook, next to Mattermost. Up to 10 channels can be added and removed in Settings → Notifications; the digest is rewritten for what each service can display (tables become lists).
- E-mail reminders over SMTP: each task owner gets one message with only their own tasks, at the address set for them under Settings → Users. The SMTP password is stored on the server and never shown again.
- Report dialog: a CSV task list (opens in Excel, with spreadsheet formulas neutralised) and a "Print / PDF" button with a landscape print layout that shows the whole chart height without toolbars.
- Import tasks from a CSV file (empty-board prompt and Settings → Backup), for the board that is open. Same columns as the CSV export; only `name` and `start_date` are required. The file is checked first and imported all-or-nothing; UTF-8 and Shift_JIS files are read.

### Changed
- The product is now called "WBS Gantt" (`WBS ガント` / `WBS 甘特图`): it never had a Kanban view.

### Fixed
- Chinese report export used Japanese section headings.

## [0.2.0] - 2026-12-26

### Added
- First-run setup wizard: a fresh installation creates its administrator in the browser. `ADMIN_PASSWORD` still provisions the admin unattended.
- Members can update status, progress, note and custom-field values of tasks assigned to them; a "my tasks" filter shows their unfinished tasks.
- Empty boards offer three starting points to administrators: add the first task, create from a template, restore a backup.
- Release version in the UI and API (`v0.2.0 (build time)`); `/api/version` also returns `semver`, `build_time` and `schema_version`.
- `schema_version` recorded in the database. Before a schema upgrade the server writes `backups/pre-upgrade-*.db`; it refuses to start on a database from a newer release or when a migration fails.
- `/api/health` reports database and background-loop state and answers `503` when the database is unusable or a loop has stopped.
- Keyboard focus stays inside open dialogs and returns to the control that opened them.

### Changed
- Passwords set in the app need at least 8 characters. Accounts whose password an administrator set must choose a new one at next sign-in.
- `SEED_DEMO_DATA` now defaults to `false`; the four default task types are created either way.
- **Upgrade note**: the `APP_VERSION` environment variable (and the `APP_BUILD_TIME` build argument) now supplies only the build-time part of the label. A deployment that set `APP_VERSION=1.4.2` will show `v0.2.0 (1.4.2)`; unset it or set it to a timestamp.
- Colours, spacing, font sizes and layers in the stylesheet come from design tokens; several text/background pairs were adjusted to meet WCAG AA contrast.

### Removed
- The built-in default passwords (`admin123` for the administrator). **Upgrade note**: existing accounts and their passwords are untouched; only brand-new installations are affected. Scripts that relied on the default must set `ADMIN_PASSWORD`.

### Fixed
- Pressing Escape to close a dialog no longer also clears the board filter.
- The "no tasks yet" message was rendered below the visible area on an empty board.

## [0.1.0] - 2026-12-24

Baseline before versioned releases: Gantt board with working-day scheduling, snapshots, templates, recurring tasks, Mattermost reminders, backups, JA/ZH UI, and the Jira/Confluence preview extension. Builds were identified by build time only.
