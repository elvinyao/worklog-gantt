// Pure Confluence / Plain-text report builder (zero DOM dependencies for direct unit testing)

import { endIso, makeCalendarSet } from './calendar.js';

const GAP = '\u3000'; // Full-width ideographic space: never collapsed by Confluence HTML/Wiki editors

export function reportStatusSymbol(status) {
  if (status === 'done') return '■';
  if (status === 'in_progress') return '◆';
  return '◇';
}

export function formatShortDate(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const parts = iso.split('-');
  if (parts.length === 3) {
    return `${parts[1]}/${parts[2]}`;
  }
  return iso;
}

export function escapeWikiText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/([[\]{}|*_+~^!])/g, '\\$1')
    .replace(/--/g, '\\--')
    .replace(/(^|\s)-([^-\s](?:[^-\n]*[^-\s])?)-(?=\s|$|[.,;:!?])/g, '$1\\-$2\\-');
}

export function sanitizeWikiUrl(url) {
  return String(url || '')
    .trim()
    .replace(/[\r\n]+/g, '')
    .replace(/\|/g, '%7C')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D')
    .replace(/ /g, '%20');
}

// Which tasks an export shows, shared by the text / Wiki report and the CSV export.
export function createReportVisibility({ includeDone = true, filteredOnly = false, filter = null } = {}) {
  const hasFilter =
    filteredOnly &&
    filter &&
    ((filter.typeId !== null && filter.typeId !== undefined) ||
      Boolean(filter.status) ||
      (filter.ownerId !== null && filter.ownerId !== undefined));

  const leafMatchesFilter = (item) => {
    if (!hasFilter) return true;
    if (filter.typeId !== null && filter.typeId !== undefined && item.type_id !== filter.typeId) {
      return false;
    }
    if (filter.status && item.status !== filter.status) return false;
    if (filter.ownerId !== null && filter.ownerId !== undefined && item.owner_id !== filter.ownerId) {
      return false;
    }
    return true;
  };

  const leafVisible = (item) => {
    if (!includeDone && item.status === 'done') return false;
    return leafMatchesFilter(item);
  };

  const groupMatchesSelf = (g) => {
    if (!includeDone && g.status === 'done') return false;
    if (!hasFilter) return true;
    if (filter.typeId !== null && filter.typeId !== undefined) return false;
    if (filter.status && g.status !== filter.status) return false;
    if (filter.ownerId !== null && filter.ownerId !== undefined && g.owner_id !== filter.ownerId) {
      return false;
    }
    return true;
  };

  return { leafVisible, groupMatchesSelf };
}

