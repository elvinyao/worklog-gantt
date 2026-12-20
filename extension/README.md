# Worklog Gantt Link Preview (MV3 Extension)

Zero-build, zero-PAT Chromium browser extension (Chrome / Edge 102+) that renders inline **Jira 9.4.14** and **Confluence 7.19.17** link previews directly inside Worklog Gantt's Task Detail Modal using your existing browser login session.

## Install

1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this `extension/` directory.

## Setup (3 URLs Only)

Open the extension **Options** page and enter:
- **Worklog Gantt URL** (e.g. `http://localhost:8000` or `https://gantt.example.com`)
- **Jira URL** (e.g. `https://jira.example.com`)
- **Confluence URL** (e.g. `https://confluence.example.com`)

Click **保存して権限を許可 / 保存并授予权限** to grant host permissions for only those origins/context paths.

## Security & Privacy Boundary

- **Zero PAT / Zero credentials stored**: Only the 3 base URLs are stored in `chrome.storage.local` (`TRUSTED_CONTEXTS`).
- **Browser session reuse**: Fetches run in the service worker with `credentials: "include"`, `cache: "no-store"`, `redirect: "error"`, 20s timeout, and a 2 MiB response cap.
- **Strict isolation**: `content.js` runs in the isolated world with no `web_accessible_resources` and communicates solely via `chrome.runtime.Port` (never `window.postMessage`). Preview data stays in memory only and is cleared on modal close, `pagehide`, config change, or permission revocation.
- **Exact host permissions**: `host_permissions` is empty; permissions are requested dynamically via `optional_host_permissions`.

## Supported Links & Features

- **Jira 9.4.14**: `/browse/<KEY>` — shows key, summary link, status badge, and latest **2** comments (expanded by default; paginated within a 5s / 10-page budget).
- **Confluence 7.19.17**: `viewpage.action?pageId=<ID>`, `/spaces/<SPACE>/pages/<ID>`, `/pages/<ID>`, `/display/<SPACE>/<Title>` — shows space key and page title link.
- Supports Light/Dark theme and JA/ZH language synced from the host page.

## Troubleshooting

- **Preview not appearing**: Verify the exact origin (including scheme/port/context path) is saved and shows **許可済 / 已授权** in Options, then reload the Worklog Gantt tab.
- **401 ログインが必要です / 需要登录**: Open the link via `↗`, sign in to Jira/Confluence in the browser, and click `↻` on the preview card.
- **429 レート制限**: Wait for the retry seconds shown and click `↻`.
