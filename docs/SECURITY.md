# Security & Threat Model (`worklog-gantt`)

## Deployment & Trust Boundary

- **Environment**: Self-hosted inside a private LAN or localhost (`BIND_HOST=127.0.0.1` default in `docker-compose.yml`), running as non-root `appuser` with `no-new-privileges`.
- **Actors**:
  - **Admins**: Trusted team leads who toggle Edit Mode to mutate board data, manage users/holidays/backups/webhooks, and inspect audit logs.
  - **Members**: Trusted teammates with read-only board access, plus value edits on tasks assigned to them: `status`, `progress`, `note`, and custom-field **values** only (`PATCH /api/tasks/{id}`; any other field, any other task, or a changed custom-field definition is `403 FORBIDDEN`). Scheduling, ownership, structure, archive/delete and every other write endpoint stay admin-only. Members may also change their own password/color and export reports.
  - **Link holders (only when `SHARE_LINKS_ENABLED=true`; off by default)**: anyone holding a share link or calendar-feed address an administrator created. They are not authenticated and get exactly one thing: a read-only, trimmed copy of that link's board (`/share/<token>`, `GET /api/share/<token>/board`, `GET /api/ical/<token>.ics`). This is the only unauthenticated surface besides sign-in, setup, health and version; treat an address like a password and expose the server beyond the LAN only behind TLS.
  - **Untrusted Inputs**: Uploaded `.db` / `.json` / `.csv` files, external iCal feeds, webhook URLs, user-entered URLs/titles rendered into HTML, Markdown, or Confluence Wiki markup.

## Core Security Invariants

1. **Zero Server-Side Third-Party Credentials (No PATs on Server)**:
   - Never store personal Jira or Confluence PATs/cookies on the `worklog-gantt` server.
   - The one secret the server does hold besides password hashes is the **SMTP relay password** of an e-mail notification channel (a deployment credential, not a personal token). It is stored in the channel config, never returned by the API (`secret_fields` → `smtp_password_set`), not sent without TLS, and it is part of `.db` / JSON backups — treat backups accordingly, and prefer a send-only relay account.
   - Live Jira/Confluence previews run client-side via the optional MV3 browser extension (`extension/`), reusing the user's existing browser session inside a closed Shadow DOM and revoking obsolete host permissions whenever configured URLs change.
2. **Auth, RBAC & Session Hygiene**:
   - **No default credentials**: a fresh database has no accounts. The first administrator comes from the one-time setup wizard (`POST /api/setup`, `409 SETUP_ALREADY_DONE` once any user exists, checked inside the write transaction) or from `ADMIN_PASSWORD` for unattended installs. Until then anyone who can reach the port can claim the instance — keep the `127.0.0.1` bind or set `ADMIN_PASSWORD` on shared networks. `SEED_DEMO_DATA=true` (off by default) creates demo members with the documented `user123` password and is for development/demo only; wizard-seeded demo members get random passwords.
   - **Password floor & forced change**: passwords chosen in the app are 8–256 characters, not the username, not a 1–2 character repeat (`400 WEAK_PASSWORD`). Accounts whose password was set by an administrator carry `must_change_password`; until they change it (to something different) every endpoint except `GET /api/auth/me` and `PATCH /api/users/me/password` answers `403 PASSWORD_CHANGE_REQUIRED` — enforced in `get_current_user`, not just the UI.
   - Enforce sliding-window login rate limiting (`429 RATE_LIMITED`).
   - Revoke sibling/target sessions immediately on password or role changes.
   - Keep `COOKIE_SECURE=auto`, `TRUST_PROXY_HEADERS=false` by default, and audit-log actor, IP, and timestamp on board/admin mutations.
   - Always scrub the `sessions` table from every SQLite backup (`scrub_sessions=True`) so exported/rolling `.db` files never leak active tokens.
3. **SSRF, Uploads & Injection Defense**:
   - Every address an administrator can make the server contact (notification webhooks for Mattermost / Slack / Teams / generic JSON, the SMTP server of an e-mail channel, a custom holiday iCal feed) goes through `backend/core/netguard.py`: loopback, link-local (cloud metadata), unspecified and multicast targets and HTTP redirects are refused by default (`ALLOW_PRIVATE_WEBHOOKS=false`). RFC 1918 intranet addresses are **allowed**, because an intranet Mattermost or calendar server is the normal deployment.
   - Known limit: the guard resolves a host name once and the HTTP client resolves it again, so a host that changes its DNS answer between the two (DNS rebinding) is not caught. Only administrators can set these addresses.
   - User e-mail addresses are returned to administrators only (`GET /api/users` as a member and the board's user list omit them). Digest e-mails are built from escaped HTML with `http(s)` links only.
   - A custom holiday feed address may contain a private calendar token: it is returned to administrators only (`redact_sync_config_for`).
   - Enforce strict CSP (`script-src 'self'`), escape HTML/Markdown/Confluence Wiki output, and sanitize link URLs (`http:` / `https:` only).
   - Enforce bounded chunked upload/fetch limits (`MAX_DB_UPLOAD_BYTES`, `MAX_JSON_UPLOAD_BYTES`, `MAX_CSV_UPLOAD_BYTES`, `MAX_ICAL_BYTES` -> `413` / `502`).

4. **Share Links (unauthenticated read-only access)**:
   - Opt-in per deployment (`SHARE_LINKS_ENABLED`); with it off every public address answers `404` and links cannot be created, but existing ones can still be revoked.
   - A token is 32 random bytes; the database and backups hold only its SHA-256 and first four characters. The address is shown once, when the link is created.
   - A wrong, revoked, expired or wrong-kind token gets the same `404 SHARE_NOT_FOUND`. Requests are limited per client address (120 a minute, 20 wrong tokens a minute → `429 RATE_LIMITED`); wrong tokens never block a valid one (so the wrong-token limit is a courtesy signal, and the request limit is what bounds guessing against 256-bit tokens), because behind a reverse proxy without `TRUST_PROXY_HEADERS` every visitor shares the proxy's address.
   - Field trimming is an allow-list (`SHARED_TASK_FIELDS` in `backend/api/share.py`): no notes, custom fields, reminder settings, links, user names, chat handles, e-mail addresses, other boards, snapshots or archive. A new task field is not shared until it is added there on purpose.
   - The share page is the normal app shell under the same strict CSP, served `no-store`, `noindex` and with `Referrer-Policy: no-referrer` so the token is not sent to other sites. It never calls a session endpoint. The token is masked in uvicorn's access log and in error logs; a reverse proxy in front keeps its own log, which should be treated as holding working links.
   - Every use bumps the link's counter and last-use time; the audit log gets `share_link_access` once per link, client address and day, plus `create_share_link` / `revoke_share_link`.
   - A link answers only while its board is active, lists only the people who own a task on that board, and is revoked by any restore (JSON or `.db`), since a backup can predate a revoke.
   - Links are board-scoped, die with a JSON restore, and a `.db` restore brings back the links of that database (review them after restoring).

## Explicitly Out of Scope (Avoid Over-Engineering)

- No enterprise OAuth/OIDC/SAML broker required inside this app (small internal team uses local RBAC or optional upstream reverse proxy).
- No fine-grained per-row / per-task ACLs among members; board visibility is intentionally shared within the small team.
- Do not add heavy runtime security middleware or external dependencies when stdlib validation suffices.
