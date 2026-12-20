// Pure REST adapters for Jira 9.4.14 (v2) and Confluence 7.19.17.
// Strict zero-PAT fetch: credentials: 'include', cache: 'no-store', redirect: 'error'.

import { canonicalBase } from './config.js';

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const FETCH_TIMEOUT_MS = 20_000;
export const COMMENT_BUDGET_MS = 5_000;
export const COMMENT_MAX_PAGES = 10;
export const COMMENT_PAGE_SIZE = 50;
export const MAX_COMMENTS_SHOWN = 2;

export class AdapterError extends Error {
  constructor(code, message, { status = 0, retryAfter = null } = {}) {
    super(message || code);
    this.name = 'AdapterError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function parseRetryAfter(headerVal) {
  if (!headerVal) return null;
  const raw = String(headerVal).trim();
  if (/^\d+$/.test(raw)) {
    return Math.max(0, Number(raw));
  }
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) {
    return Math.max(0, Math.ceil((ts - Date.now()) / 1000));
  }
  return null;
}

function combineSignals(signalA, signalB) {
  const controller = new AbortController();
  const abortWith = (sig) => {
    if (!controller.signal.aborted) {
      controller.abort(sig?.reason);
    }
  };
  if (signalA?.aborted) {
    abortWith(signalA);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (signalB?.aborted) {
    abortWith(signalB);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onA = () => abortWith(signalA);
  const onB = () => abortWith(signalB);
  signalA?.addEventListener('abort', onA, { once: true });
  signalB?.addEventListener('abort', onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      signalA?.removeEventListener('abort', onA);
      signalB?.removeEventListener('abort', onB);
    },
  };
}

export async function readJSON(res) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json') && !ct.includes('+json')) {
    throw new AdapterError('protocol', `Unexpected content-type: ${ct || 'none'}`, {
      status: res.status,
    });
  }

  const lenHeader = res.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > MAX_RESPONSE_BYTES) {
    throw new AdapterError('protocol', 'Response exceeds size limit', {
      status: res.status,
    });
  }

  let text;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new AdapterError('protocol', 'Response exceeds size limit', {
            status: res.status,
          });
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      text = chunks.join('');
    } finally {
      reader.releaseLock();
    }
  } else {
    text = await res.text();
    if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
      throw new AdapterError('protocol', 'Response exceeds size limit', {
        status: res.status,
      });
    }
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new AdapterError('protocol', 'Malformed JSON response', {
      status: res.status,
    });
  }
}

export async function getJSON(url, { fetchImpl = globalThis.fetch, signal, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    timeoutCtrl.abort(new DOMException('Timeout', 'TimeoutError'));
  }, timeoutMs);
  const { signal: combined, cleanup } = combineSignals(signal, timeoutCtrl.signal);

  try {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
        },
        signal: combined,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      if (timeoutCtrl.signal.aborted) {
        throw new AdapterError('timeout', 'Request timed out');
      }
      throw new AdapterError('network', err?.message || 'Network error');
    }

    if (res.status === 401) {
      throw new AdapterError('login_required', 'Authentication required', { status: 401 });
    }
    if (res.status === 403 || res.status === 404) {
      throw new AdapterError('unavailable', `HTTP ${res.status}`, { status: res.status });
    }
    if (res.status === 429) {
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      throw new AdapterError('rate_limited', 'Too many requests', {
        status: 429,
        retryAfter,
      });
    }
    if (!res.ok) {
      throw new AdapterError('http', `HTTP ${res.status}`, { status: res.status });
    }

    return await readJSON(res);
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