export function buildReportText(
  board,
  { format = 'text', includeDone = true, includeCustom = true, filteredOnly = false, filter = null, t }
) {
  const holidaySet = makeCalendarSet(board.holidays, board.special_workdays, board.work_week);
  const userMap = new Map((board.users || []).map((u) => [u.id, u]));
  const tasks = board.tasks || [];
  const isWiki = format === 'wiki';

  const childrenByParent = new Map();
  for (const item of tasks) {
    if (item.parent_id) {
      if (!childrenByParent.has(item.parent_id)) {
        childrenByParent.set(item.parent_id, []);
      }
      childrenByParent.get(item.parent_id).push(item);
    }
  }

  const { leafVisible, groupMatchesSelf } = createReportVisibility({ includeDone, filteredOnly, filter });
  const formatOwner = (ownerId) => {
    const u = userMap.get(ownerId);
    const raw = u?.display_name || u?.username || '';
    return isWiki ? escapeWikiText(raw) : raw;
  };

  const formatSpanBracket = (item) => {
    const end = endIso(item.start_date, item.duration_days, holidaySet) || item.start_date;
    const sShort = formatShortDate(item.start_date);
    const eShort = formatShortDate(end);
    const inner = sShort === eShort ? sShort : `${sShort} - ${eShort}`;
    return isWiki ? `\\[${inner}\\]` : `[${inner}]`;
  };

  const formatTaskTitle = (item) => {
    const safeName = isWiki ? escapeWikiText(item.name) : item.name;
    return item.is_milestone ? `🚩 ${safeName}` : safeName;
  };

  const formatCustomFieldLines = (item, indentText) => {
    if (!includeCustom) return [];
    const out = [];
    for (const cf of item.custom_fields || []) {
      const val = (cf.value || '').trim();
      if (!val) continue;
      const lbl = (cf.label || cf.type || '').trim();
      if (isWiki && cf.type === 'url' && /^https?:\/\//i.test(val)) {
        out.push(`${indentText}- [${escapeWikiText(lbl || val)}|${sanitizeWikiUrl(val)}]`);
      } else {
        const safeLbl = isWiki ? escapeWikiText(lbl) : lbl;
        const safeVal = isWiki ? escapeWikiText(val) : val;
        out.push(`${indentText}- ${safeLbl ? `${safeLbl}: ` : ''}${safeVal}`);
      }
    }
    return out;
  };

  const groups = tasks
    .filter((x) => x.kind === 'group' && !x.parent_id)
    .sort((a, b) => a.row_index - b.row_index || a.start_date.localeCompare(b.start_date));

  const temps = tasks
    .filter((x) => x.kind !== 'group' && !x.parent_id)
    .sort((a, b) => a.row_index - b.row_index || a.start_date.localeCompare(b.start_date));

  const detailLines = [];
  const summaryPool = [];

  for (const g of groups) {
    const allKids = (childrenByParent.get(g.id) || []).sort(
      (a, b) => a.lane_index - b.lane_index || a.start_date.localeCompare(b.start_date)
    );
    const visKids = allKids.filter(leafVisible);
    const showGroup = visKids.length > 0 || groupMatchesSelf(g);
    if (!showGroup) continue;

    if (visKids.length > 0) {
      summaryPool.push(...visKids);
    } else {
      summaryPool.push(g);
    }

    const gSym = reportStatusSymbol(g.status);
    const gOwner = formatOwner(g.owner_id);
    const gSpan = formatSpanBracket(g);
    const trimmedGroupName = String(g.name || '').trim();
    const gTitle = isWiki
      ? trimmedGroupName
        ? `*${escapeWikiText(trimmedGroupName)}*`
        : ''
      : g.name;
    detailLines.push(`${gSym} ${gTitle}${GAP}${gSpan}${gOwner ? `${GAP}${gOwner}` : ''}`);
    detailLines.push(...formatCustomFieldLines(g, `${GAP}${GAP}`));

    for (const c of visKids) {
      const cSym = reportStatusSymbol(c.status);
      const cOwner = formatOwner(c.owner_id);
      const cSpan = formatSpanBracket(c);
      detailLines.push(
        `${GAP}┗ ${cSym} ${formatTaskTitle(c)}${GAP}${cSpan}${cOwner ? `${GAP}${cOwner}` : ''}`
      );
      detailLines.push(...formatCustomFieldLines(c, `${GAP}${GAP}${GAP}`));
    }
    detailLines.push('');
  }

  const visTemps = temps.filter(leafVisible);
  if (visTemps.length > 0) {
    summaryPool.push(...visTemps);
    if (detailLines.length > 0 && detailLines[detailLines.length - 1] !== '') {
      detailLines.push('');
    }
    detailLines.push(t('reportTempSection'));
    for (const item of visTemps) {
      const sym = reportStatusSymbol(item.status);
      const owner = formatOwner(item.owner_id);
      const span = formatSpanBracket(item);
      detailLines.push(
        `${GAP}┗ ${sym} ${formatTaskTitle(item)}${GAP}${span}${owner ? `${GAP}${owner}` : ''}`
      );
      detailLines.push(...formatCustomFieldLines(item, `${GAP}${GAP}${GAP}`));
    }
  }

  while (detailLines.length > 0 && detailLines[detailLines.length - 1] === '') {
    detailLines.pop();
  }

  const doneCnt = summaryPool.filter((x) => x.status === 'done').length;
  const progCnt = summaryPool.filter((x) => x.status === 'in_progress').length;
  const todoCnt = summaryPool.length - doneCnt - progCnt;

  const lines = [
    t('reportOverviewHeading'),
    t('reportOverallSummary', {
      done: doneCnt,
      inProgress: progCnt,
      todo: todoCnt,
    }),
    '',
    t('reportDetailHeading'),
    ...detailLines,
  ];
  return lines.join('\n');
}
