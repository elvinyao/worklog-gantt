import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const cssSrc = fs.readFileSync(new URL('../frontend/styles/main.css', import.meta.url), 'utf8');

function makeTStub() {
  return (k, p) => {
    if (k === 'reportOverviewHeading') return '――概況――';
    if (k === 'reportDetailHeading') return '――詳細――';
    if (k === 'reportTempSection') return '【臨時タスク】';
    if (k === 'reportOverallSummary') {
      return `完了 ${p.done}\u3000/\u3000進行中 ${p.inProgress}\u3000/\u3000未着手 ${p.todo}`;
    }
    return k;
  };
}

test('report.js escapes full Confluence Wiki special chars, custom fields, and filters', async () => {
  const { buildReportText } = await import('../frontend/js/core/report.js');
  const board = {
    holidays: [],
    users: [
      { id: 1, username: 'kang', display_name: 'Kang' },
      { id: 2, username: 'alice', display_name: 'Alice' },
    ],
    tasks: [
      {
        id: 'g1',
        kind: 'group',
        parent_id: null,
        name: ' API*刷新 {id} [v2] user_auth ',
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
        custom_fields: [
          { label: 'Jira|Ticket', type: 'url', value: 'https://jira.local/browse/AUTH-1' },
          { label: 'Memo', type: 'text', value: 'check {env} + v1_2' },
        ],
      },
      {
        id: 'c2',
        kind: 'task',
        parent_id: 'g1',
        name: 'Done Task',
        type_id: 2,
        owner_id: 2,
        status: 'done',
        progress: 100,
        start_date: '2026-12-15',
        duration_days: 1,
        row_index: 0,
        lane_index: 1,
      },
    ],
  };

  const wiki = buildReportText(board, {
    format: 'wiki',
    includeDone: true,
    includeCustom: true,
    filteredOnly: false,
    filter: null,
    t: makeTStub(),
  });
  assert.doesNotMatch(wiki, /\d+%/);
  assert.match(wiki, /\\\[12\/21\\\]/);
  assert.match(wiki, /\\\[12\/15 - 12\/21\\\]/);
  // Trimmed bold parent title + escaped *, {}, [], _
  assert.match(wiki, /\*API\\\*刷新 \\\{id\\\} \\\[v2\\\] user\\_auth\*/);
  // Pipe inside custom URL label escaped so [label|url] stays valid
  assert.match(wiki, /\[Jira\\\|Ticket\|https:\/\/jira\.local\/browse\/AUTH-1\]/);
  // Macro braces, +, _ escaped in text custom fields
  assert.match(wiki, /check \\\{env\\\} \\\+ v1\\_2/);
  assert.ok(wiki.includes('\u3000'));

  // includeDone=false + filteredOnly=true excludes done/other-owner tasks cleanly
  const filtered = buildReportText(board, {
    format: 'text',
    includeDone: false,
    includeCustom: false,
    filteredOnly: true,
    filter: { ownerId: 1, status: null, typeId: null },
    t: makeTStub(),
  });
  assert.match(filtered, /🚩 RLS当日/);
  assert.doesNotMatch(filtered, /Done Task/);
  assert.doesNotMatch(filtered, /Jira\|Ticket/);
  assert.match(filtered, /\[12\/21\]/);
  assert.doesNotMatch(filtered, /\\\[12\/21\\\]/);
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

test('split-bar text style keeps dark custom task types legible at 0%, 50%, and 100%', async () => {
  const { getTaskBarTextStyle } = await import('../frontend/js/core/gantt_helpers.js');

  // Dark navy custom color: 0% -> white + dark fill; 50% -> white + split-dark halo (NOT illegible black-on-navy!); 100% -> dark slate
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 0), {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: false,
  });
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 50), {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: true,
  });
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 100), {
    color: '#0f172a',
    isDarkFill: false,
    isSplitDark: false,
  });

  // Pastel default colors stay crisp dark slate throughout
  assert.deepEqual(getTaskBarTextStyle('#7fcf9b', 50), {
    color: '#0f172a',
    isDarkFill: false,
    isSplitDark: false,
  });
});

