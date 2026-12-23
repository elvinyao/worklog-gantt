// Pure configuration and origin/context-path matching helpers.
// Zero credentials are ever stored; only the 3 base URLs are persisted.

export const SITE_KEYS = Object.freeze([
  'ganttBaseUrl',
  'jiraBaseUrl',
  'confluenceBaseUrl',
]);

export const STORAGE_KEY = 'wbs_gantt_ext_sites';

export function canonicalBase(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error('URL credentials are not allowed');
  }
  if (url.search || url.hash) {
    throw new Error('URL query or hash is not allowed');
  }
  if (!url.hostname || url.hostname.includes('*')) {
    throw new Error('Invalid hostname');
  }
  // Reject explicit :0 port (some engines allow it in raw input)
  if (/:0+(?:[/?#]|$)/.test(trimmed.slice(url.protocol.length + 2))) {
    throw new Error('Invalid port: 0');
  }

  const normPath = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${normPath === '/' ? '' : normPath}`;
}

export function parseSites(rawObj) {
  const input = rawObj && typeof rawObj === 'object' ? rawObj : {};
  const result = {};
  for (const key of SITE_KEYS) {
    const val = typeof input[key] === 'string' ? input[key].trim() : '';
    result[key] = val ? canonicalBase(val) : '';
  }
  return result;
}

export function sameSites(a, b) {
  if (!a || !b) return false;
  return SITE_KEYS.every((k) => (a[k] || '') === (b[k] || ''));
}

export function hostPattern(baseUrl) {
  const base = canonicalBase(baseUrl);
  if (!base) return '';
  const url = new URL(base);
  const pathPart = url.pathname && url.pathname !== '/' ? url.pathname : '';
  return `${url.origin}${pathPart}/*`;
}

export function contentScriptMatches(baseUrl) {
  const base = canonicalBase(baseUrl);
  if (!base) return [];
  const url = new URL(base);
  const pathPart = url.pathname && url.pathname !== '/' ? url.pathname : '';
  if (!pathPart) return [`${url.origin}/*`];
  // Match both exact subpath (/wbs) and descendant routes (/wbs/*)
  return [`${url.origin}${pathPart}`, `${url.origin}${pathPart}/*`];
}

export function sitePermissions(sites) {
  const patterns = new Set();
  for (const key of SITE_KEYS) {
    const val = sites?.[key];
    if (val) {
      const p = hostPattern(val);
      if (p) patterns.add(p);
    }
  }
  return [...patterns];
}

export function removedPermissions(prevSites, nextSites) {
  const prevOriginPatterns = new Set();
  for (const key of SITE_KEYS) {
    const val = prevSites?.[key];
    if (val) {
      try {
        const u = new URL(canonicalBase(val));
        prevOriginPatterns.add(`${u.origin}/*`);
      } catch {
        // ignore invalid legacy value
      }
    }
  }
  const nextOriginPatterns = new Set();
  for (const key of SITE_KEYS) {
    const val = nextSites?.[key];
    if (val) {
      try {
        const u = new URL(canonicalBase(val));
        nextOriginPatterns.add(`${u.origin}/*`);
      } catch {
        // ignore
      }
    }
  }
  return [...prevOriginPatterns].filter((p) => !nextOriginPatterns.has(p));
}

export function matchHost(candidateUrl, baseUrl) {
  if (typeof candidateUrl !== 'string' || typeof baseUrl !== 'string') return false;
  if (!candidateUrl.trim() || !baseUrl.trim()) return false;

  let base;
  let target;
  try {
    base = new URL(canonicalBase(baseUrl));
    target = new URL(candidateUrl);
  } catch {
    return false;
  }

  if (target.origin !== base.origin) return false;

  const basePath = base.pathname.replace(/\/+$/, '');
  if (!basePath) return true;
  return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`);
}
