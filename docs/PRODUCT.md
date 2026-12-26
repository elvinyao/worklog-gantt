# Product Principles (`worklog-gantt`)

## Purpose & Target Users

`worklog-gantt` is a self-hosted WBS Gantt & Kanban board built for a **small engineering team (roughly 3–10 people)** to plan parent/child tasks, track schedules against Japanese/company holidays, export clean Confluence/plain-text progress reports, and receive concise Mattermost daily digests.

## Core Principles

1. **Simple, Durable Stack**: Python 3.13 + FastAPI + SQLite + vanilla ES modules with **zero frontend build step** and **single-container Docker deployment** (`./data` holds all persistent state).
2. **Effortless Backup & Portability**: Data must be trivial to back up, inspect, and restore (`wbs.db` + `holidays.json` + portable JSON v2), with automatic daily rolling backups and pre-restore safety snapshots.
3. **Fast, Scannable Daily Workflows**:
   - New tasks, child tasks, and applied templates appear immediately at the top (Row 0 / Lane 0) anchored to today so users never hunt for what they just added.
   - Filters, archive view, and individual tasks sync to shareable URLs.
   - Admin editing is explicit (read-only by default after login) to prevent accidental drag edits while browsing.
4. **Predictable Working-Day Math**: All scheduling respects weekends, statutory holidays (Google Calendar sync or full-replace CSV), and company holiday / special workday overrides, with client/server drag parity.

## Explicit Anti-Goals (Do Not Build)

- **No frontend build pipeline / heavy SPA framework** (no webpack, Vite, React rewrite).
- **No multi-tenant SaaS complexity** (no organizations, workspaces, billing, or per-task ACL matrices). Several boards in one instance are in scope: they share one set of users, task types, holidays and templates, and every signed-in user can open every board. Per-board membership or permissions are not.
- **No server-side storage of personal third-party tokens** (Jira/Confluence previews stay in the client browser extension; see [SECURITY.md](./SECURITY.md)).
- **No feature bloat** that degrades single-screen scannability or adds configuration overhead for a small team.
