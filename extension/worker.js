// MV3 Service Worker (ES Module) for Worklog Gantt Link Preview.
// Enforces TRUSTED_CONTEXTS storage, dynamic content-script registration,
// exact sender origin/path validation, max 4 concurrent fetches per Port session,
// and AbortController cancellation on disconnect/cancel.

import { AdapterError, confluencePreview, jiraPreview } from './core/adapters.js';
import {
  STORAGE_KEY,
  contentScriptMatches,
  hostPattern,
  matchHost,
  parseSites,
  sitePermissions,
} from './core/config.js';
import { extractResourceFromUrl } from './core/links.js';

const PORT_NAME = 'worklog-gantt';
const CONTENT_SCRIPT_ID = 'wbs-gantt-preview';
const MAX_CONCURRENT = 4;

async function configureStorage() {
  if (chrome.storage?.local?.setAccessLevel) {
    try {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    } catch {
      // Ignore on older browsers
    }
  }
}

async function loadSites() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  try {
    return parseSites(res?.[STORAGE_KEY] || {});
  } catch {
    return { ganttBaseUrl: '', jiraBaseUrl: '', confluenceBaseUrl: '' };
  }
}

async function hasPermission(origins) {
  if (!origins.length) return false;
  try {
    return await chrome.permissions.contains({ origins });
  } catch {
    return false;
  }
}

let regChain = Promise.resolve();

async function _syncContentScriptRegistrationImpl() {
  const sites = await loadSites();
  const ganttPattern = sites.ganttBaseUrl ? hostPattern(sites.ganttBaseUrl) : '';
  const matches = sites.ganttBaseUrl ? contentScriptMatches(sites.ganttBaseUrl) : [];

  try {
    await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
  } catch {
    // Not registered yet
  }

  if (!ganttPattern || !matches.length) return;
  const granted = await hasPermission([ganttPattern]);
  if (!granted) return;

  try {
    await chrome.scripting.registerContentScripts([
      {
        id: CONTENT_SCRIPT_ID,
        matches,
        js: ['content.js'],
        runAt: 'document_idle',
        persistAcrossSessions: true,
        allFrames: false,
      },
    ]);
  } catch {
    // Ignore duplicate or revoked origin race
  }
}

function syncContentScriptRegistration() {
  regChain = regChain
    .catch(() => {})
    .then(() => _syncContentScriptRegistrationImpl());
  return regChain;
}

function allowedSender(port, sites) {
  if (!sites.ganttBaseUrl) return false;
  const senderUrl = port.sender?.url || port.sender?.tab?.url || '';
  if (!senderUrl) return false;
  if (port.sender?.frameId !== undefined && port.sender.frameId !== 0) return false;
  return matchHost(senderUrl, sites.ganttBaseUrl);
}

function serializeError(err) {
  if (err instanceof AdapterError) {
    return {
      code: err.code,
      message: err.message,
      status: err.status || 0,
      retryAfter: err.retryAfter ?? null,
    };
  }
  return {
    code: 'network',
    message: err?.message || 'Unknown error',
    status: 0,
    retryAfter: null,
  };
}

// Track active ports so permission/config changes notify open tabs immediately.
const activePorts = new Set();

function broadcastConfigChanged() {
  for (const port of activePorts) {
    try {
      port.postMessage({ type: 'config_changed' });
    } catch {
      activePorts.delete(port);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  configureStorage().then(syncContentScriptRegistration);
});

chrome.runtime.onStartup.addListener(() => {
  configureStorage().then(syncContentScriptRegistration);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    syncContentScriptRegistration().then(broadcastConfigChanged);
  }
});