test('resolveViewPrefs upgrades legacy 28px default on standard/large while preserving manual zoom', async () => {
  const { UI_SCALE_METRICS, resolveViewPrefs, computeUiScaleTransition } = await import(
    '../frontend/js/core/gantt_helpers.js'
  );

  // Legacy saved prefs (no dayWidthCustomized flag) with old compact default 28px -> upgrades to standard 34px!
  const upgraded = resolveViewPrefs({ scale: 'day', dayWidth: 28 }, 'standard');
  assert.equal(upgraded.dayScaleWidth, UI_SCALE_METRICS.standard.dayDefaultWidth);
  assert.equal(upgraded.dayWidthCustomized, false);

  // Legacy saved prefs on compact stays 28px
  const compact = resolveViewPrefs({ scale: 'day', dayWidth: 28 }, 'compact');
  assert.equal(compact.dayScaleWidth, 28);

  // Legacy custom zoomed dayWidth (e.g. 54px) is preserved!
  const legacyCustom = resolveViewPrefs({ scale: 'day', dayWidth: 54 }, 'standard');
  assert.equal(legacyCustom.dayScaleWidth, 54);
  assert.equal(legacyCustom.dayWidthCustomized, true);

  // Explicit dayWidthCustomized=false follows active scale default
  const autoLarge = resolveViewPrefs(
    { scale: 'day', dayWidth: 34, dayWidthCustomized: false },
    'large'
  );
  assert.equal(autoLarge.dayScaleWidth, UI_SCALE_METRICS.large.dayDefaultWidth);

  // Switching UI scale while in `week` view updates dayScaleWidth, resets dayWidthCustomized, and clamps narrow panel
  const transition = computeUiScaleTransition({
    nextScale: 'large',
    currentTimelineScale: 'week',
    hasSavedColWidths: false,
    maxPanelWidth: 320,
  });
  assert.equal(transition.dayScaleWidth, UI_SCALE_METRICS.large.dayDefaultWidth);
  assert.equal(transition.dayWidthCustomized, false);
  assert.equal(transition.ltPanelWidth, 320); // clamped from 409 down to maxPanelWidth=320
});

test('buildTemplatePayload preserves is_milestone, reminders, and custom_fields on child rows', async () => {
  const { buildTemplatePayload } = await import('../frontend/js/core/template_helpers.js');

  const payload = buildTemplatePayload(
    {
      name: '  RLS Template  ',
      groupName: ' RLS Group ',
      groupDurationDays: '10',
      defaultOwnerId: '2',
      note: 'release notes',
    },
    [
      {
        name: ' RLS当日 ',
        type_id: 1,
        owner_id: 2,
        offset_working_days: 9,
        duration_days: 1,
        lane_index: 0,
        is_milestone: true,
        note: 'go live',
        reminder_enabled: false,
        reminder_note: 'notify #ops',
        custom_fields: [{ label: 'Jira', type: 'url', value: 'https://jira.local/1' }],
      },
    ]
  );

  assert.equal(payload.name, 'RLS Template');
  assert.equal(payload.group_name, 'RLS Group');
  assert.equal(payload.group_duration_days, 10);
  assert.equal(payload.default_owner_id, 2);
  assert.equal(payload.children.length, 1);
  assert.deepEqual(payload.children[0], {
    name: 'RLS当日',
    type_id: 1,
    owner_id: 2,
    offset_working_days: 9,
    duration_days: 1,
    lane_index: 0,
    is_milestone: true,
    note: 'go live',
    reminder_enabled: false,
    reminder_note: 'notify #ops',
    custom_fields: [{ label: 'Jira', type: 'url', value: 'https://jira.local/1' }],
  });
});

test('milestone CSS layers sit below regular bars while keeping label clickable and clear of multi-day resize handle', () => {
  // Regular .g-bar base z-index (12) > .g-bar.g-milestone base z-index (11)
  const barZ = Number(cssSrc.match(/\.g-bar\s*\{[^}]*z-index:\s*(\d+)/)?.[1]);
  const msZ = Number(cssSrc.match(/\.g-bar\.g-milestone\s*\{[^}]*z-index:\s*(\d+)/)?.[1]);
  assert.ok(barZ > msZ, `Expected .g-bar z-index (${barZ}) > .g-bar.g-milestone z-index (${msZ})`);

  // Label remains clickable over empty grid space
  const labelRule = cssSrc.match(/\.g-milestone-label\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(labelRule, /pointer-events:\s*auto/);

  // Multi-day milestone positions label outside the dashed span band & right resize handle
  assert.match(
    cssSrc,
    /\.g-bar\.g-milestone\.has-span-band\s+\.g-milestone-label\s*\{[^}]*left:\s*calc\(100%\s*\+/
  );
  assert.doesNotMatch(cssSrc, /--bar-bg-empty:/);
});
