// Options page for Worklog Gantt Link Preview.
// Stores ONLY the 3 base URLs in chrome.storage.local (TRUSTED_CONTEXTS).
// Requests optional host permissions on user gesture and syncs content script registration.

import {
  STORAGE_KEY,
  hostPattern,
  parseSites,
  removedPermissions,
  sitePermissions,
} from './core/config.js';

const TEXT = {
  ja: {
    gantt: 'Worklog Gantt URL',
    jira: 'Jira URL',
    conf: 'Confluence URL',
    save: '保存して権限を許可',
    clear: 'クリア',
    ok: '許可済',
    missing: '未許可',
    unset: '—',
    saved: '保存しました',
    permDenied: '一部のサイト権限が許可されませんでした',
    cleared: '設定をクリアしました',
  },
  zh: {
    gantt: 'Worklog Gantt URL',
    jira: 'Jira URL',
    conf: 'Confluence URL',
    save: '保存并授予权限',
    clear: '清空',
    ok: '已授权',
    missing: '未授权',
    unset: '—',
    saved: '已保存',
    permDenied: '部分站点权限未获授权',
    cleared: '已清空配置',
  },
};

let lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'ja';
let currentSavedSites = { ganttBaseUrl: '', jiraBaseUrl: '', confluenceBaseUrl: '' };

const $ = (id) => document.getElementById(id);

function applyLang() {
  const dict = TEXT[lang];
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'ja';
  $('lbl-gantt').textContent = dict.gantt;
  $('lbl-jira').textContent = dict.jira;
  $('lbl-conf').textContent = dict.conf;
  $('btn-save').textContent = dict.save;
  $('btn-clear').textContent = dict.clear;
  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.lang === lang);
  });
}

function showMsg(text, isErr = false) {
  const box = $('status-msg');
  box.textContent = text;
  box.classList.toggle('err', isErr);
  box.hidden = false;
}

async function updatePermBadge(badgeId, baseUrl) {
  const badge = $(badgeId);
  const dict = TEXT[lang];
  if (!baseUrl) {
    badge.textContent = dict.unset;
    badge.className = 'badge';
    return;
  }
  try {
    const pattern = hostPattern(baseUrl);
    const ok = await chrome.permissions.contains({ origins: [pattern] });
    badge.textContent = ok ? dict.ok : dict.missing;
    badge.className = `badge ${ok ? 'ok' : 'warn'}`;
  } catch {
    badge.textContent = dict.missing;
    badge.className = 'badge warn';
  }
}

async function refreshBadges(sites) {
  await Promise.all([
    updatePermBadge('perm-gantt', sites.ganttBaseUrl),
    updatePermBadge('perm-jira', sites.jiraBaseUrl),
    updatePermBadge('perm-conf', sites.confluenceBaseUrl),
  ]);
}

async function loadInitial() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  let sites = { ganttBaseUrl: '', jiraBaseUrl: '', confluenceBaseUrl: '' };
  try {
    sites = parseSites(res?.[STORAGE_KEY] || {});
  } catch {
    // ignore corrupt value
  }
  currentSavedSites = sites;
  $('gantt-url').value = sites.ganttBaseUrl;
  $('jira-url').value = sites.jiraBaseUrl;
  $('confluence-url').value = sites.confluenceBaseUrl;
  await refreshBadges(sites);
}

document.querySelectorAll('.lang-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    lang = btn.dataset.lang === 'zh' ? 'zh' : 'ja';
    applyLang();
    loadInitial();
  });
});

$('sites-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('status-msg').hidden = true;

  let sites;
  try {
    sites = parseSites({
      ganttBaseUrl: $('gantt-url').value,
      jiraBaseUrl: $('jira-url').value,
      confluenceBaseUrl: $('confluence-url').value,
    });
  } catch (err) {
    showMsg(err?.message || 'Invalid URL', true);
    return;
  }

  const prevSites = currentSavedSites;
  const origins = sitePermissions(sites);
  let granted = true;
  if (origins.length > 0) {
    try {
      granted = await chrome.permissions.request({ origins });
    } catch {
      granted = false;
    }
  }

  const obsolete = removedPermissions(prevSites, sites);
  if (obsolete.length > 0 && chrome.permissions?.remove) {
    try {
      await chrome.permissions.remove({ origins: obsolete });
    } catch {
      // Ignore if already revoked
    }
  }

  currentSavedSites = sites;
  await chrome.storage.local.set({ [STORAGE_KEY]: sites });
  await chrome.runtime.sendMessage({ type: 'sync_registration' }).catch(() => {});

  $('gantt-url').value = sites.ganttBaseUrl;
  $('jira-url').value = sites.jiraBaseUrl;
  $('confluence-url').value = sites.confluenceBaseUrl;
  await refreshBadges(sites);

  showMsg(granted ? TEXT[lang].saved : TEXT[lang].permDenied, !granted);
});

$('btn-clear').addEventListener('click', async () => {
  const prevSites = currentSavedSites;
  const empty = { ganttBaseUrl: '', jiraBaseUrl: '', confluenceBaseUrl: '' };
  const obsolete = removedPermissions(prevSites, empty);
  if (obsolete.length > 0 && chrome.permissions?.remove) {
    try {
      await chrome.permissions.remove({ origins: obsolete });
    } catch {
      // Ignore
    }
  }
  currentSavedSites = empty;
  await chrome.storage.local.set({ [STORAGE_KEY]: empty });
  await chrome.runtime.sendMessage({ type: 'sync_registration' }).catch(() => {});
  $('gantt-url').value = '';
  $('jira-url').value = '';
  $('confluence-url').value = '';
  await refreshBadges(empty);
  showMsg(TEXT[lang].cleared, false);
});

applyLang();
loadInitial();
