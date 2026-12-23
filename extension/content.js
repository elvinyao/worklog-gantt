// Self-contained classic IIFE content script (Isolated World, zero web_accessible_resources).
// Talks exclusively to worker.js via chrome.runtime.Port (never window.postMessage).
// Mirrors the URL matching contract in core/links.js.
// Keeps preview data strictly in memory and clears on pagehide / config change / modal close.

(() => {
  'use strict';

  if (window.__wbsGanttExtInstalled) return;
  window.__wbsGanttExtInstalled = true;

  const PORT_NAME = 'worklog-gantt';
  const JIRA_KEY_RE = /^([A-Za-z][A-Za-z0-9_]*-\d+)$/;
  const NUMERIC_ID_RE = /^\d+$/;

  let port = null;
  let sites = { jiraBaseUrl: '', confluenceBaseUrl: '' };
  let reqSeq = 0;

  // Map<requestId, { row, url, hostEl }>
  const pendingByReq = new Map();
  // Map<HTMLElement(row), { hostEl, shadow, url, requestId, state, data, error, commentsExpanded }>
  const cardsByRow = new Map();

  // -------------------------------------------------------------------------
  // URL matching contract (mirrored from core/config.js & core/links.js)
  // -------------------------------------------------------------------------
  function canonicalBase(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      if (u.username || u.password || u.search || u.hash) return '';
      const p = u.pathname.replace(/\/+$/, '');
      return `${u.origin}${p === '/' ? '' : p}`;
    } catch {
      return '';
    }
  }

  function matchHost(candidateUrl, baseUrl) {
    const baseStr = canonicalBase(baseUrl);
    if (!baseStr || !candidateUrl) return false;
    try {
      const base = new URL(baseStr);
      const target = new URL(candidateUrl);
      if (target.origin !== base.origin) return false;
      const bp = base.pathname.replace(/\/+$/, '');
      if (!bp) return true;
      return target.pathname === bp || target.pathname.startsWith(`${bp}/`);
    } catch {
      return false;
    }
  }

  function relPathUnder(target, baseStr) {
    const base = new URL(baseStr);
    const bp = base.pathname.replace(/\/+$/, '');
    if (!bp) return target.pathname;
    return target.pathname.slice(bp.length) || '/';
  }

  function matchesConfiguredLink(rawUrl) {
    if (!rawUrl) return null;
    const jiraBase = canonicalBase(sites.jiraBaseUrl);
    if (jiraBase && matchHost(rawUrl, jiraBase)) {
      try {
        const t = new URL(rawUrl);
        const rel = relPathUnder(t, jiraBase);
        const m = /^\/browse\/([^/?#]+)\/?$/.exec(rel);
        if (m) {
          const key = decodeURIComponent(m[1]);
          if (JIRA_KEY_RE.test(key)) return { provider: 'jira', key };
        }
      } catch {
        // ignore
      }
    }
    const confBase = canonicalBase(sites.confluenceBaseUrl);
    if (confBase && matchHost(rawUrl, confBase)) {
      try {
        const t = new URL(rawUrl);
        const rel = relPathUnder(t, confBase);
        if (/^\/(?:pages\/)?viewpage\.action$/i.test(rel)) {
          const pid = (t.searchParams.get('pageId') || '').trim();
          if (NUMERIC_ID_RE.test(pid)) return { provider: 'confluence', lookup: 'pageId', pageId: pid };
        }
        if (/^\/spaces\/[^/?#]+\/pages\/\d+(?:\/|$)/.test(rel)) {
          return { provider: 'confluence', lookup: 'pageId' };
        }
        if (/^\/pages\/\d+(?:\/|$)/.test(rel)) {
          return { provider: 'confluence', lookup: 'pageId' };
        }
        if (/^\/display\/[^/?#]+\/[^?#]+$/.test(rel)) {
          return { provider: 'confluence', lookup: 'display' };
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Theme & Language (mirrors worklog-gantt host page)
  // -------------------------------------------------------------------------
  function isDark() {
    return document.documentElement.dataset.theme === 'dark';
  }

  function isZh() {
    const lang = (document.documentElement.lang || '').toLowerCase();
    return lang.startsWith('zh');
  }

  function tr(ja, zh) {
    return isZh() ? zh : ja;
  }

  function formatShortDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function safeExternalUrl(raw) {
    if (!raw) return '';
    try {
      const u = new URL(raw);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
    } catch {
      // ignore
    }
    return '';
  }

  // -------------------------------------------------------------------------
  // Shadow DOM Styling
  // -------------------------------------------------------------------------
  const SHADOW_CSS = `
    :host {
      display: block;
      margin: 2px 0 6px 138px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans",
        "Noto Sans JP", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 11.5px;
      line-height: 1.4;
    }
    @media (max-width: 640px) {
      :host {
        margin-left: 0;
      }
    }
    .card {
      border: 1px solid var(--border, #e2e8f0);
      border-radius: 6px;
      background: var(--bg, #f8fafc);
      color: var(--fg, #0f172a);
      padding: 6px 8px;
    }
    :host([data-theme="dark"]) .card {
      --bg: #182338;
      --fg: #f1f5f9;
      --fg-muted: #94a3b8;
      --border: #25334d;
      --badge-bg: rgba(59, 130, 246, 0.22);
      --badge-fg: #93c5fd;
      --hover: #1e2c45;
      --danger-fg: #fca5a5;
      --danger-bg: rgba(239, 68, 68, 0.14);
      --shimmer-a: #1e293b;
      --shimmer-b: #28364f;
      --comment-bg: rgba(15, 23, 42, 0.35);
    }
    .card {
      --fg-muted: #64748b;
      --badge-bg: #dbeafe;
      --badge-fg: #1e40af;
      --hover: #e2e8f0;
      --danger-fg: #b91c1c;
      --danger-bg: #fef2f2;
      --shimmer-a: #e2e8f0;
      --shimmer-b: #f1f5f9;
      --comment-bg: #ffffff;
    }
    .head {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .tag {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--badge-bg);
      color: var(--badge-fg);
      letter-spacing: 0.02em;
    }
    .title {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 600;
      color: var(--fg);
      text-decoration: none;
    }
    .title:hover {
      text-decoration: underline;
    }
    .status {
      flex-shrink: 0;
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--hover);
      color: var(--fg);
      white-space: nowrap;
    }
    .status.done {
      background: #dcfce7;
      color: #166534;
    }
    :host([data-theme="dark"]) .status.done {
      background: rgba(34, 197, 94, 0.2);
      color: #86efac;
    }
    .status.indeterminate {
      background: #dbeafe;
      color: #1e40af;
    }
    :host([data-theme="dark"]) .status.indeterminate {
      background: rgba(59, 130, 246, 0.22);
      color: #93c5fd;
    }
    .acts {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      flex-shrink: 0;
    }
    .btn {
      border: none;
      background: transparent;
      color: var(--fg-muted);
      font-family: inherit;
      font-size: 11px;
      font-weight: 600;
      line-height: 1;
      padding: 3px 4px;
      border-radius: 4px;
      cursor: pointer;
    }
    .btn:hover {
      background: var(--hover);
      color: var(--fg);
    }
    .comments {
      margin-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .comment {
      background: var(--comment-bg);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 4px 6px;
    }
    .comment-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 10px;
      color: var(--fg-muted);
      margin-bottom: 1px;
    }
    .comment-author {
      font-weight: 600;
      color: var(--fg);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .comment-body {
      color: var(--fg);
      word-break: break-word;
    }
    .msg {
      flex: 1;
      min-width: 0;
      color: var(--fg-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .msg-link {
      color: var(--badge-fg);
      text-decoration: none;
      font-weight: 600;
      flex-shrink: 0;
    }
    .msg-link:hover {
      text-decoration: underline;
    }
    .card.err {
      border-color: rgba(220, 38, 38, 0.35);
      background: var(--danger-bg);
    }
    .card.err .msg {
      color: var(--danger-fg);
    }
    .shimmer {
      height: 14px;
      width: 68%;
      border-radius: 4px;
      background: linear-gradient(90deg, var(--shimmer-a) 25%, var(--shimmer-b) 50%, var(--shimmer-a) 75%);
      background-size: 200% 100%;
      animation: pulse 1.2s ease-in-out infinite;
    }
    @keyframes pulse {
      0% { background-position: 200% 0; }
      100% { background-position: -200% 0; }
    }
    .note-muted {
      font-size: 10.5px;
      color: var(--fg-muted);
      margin-top: 4px;
    }
  `;

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
  }

  function renderCard(row) {
    const entry = cardsByRow.get(row);
    if (!entry) return;
    entry.hostEl.dataset.theme = isDark() ? 'dark' : 'light';

    const shadow = entry.shadow;
    while (shadow.firstChild) shadow.removeChild(shadow.firstChild);

    const style = document.createElement('style');
    style.textContent = SHADOW_CSS;
    shadow.appendChild(style);

    const card = h('div', 'card');

    const makeIconBtn = (label, title, onClick) => {
      const b = h('button', 'btn', label);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      return b;
    };

    const refreshBtn = () =>
      makeIconBtn('↻', tr('再読み込み', '刷新'), () => requestPreviewForRow(row, entry.url));
    const optsBtn = () =>
      makeIconBtn('⚙', tr('拡張機能設定', '扩展设置'), () => {
        if (port) {
          try {
            port.postMessage({ type: 'open_options' });
          } catch {
            // ignore
          }
        }
      });

    if (entry.state === 'loading') {
      const head = h('div', 'head');
      head.appendChild(h('div', 'shimmer'));
      const acts = h('div', 'acts');
      acts.appendChild(optsBtn());
      head.appendChild(acts);
      card.appendChild(head);
      shadow.appendChild(card);
      return;
    }

    if (entry.state === 'error') {
      card.classList.add('err');
      const head = h('div', 'head');
      const err = entry.error || {};
      let msgText = tr('取得できませんでした', '获取失败');
      if (err.code === 'login_required') {
        msgText = tr('ログインが必要です', '需要登录');
      } else if (err.code === 'unavailable') {
        msgText = tr('閲覧できません（403/404）', '无权限或不存在');
      } else if (err.code === 'rate_limited') {
        const secs = Number.isFinite(err.retryAfter) ? ` (${err.retryAfter}s)` : '';
        msgText = `${tr('レート制限中です', '请求过于频繁')}${secs}`;
      } else if (err.code === 'permission_missing') {
        msgText = tr('サイト権限が未許可です', '未授予站点权限');
      } else if (err.code === 'timeout') {
        msgText = tr('タイムアウトしました', '请求超时');
      } else if (err.code === 'protocol') {
        msgText = tr('応答形式が不正です', '响应格式异常');
      }
      head.appendChild(h('span', 'msg', msgText));

      if (err.code === 'login_required') {
        const safe = safeExternalUrl(entry.url);
        if (safe) {
          const a = h('a', 'msg-link', '↗');
          a.href = safe;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.title = tr('開いてログイン', '打开并登录');
          head.appendChild(a);
        }
      }

      const acts = h('div', 'acts');
      acts.append(refreshBtn(), optsBtn());
      head.appendChild(acts);
      card.appendChild(head);
      shadow.appendChild(card);
      return;
    }

    const d = entry.data;
    if (!d) return;

    if (d.provider === 'jira') {
      const head = h('div', 'head');
      head.appendChild(h('span', 'tag', d.key || 'JIRA'));
      const safe = safeExternalUrl(d.url || entry.url);
      if (safe) {
        const titleA = h('a', 'title', d.summary || d.key);
        titleA.href = safe;
        titleA.target = '_blank';
        titleA.rel = 'noopener noreferrer';
        titleA.title = d.summary || d.key;
        head.appendChild(titleA);
      } else {
        head.appendChild(h('span', 'title', d.summary || d.key));
      }

      if (d.status) {
        const stCls =
          d.statusCategory === 'done'
            ? 'status done'
            : d.statusCategory === 'indeterminate'
              ? 'status indeterminate'
              : 'status';
        head.appendChild(h('span', stCls, d.status));
      }

      const acts = h('div', 'acts');
      const comments = Array.isArray(d.comments) ? d.comments : [];
      if (comments.length > 0) {
        const toggleLabel = `${entry.commentsExpanded ? '▾' : '▸'} ${comments.length}`;
        const toggleBtn = makeIconBtn(
          toggleLabel,
          tr('コメント表示切替', '展开/收起评论'),
          () => {
            entry.commentsExpanded = !entry.commentsExpanded;
            renderCard(row);
          }
        );
        acts.appendChild(toggleBtn);
      }
      acts.append(refreshBtn(), optsBtn());
      head.appendChild(acts);
      card.appendChild(head);

      if (entry.commentsExpanded && comments.length > 0) {
        const list = h('div', 'comments');
        for (const c of comments) {
          const item = h('div', 'comment');
          const meta = h('div', 'comment-meta');
          meta.append(
            h('span', 'comment-author', c.author || '—'),
            h('span', '', formatShortDate(c.created))
          );
          item.append(meta, h('div', 'comment-body', c.body || ''));
          list.appendChild(item);
        }
        card.appendChild(list);
      } else if (d.commentUnavailable && comments.length === 0) {
        card.appendChild(h('div', 'note-muted', tr('コメント取得上限', '评论加载受限')));
      }
    } else if (d.provider === 'confluence') {
      const head = h('div', 'head');
      head.appendChild(h('span', 'tag', d.spaceKey || 'CONF'));
      const safe = safeExternalUrl(d.url || entry.url);
      if (safe) {
        const titleA = h('a', 'title', d.title || d.spaceKey);
        titleA.href = safe;
        titleA.target = '_blank';
        titleA.rel = 'noopener noreferrer';
        titleA.title = d.spaceName ? `${d.title} (${d.spaceName})` : d.title;
        head.appendChild(titleA);
      } else {
        head.appendChild(h('span', 'title', d.title || d.spaceKey));
      }
      const acts = h('div', 'acts');
      acts.append(refreshBtn(), optsBtn());
      head.appendChild(acts);
      card.appendChild(head);
    }

    shadow.appendChild(card);
  }

  // -------------------------------------------------------------------------
  // Port Management & Cleanup
  // -------------------------------------------------------------------------
  function ensurePort() {
    if (port) return port;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      return null;
    }

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'init' && msg.sites) {
        sites = {
          jiraBaseUrl: msg.sites.jiraBaseUrl || '',
          confluenceBaseUrl: msg.sites.confluenceBaseUrl || '',
        };
        scanModal();
      } else if (msg.type === 'config_changed') {
        sites = { jiraBaseUrl: '', confluenceBaseUrl: '' };
        clearAllPreviews();
        try {
          port.postMessage({ type: 'get_config' });
        } catch {
          // ignore
        }
      } else if (msg.type === 'preview_ok') {
        const pending = pendingByReq.get(msg.requestId);
        if (!pending) return;
        pendingByReq.delete(msg.requestId);
        const entry = cardsByRow.get(pending.row);
        if (!entry || entry.requestId !== msg.requestId) return;
        entry.state = 'ok';
        entry.data = msg.data;
        entry.error = null;
        renderCard(pending.row);
      } else if (msg.type === 'preview_error') {
        const pending = pendingByReq.get(msg.requestId);
        if (!pending) return;
        pendingByReq.delete(msg.requestId);
        const entry = cardsByRow.get(pending.row);
        if (!entry || entry.requestId !== msg.requestId) return;
        entry.state = 'error';
        entry.data = null;
        entry.error = msg.error;
        renderCard(pending.row);
      }
    });

    port.onDisconnect.addListener(() => {
      port = null;
      pendingByReq.clear();
      // Recover any in-flight loading cards so MV3 service worker restarts never leave stuck shimmers
      for (const [row, entry] of cardsByRow.entries()) {
        if (entry.state === 'loading') {
          entry.requestId = null;
          entry.state = 'error';
          entry.data = null;
          entry.error = { code: 'network' };
          renderCard(row);
        }
      }
    });

    return port;
  }

  function cancelRowRequest(row) {
    const entry = cardsByRow.get(row);
    if (!entry || !entry.requestId) return;
    pendingByReq.delete(entry.requestId);
    if (port) {
      try {
        port.postMessage({ type: 'cancel', requestId: entry.requestId });
      } catch {
        // ignore
      }
    }
    entry.requestId = null;
  }

  function removeRowPreview(row) {
    cancelRowRequest(row);
    const entry = cardsByRow.get(row);
    if (entry) {
      entry.hostEl.remove();
      cardsByRow.delete(row);
    }
  }

  function clearAllPreviews() {
    for (const row of [...cardsByRow.keys()]) {
      removeRowPreview(row);
    }
    pendingByReq.clear();
    if (port) {
      try {
        port.postMessage({ type: 'cancel_all' });
      } catch {
        // ignore
      }
    }
  }

  function requestPreviewForRow(row, url) {
    const p = ensurePort();
    if (!p) return;

    let entry = cardsByRow.get(row);
    if (!entry) {
      const hostEl = document.createElement('div');
      hostEl.className = 'wbs-ext-preview-host';
      hostEl.dataset.theme = isDark() ? 'dark' : 'light';
      // Closed shadow root prevents main-world page scripts from reading credentialed preview data
      const shadow = hostEl.attachShadow({ mode: 'closed' });
      row.insertAdjacentElement('afterend', hostEl);
      entry = {
        hostEl,
        shadow,
        url,
        requestId: null,
        state: 'loading',
        data: null,
        error: null,
        commentsExpanded: true, // Last 2 comments expanded by default
      };
      cardsByRow.set(row, entry);
    } else {
      cancelRowRequest(row);
      entry.url = url;
      entry.state = 'loading';
      entry.data = null;
      entry.error = null;
      if (row.nextElementSibling !== entry.hostEl) {
        row.insertAdjacentElement('afterend', entry.hostEl);
      }
    }

    const requestId = `r_${++reqSeq}`;
    entry.requestId = requestId;
    pendingByReq.set(requestId, { row, url, hostEl: entry.hostEl });
    renderCard(row);

    try {
      p.postMessage({ type: 'preview', requestId, url });
    } catch {
      pendingByReq.delete(requestId);
      entry.state = 'error';
      entry.error = { code: 'network' };
      renderCard(row);
    }
  }

  // -------------------------------------------------------------------------
  // DOM Observation
  // -------------------------------------------------------------------------
  let scanScheduled = false;
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(() => {
      scanScheduled = false;
      scanModal();
    });
  }

  function scanModal() {
    const rows = document.querySelectorAll('#modal-root .modal-dialog [data-cf-type="url"]');
    const activeRows = new Set();

    for (const row of rows) {
      const rawUrl = (row.dataset.cfUrl || '').trim();
      if (!rawUrl || !matchesConfiguredLink(rawUrl)) {
        if (cardsByRow.has(row)) removeRowPreview(row);
        continue;
      }
      activeRows.add(row);
      const existing = cardsByRow.get(row);
      if (!existing || existing.url !== rawUrl) {
        requestPreviewForRow(row, rawUrl);
      }
    }

    for (const row of [...cardsByRow.keys()]) {
      if (!row.isConnected || !activeRows.has(row)) {
        removeRowPreview(row);
      }
    }
  }

  const domObserver = new MutationObserver(() => {
    scheduleScan();
  });

  const rootTarget = document.getElementById('modal-root') || document.body;
  domObserver.observe(rootTarget, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-cf-url', 'data-cf-type'],
  });

  // Sync theme / language updates live
  const htmlObserver = new MutationObserver(() => {
    for (const row of cardsByRow.keys()) {
      renderCard(row);
    }
  });
  htmlObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'lang'],
  });

  window.addEventListener('pagehide', () => {
    clearAllPreviews();
    if (port) {
      try {
        port.disconnect();
      } catch {
        // ignore
      }
      port = null;
    }
  });

  ensurePort();
})();