function truncateText(raw, maxLen = 220) {
  const clean = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen).trimEnd()}…`;
}

function compareCommentsDesc(a, b) {
  const ta = Date.parse(a?.created || '') || 0;
  const tb = Date.parse(b?.created || '') || 0;
  if (tb !== ta) return tb - ta;
  return String(b?.id || '').localeCompare(String(a?.id || ''));
}

function normalizeComment(c) {
  return {
    id: String(c?.id ?? ''),
    author: c?.author?.displayName || c?.author?.name || '',
    created: String(c?.created || ''),
    body: truncateText(c?.body || ''),
  };
}

export async function jiraPreview(
  resource,
  jiraBaseUrl,
  { fetchImpl = globalThis.fetch, signal, now = Date.now } = {}
) {
  const base = canonicalBase(jiraBaseUrl);
  const key = resource.key;
  const issueUrl = `${base}/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,assignee,status`;
  const data = await getJSON(issueUrl, { fetchImpl, signal });

  if (!data || typeof data !== 'object' || String(data.key || '') !== key) {
    throw new AdapterError('protocol', 'Unexpected Jira issue payload');
  }

  const fields = data.fields && typeof data.fields === 'object' ? data.fields : {};
  const result = {
    provider: 'jira',
    key,
    url: resource.canonicalUrl || `${base}/browse/${encodeURIComponent(key)}`,
    summary: String(fields.summary || ''),
    status: String(fields.status?.name || ''),
    statusCategory: String(fields.status?.statusCategory?.key || ''),
    assignee: fields.assignee?.displayName || fields.assignee?.name || '',
    comments: [],
    totalComments: 0,
    commentUnavailable: false,
  };

  // Paginated comment fetch keeping the newest 2 comments within a 5s / 10-page budget.
  const deadline = now() + COMMENT_BUDGET_MS;
  let startAt = 0;
  let pagesFetched = 0;
  let total = null;
  let collected = [];

  try {
    while (pagesFetched < COMMENT_MAX_PAGES) {
      const remaining = deadline - now();
      if (remaining <= 0) {
        result.commentUnavailable = true;
        break;
      }
      const cUrl = `${base}/rest/api/2/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE_SIZE}`;
      const page = await getJSON(cUrl, {
        fetchImpl,
        signal,
        timeoutMs: Math.min(FETCH_TIMEOUT_MS, Math.max(250, remaining)),
      });
      if (!page || !Array.isArray(page.comments)) {
        result.commentUnavailable = true;
        break;
      }

      pagesFetched += 1;
      const pageComments = page.comments;
      collected = collected.concat(pageComments);
      total = Number.isFinite(page.total) ? page.total : collected.length;
      result.totalComments = total;

      startAt += pageComments.length;
      if (pageComments.length === 0 || startAt >= total) {
        break;
      }
      if (pagesFetched >= COMMENT_MAX_PAGES) {
        result.commentUnavailable = true;
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err instanceof AdapterError && (err.code === 'login_required' || err.code === 'rate_limited')) {
      throw err;
    }
    result.commentUnavailable = true;
  }

  if (collected.length > 0) {
    collected.sort(compareCommentsDesc);
    result.comments = collected.slice(0, MAX_COMMENTS_SHOWN).map(normalizeComment);
    if (!result.totalComments) {
      result.totalComments = collected.length;
    }
  }

  return result;
}

export async function confluencePreview(
  resource,
  confluenceBaseUrl,
  { fetchImpl = globalThis.fetch, signal } = {}
) {
  const base = canonicalBase(confluenceBaseUrl);

  if (resource.lookup === 'pageId') {
    const url = `${base}/rest/api/content/${encodeURIComponent(resource.pageId)}?expand=space`;
    const data = await getJSON(url, { fetchImpl, signal });
    if (!data || typeof data !== 'object' || !data.title) {
      throw new AdapterError('protocol', 'Unexpected Confluence page payload');
    }
    return {
      provider: 'confluence',
      pageId: String(data.id || resource.pageId),
      title: String(data.title || ''),
      spaceKey: String(data.space?.key || resource.spaceKey || ''),
      spaceName: String(data.space?.name || ''),
      url: resource.canonicalUrl || `${base}/pages/viewpage.action?pageId=${encodeURIComponent(resource.pageId)}`,
    };
  }

  if (resource.lookup === 'display') {
    const url = `${base}/rest/api/content?spaceKey=${encodeURIComponent(resource.spaceKey)}&title=${encodeURIComponent(resource.title)}&expand=space`;
    const data = await getJSON(url, { fetchImpl, signal });
    if (!data || typeof data !== 'object' || !Array.isArray(data.results)) {
      throw new AdapterError('protocol', 'Unexpected Confluence search payload');
    }
    if (data.results.length === 0) {
      throw new AdapterError('unavailable', 'Confluence page not found', { status: 404 });
    }
    const page = data.results[0];
    const pageId = String(page.id || '');
    return {
      provider: 'confluence',
      pageId,
      title: String(page.title || resource.title),
      spaceKey: String(page.space?.key || resource.spaceKey || ''),
      spaceName: String(page.space?.name || ''),
      url: pageId ? `${base}/pages/viewpage.action?pageId=${encodeURIComponent(pageId)}` : resource.canonicalUrl,
    };
  }

  throw new AdapterError('protocol', `Unsupported Confluence lookup: ${resource.lookup}`);
}
