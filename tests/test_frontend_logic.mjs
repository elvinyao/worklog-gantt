import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// Load frontend modules/sources to reproduce concrete review findings before fixing.
const ganttSrc = fs.readFileSync(new URL('../frontend/js/ui/gantt.js', import.meta.url), 'utf8');
const modalsSrc = fs.readFileSync(new URL('../frontend/js/ui/modals.js', import.meta.url), 'utf8');
const cssSrc = fs.readFileSync(new URL('../frontend/styles/main.css', import.meta.url), 'utf8');

test('report.js formats Confluence Wiki with escaped brackets and non-collapsing ideographic spaces', async () => {
  const { buildReportText } = await import('../frontend/js/core/report.js');
  const board = {
    holidays: [],
    users: [{ id: 1, username: 'kang', display_name: 'Kang' }],
    tasks: [
      {
        id: 'g1',
        kind: 'group',
        parent_id: null,
        name: 'API*刷新 [v2]',
        owner_id: 1,
        status: 'in_progress',
        progress: 50,
        start_date: '2026-12-15',
        duration_days: 5,
        row_index: 0,
        lane_index: 0,
      },
      {
        id: 'c1',
        kind: 'task',
        parent_id: 'g1',
        name: 'RLS当日',
        type_id: 1,
        owner_id: 1,
        status: 'todo',
        progress: 0,
        is_milestone: true,
        start_date: '2026-12-21',
        duration_days: 1,
        row_index: 0,
        lane_index: 0,
      },
    ],
  };

  const tStub = (k, p) => {
    if (k === 'reportOverviewHeading') return '――概況――';
    if (k === 'reportDetailHeading') return '――詳細――';
    if (k === 'reportTempSection') return '【臨時タスク】';
    if (k === 'reportOverallSummary') {
      return `完了 ${p.done}\u3000/\u3000進行中 ${p.inProgress}\u3000/\u3000未着手 ${p.todo}`;
    }
    return k;
  };

  const wiki = buildReportText(board, {
    format: 'wiki',
    includeDone: true,
    includeCustom: false,
    filteredOnly: false,
    filter: null,
    t: tStub,
  });
  // Must NOT contain raw percentages
  assert.doesNotMatch(wiki, /\d+%/);
  // Confluence Wiki must escape [MM/DD] so it is not rendered as a red broken page link
  assert.match(wiki, /\\\[12\/21\\\]/);
  assert.match(wiki, /\\\[12\/15 - 12\/21\\\]/);
  // Must escape * and [] inside parent name
  assert.match(wiki, /API\\\*刷新 \\\[v2\\\]/);
  // Must use non-collapsing full-width space (\u3000) so Confluence preserves wider spacing
  assert.ok(wiki.includes('\u3000'), 'Expected full-width non-collapsing space in Confluence report');

  const plain = buildReportText(board, {
    format: 'text',
    includeDone: true,
    includeCustom: false,
    filteredOnly: false,
    filter: null,
    t: tStub,
  });
  assert.match(plain, /\[12\/21\]/);
  assert.doesNotMatch(plain, /\\\[12\/21\\\]/);
  assert.ok(plain.includes('\u3000'));
});

test('milestone pin stays centered on vertical guide line across all scales (day/week/month/quarter)', async () => {
  const { computeMilestoneGeometry } = await import('../frontend/js/core/gantt_helpers.js');

  for (const dayWidth of [1.4, 3.5, 10, 18, 28, 34, 38]) {
    const span = { startCol: 12, colSpan: 1 };
    const geo = computeMilestoneGeometry(span, dayWidth, 26, 1);
    const pinCenterX = geo.leftPx + geo.widthPx / 2;
    assert.ok(
      Math.abs(pinCenterX - geo.guideX) <= 1,
      `dayWidth=${dayWidth}: pinCenterX=${pinCenterX} drifted from guideX=${geo.guideX}`
    );
  }
});

test('dark task type bar at 50% progress selects dark readable text for left-aligned title', async () => {
  const { getTaskContrastTextColor } = await import('../frontend/js/core/gantt_helpers.js');
  assert.equal(getTaskContrastTextColor('#1d4ed8', 0), '#ffffff');
  assert.equal(getTaskContrastTextColor('#1d4ed8', 50), '#0f172a');
  assert.equal(getTaskContrastTextColor('#1d4ed8', 100), '#0f172a');
});

test('template editor preserves is_milestone on child rows', () => {
  const updateBlock = modalsSrc.slice(
    modalsSrc.indexOf('children: draft.children.map'),
    modalsSrc.indexOf('await api.updateTemplate')
  );
  assert.match(updateBlock, /is_milestone/);
});

test('setUiScale updates dayScaleWidth in all scales, clamps ltPanelWidth, and persists prefs', () => {
  const fnStart = ganttSrc.indexOf('setUiScale(scale) {');
  const fnEnd = ganttSrc.indexOf('setScale(nextScale) {', fnStart);
  const body = ganttSrc.slice(fnStart, fnEnd);
  assert.match(body, /onViewPrefsChange/);
  assert.match(body, /clamp\(/);
  // dayScaleWidth must be updated unconditionally (not gated inside `if (this.scale === 'day')`)
  const dayIfIdx = body.indexOf("if (this.scale === 'day')");
  const dsIdx = body.indexOf('this.dayScaleWidth = this.metrics.dayDefaultWidth');
  assert.ok(dsIdx !== -1 && (dayIfIdx === -1 || dsIdx < dayIfIdx));
});

test('milestone label does not hijack clicks and dead CSS variables are removed', () => {
  const labelBlock = cssSrc.slice(
    cssSrc.indexOf('.g-milestone-label {'),
    cssSrc.indexOf(':root[data-theme="dark"] .g-milestone-label')
  );
  assert.match(labelBlock, /pointer-events:\s*none/);
  assert.doesNotMatch(cssSrc, /--bar-bg-empty:/);
  assert.doesNotMatch(ganttSrc, /pin\.style\.setProperty\('--owner-color'/);
});