if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => {
    syncContentScriptRegistration().then(broadcastConfigChanged);
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'sync_registration') {
    syncContentScriptRegistration()
      .then(() => {
        broadcastConfigChanged();
        sendResponse({ ok: true });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'failed' }));
    return true;
  }
  if (msg?.type === 'open_options') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) {
    port.disconnect();
    return;
  }

  let closed = false;
  let running = 0;
  const queue = [];
  const controllers = new Map();
  const cancelledIds = new Set();

  activePorts.add(port);

  const safePost = (payload) => {
    if (closed) return;
    try {
      port.postMessage(payload);
    } catch {
      closed = true;
    }
  };

  const pump = () => {
    while (!closed && running < MAX_CONCURRENT && queue.length > 0) {
      const task = queue.shift();
      running += 1;
      executePreview(task).finally(() => {
        running -= 1;
        pump();
      });
    }
  };

  const executePreview = async ({ requestId, url }) => {
    if (cancelledIds.has(requestId)) {
      cancelledIds.delete(requestId);
      return;
    }
    const sites = await loadSites();
    if (closed || cancelledIds.has(requestId)) {
      cancelledIds.delete(requestId);
      return;
    }

    if (!allowedSender(port, sites)) {
      safePost({
        type: 'preview_error',
        requestId,
        error: { code: 'forbidden_sender', message: 'Sender origin not allowed' },
      });
      return;
    }

    const resource = extractResourceFromUrl(url, sites);
    if (!resource) {
      safePost({
        type: 'preview_error',
        requestId,
        error: { code: 'unsupported', message: 'URL does not match configured Jira or Confluence' },
      });
      return;
    }

    const targetBase =
      resource.provider === 'jira' ? sites.jiraBaseUrl : sites.confluenceBaseUrl;
    const permPatterns = sitePermissions({ [resource.provider === 'jira' ? 'jiraBaseUrl' : 'confluenceBaseUrl']: targetBase });
    const granted = await hasPermission(permPatterns);
    if (closed || cancelledIds.has(requestId)) {
      cancelledIds.delete(requestId);
      return;
    }
    if (!granted) {
      safePost({
        type: 'preview_error',
        requestId,
        error: { code: 'permission_missing', message: 'Host permission not granted' },
      });
      return;
    }

    const ctrl = new AbortController();
    controllers.set(requestId, ctrl);
    try {
      const data =
        resource.provider === 'jira'
          ? await jiraPreview(resource, targetBase, { signal: ctrl.signal })
          : await confluencePreview(resource, targetBase, { signal: ctrl.signal });
      if (!ctrl.signal.aborted && !cancelledIds.has(requestId)) {
        safePost({ type: 'preview_ok', requestId, data });
      }
    } catch (err) {
      if (!ctrl.signal.aborted && !cancelledIds.has(requestId)) {
        safePost({ type: 'preview_error', requestId, error: serializeError(err) });
      }
    } finally {
      controllers.delete(requestId);
      cancelledIds.delete(requestId);
    }
  };

  // Validate sender immediately on connect
  loadSites().then((sites) => {
    if (closed) return;
    if (!allowedSender(port, sites)) {
      closed = true;
      activePorts.delete(port);
      port.disconnect();
      return;
    }
    safePost({
      type: 'init',
      sites: {
        jiraBaseUrl: sites.jiraBaseUrl,
        confluenceBaseUrl: sites.confluenceBaseUrl,
      },
    });
  });

  port.onMessage.addListener((msg) => {
    if (closed || !msg || typeof msg !== 'object') return;

    if (msg.type === 'preview' && typeof msg.requestId === 'string' && typeof msg.url === 'string') {
      cancelledIds.delete(msg.requestId);
      if (controllers.has(msg.requestId)) {
        controllers.get(msg.requestId).abort();
        controllers.delete(msg.requestId);
      }
      queue.push({ requestId: msg.requestId, url: msg.url });
      pump();
    } else if (msg.type === 'cancel' && typeof msg.requestId === 'string') {
      cancelledIds.add(msg.requestId);
      const idx = queue.findIndex((item) => item.requestId === msg.requestId);
      if (idx !== -1) queue.splice(idx, 1);
      const ctrl = controllers.get(msg.requestId);
      if (ctrl) {
        ctrl.abort();
        controllers.delete(msg.requestId);
      }
    } else if (msg.type === 'cancel_all') {
      for (const item of queue) cancelledIds.add(item.requestId);
      queue.length = 0;
      for (const [rid, ctrl] of controllers.entries()) {
        cancelledIds.add(rid);
        ctrl.abort();
      }
      controllers.clear();
    } else if (msg.type === 'open_options') {
      loadSites().then((sites) => {
        if (allowedSender(port, sites)) {
          chrome.runtime.openOptionsPage();
        }
      });
    } else if (msg.type === 'get_config') {
      loadSites().then((sites) => {
        if (!allowedSender(port, sites)) return;
        safePost({
          type: 'init',
          sites: {
            jiraBaseUrl: sites.jiraBaseUrl,
            confluenceBaseUrl: sites.confluenceBaseUrl,
          },
        });
      });
    }
  });

  port.onDisconnect.addListener(() => {
    closed = true;
    activePorts.delete(port);
    queue.length = 0;
    for (const ctrl of controllers.values()) ctrl.abort();
    controllers.clear();
  });
});
