// Pure Jira 9.4.14 and Confluence 7.19.17 link parsers.
// Contract mirrored in extension/content.js (classic IIFE without ES imports).

import { canonicalBase, matchHost } from './config.js';

const JIRA_KEY_RE = /^([A-Za-z][A-Za-z0-9_]*-\d+)$/;
const NUMERIC_ID_RE = /^\d+$/;

function relativePathUnder(targetUrl, baseUrl) {
  const base = new URL(canonicalBase(baseUrl));
  const basePath = base.pathname.replace(/\/+$/, '');
  if (!basePath) return targetUrl.pathname;
  return targetUrl.pathname.slice(basePath.length) || '/';
}

export function parseJiraUrl(rawUrl, jiraBaseUrl) {
  if (!rawUrl || !jiraBaseUrl || !matchHost(rawUrl, jiraBaseUrl)) return null;
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    return null;
  }

  const relPath = relativePathUnder(target, jiraBaseUrl);
  const m = /^\/browse\/([^/?#]+)\/?$/.exec(relPath);
  if (!m) return null;

  let key;
  try {
    key = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  if (!JIRA_KEY_RE.test(key)) return null;

  return {
    provider: 'jira',
    key,
    canonicalUrl: `${canonicalBase(jiraBaseUrl)}/browse/${encodeURIComponent(key)}`,
  };
}

export function parseConfluenceUrl(rawUrl, confluenceBaseUrl) {
  if (!rawUrl || !confluenceBaseUrl || !matchHost(rawUrl, confluenceBaseUrl)) {
    return null;
  }
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    return null;
  }

  const base = canonicalBase(confluenceBaseUrl);
  const relPath = relativePathUnder(target, base);

  // 1. /pages/viewpage.action?pageId=12345 (or /viewpage.action?pageId=12345)
  if (/^\/(?:pages\/)?viewpage\.action$/i.test(relPath)) {
    const pageId = (target.searchParams.get('pageId') || '').trim();
    if (NUMERIC_ID_RE.test(pageId)) {
      return {
        provider: 'confluence',
        lookup: 'pageId',
        pageId,
        canonicalUrl: `${base}/pages/viewpage.action?pageId=${pageId}`,
      };
    }
    return null;
  }

  // 2. /spaces/SPACE/pages/12345(/Optional+Title)?
  const spacePagesMatch = /^\/spaces\/([^/?#]+)\/pages\/(\d+)(?:\/|$)/.exec(relPath);
  if (spacePagesMatch) {
    let spaceKey;
    try {
      spaceKey = decodeURIComponent(spacePagesMatch[1]);
    } catch {
      return null;
    }
    const pageId = spacePagesMatch[2];
    return {
      provider: 'confluence',
      lookup: 'pageId',
      pageId,
      spaceKey,
      canonicalUrl: `${base}/pages/viewpage.action?pageId=${pageId}`,
    };
  }

  // 3. /pages/12345(/Optional+Title)?
  const pagesMatch = /^\/pages\/(\d+)(?:\/|$)/.exec(relPath);
  if (pagesMatch) {
    const pageId = pagesMatch[1];
    return {
      provider: 'confluence',
      lookup: 'pageId',
      pageId,
      canonicalUrl: `${base}/pages/viewpage.action?pageId=${pageId}`,
    };
  }

  // 4. /display/SPACE/Page+Title
  const displayMatch = /^\/display\/([^/?#]+)\/([^?#]+)$/.exec(relPath);
  if (displayMatch) {
    let spaceKey;
    let rawTitle;
    try {
      spaceKey = decodeURIComponent(displayMatch[1]);
      rawTitle = decodeURIComponent(displayMatch[2].replace(/\+/g, ' ')).replace(/\/+$/, '');
    } catch {
      return null;
    }
    if (!spaceKey || !rawTitle) return null;
    return {
      provider: 'confluence',
      lookup: 'display',
      spaceKey,
      title: rawTitle,
      canonicalUrl: target.toString(),
    };
  }

  return null;
}

export function extractResourceFromUrl(rawUrl, sites) {
  if (!rawUrl || !sites || typeof sites !== 'object') return null;
  const jira = parseJiraUrl(rawUrl, sites.jiraBaseUrl);
  if (jira) return jira;
  const confluence = parseConfluenceUrl(rawUrl, sites.confluenceBaseUrl);
  if (confluence) return confluence;
  return null;
}
