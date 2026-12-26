// Read-only share links: address parsing and link state. No DOM here.

const SHARE_PATH = /^\/share\/([A-Za-z0-9_-]{20,128})\/?$/;

// The token of a `/share/<token>` address, or null on every other page.
export function parseShareToken(pathname) {
  const m = SHARE_PATH.exec(String(pathname || ''));
  return m ? m[1] : null;
}

// The full address to hand out for the path the server returned when the link was created.
export function buildShareUrl(origin, path) {
  return `${String(origin || '').replace(/\/+$/, '')}${path}`;
}

// 'revoked' | 'expired' | 'active'. `expires_at` is a UTC ISO time, so strings compare in order.
export function shareLinkStatus(link, now = new Date()) {
  if (link?.revoked_at) return 'revoked';
  if (link?.expires_at) {
    const at = Date.parse(link.expires_at);
    if (Number.isFinite(at) && at <= now.getTime()) return 'expired';
  }
  return 'active';
}

// A stored time as a local calendar day (YYYY-MM-DD); empty for no time.
export function formatLocalDay(iso) {
  const at = Date.parse(iso || '');
  if (!Number.isFinite(at)) return '';
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Expiry choices offered when creating a link: days, 0 meaning "does not expire".
export const SHARE_EXPIRY_CHOICES = [7, 30, 90, 0];
