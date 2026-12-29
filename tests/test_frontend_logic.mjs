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

test('split-bar text style keeps dark custom task types legible across 0%, 25%, 60%, 100%, and 3-digit hex', async () => {
  const { getTaskBarTextStyle } = await import('../frontend/js/core/gantt_helpers.js');

  // Dark navy custom color:
  // - 0% -> white + dark fill
  // - 25% -> white + split-dark halo (majority of bar is still dark)
  // - 60% -> dark slate + split-light halo (title over lightened left half is WCAG-legible)
  // - 100% -> dark slate, no split halo
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 0), {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: false,
    isSplitLight: false,
  });
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 25), {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: true,
    isSplitLight: false,
  });
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 60), {
    color: '#0f172a',
    isDarkFill: false,
    isSplitDark: false,
    isSplitLight: true,
  });
  assert.deepEqual(getTaskBarTextStyle('#1d4ed8', 100), {
    color: '#0f172a',
    isDarkFill: false,
    isSplitDark: false,
    isSplitLight: false,
  });

  // 3-digit dark hex (#036 -> #003366) is normalized cleanly
  assert.deepEqual(getTaskBarTextStyle('#036', 0), {
    color: '#ffffff',
    isDarkFill: true,
    isSplitDark: false,
    isSplitLight: false,
  });

  // Pastel default colors stay crisp dark slate throughout
  assert.deepEqual(getTaskBarTextStyle('#7fcf9b', 50), {
    color: '#0f172a',
    isDarkFill: false,
    isSplitDark: false,
    isSplitLight: false,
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
  // Layers are design tokens: resolve each rule's `z-index: var(--z-*)` to the token's numeric value.
  const resolveZ = (ruleRe) => {
    const token = cssSrc.match(ruleRe)?.[1];
    assert.ok(token, `Expected a --z-* layer token for ${ruleRe}`);
    return Number(cssSrc.match(new RegExp(`${token}:\\s*(\\d+)`))?.[1]);
  };
  // Regular .g-bar base layer (--z-bar) > .g-bar.g-milestone base layer (--z-milestone)
  const barZ = resolveZ(/\.g-bar\s*\{[^}]*z-index:\s*var\((--z-[\w-]+)\)/);
  const msZ = resolveZ(/\.g-bar\.g-milestone\s*\{[^}]*z-index:\s*var\((--z-[\w-]+)\)/);
  assert.ok(barZ > msZ, `Expected .g-bar z-index (${barZ}) > .g-bar.g-milestone z-index (${msZ})`);
  // Selected / hovered / dragging layers must keep stacking above the resting bar.
  const layer = (name) => Number(cssSrc.match(new RegExp(`--z-${name}:\\s*(\\d+)`))?.[1]);
  const order = [
    'milestone', 'bar', 'group-collapsed', 'milestone-selected', 'bar-hover', 'bar-selected',
    'bar-handle', 'bar-flash', 'today-line', 'drag', 'popover', 'modal', 'modal-top', 'popover-top', 'toast',
  ];
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(layer(order[i]) > layer(order[i - 1]), `--z-${order[i]} must sit above --z-${order[i - 1]}`);
  }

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

test('resolveVerticalDropTarget supports inserting before row 0, between rows, and inside child lanes', async () => {
  const { resolveTopVerticalDrop, resolveChildVerticalDrop } = await import(
    '../frontend/js/core/gantt_helpers.js'
  );

  const realRows = [
    { rowIndex: 0, y: 0, height: 132, hasExpandedGroup: true },
    { rowIndex: 1, y: 132, height: 44, hasExpandedGroup: false },
    { rowIndex: 2, y: 176, height: 44, hasExpandedGroup: false },
  ];

  // Dragging near/above top of row 0 -> insert at index 0 (#1!)
  const topHit = resolveTopVerticalDrop(realRows, 5);
  assert.equal(topHit.insert, true);
  assert.equal(topHit.insertIndex, 0);
  assert.ok(topHit.lineY >= 2, 'Top insertion line must stay visible (not clipped at y=0)');

  // Dragging into middle of row 1 -> merge onto row 1, with automatic insert fallback
  const midHit = resolveTopVerticalDrop(realRows, 154);
  assert.equal(midHit.insert, false);
  assert.equal(midHit.rowIndex, 1);
  assert.equal(typeof midHit.fallbackInsertIndex, 'number');

  // Dragging near bottom of row 1 -> insert between row 1 and row 2 (index 2)
  const betweenHit = resolveTopVerticalDrop(realRows, 173);
  assert.equal(betweenHit.insert, true);
  assert.equal(betweenHit.insertIndex, 2);

  // Dragging below last row -> insert at end (index 3)
  const bottomHit = resolveTopVerticalDrop(realRows, 230);
  assert.equal(bottomHit.insert, true);
  assert.equal(bottomHit.insertIndex, 3);

  // Child lanes: top of lane 0 -> insert at lane 0 (#1 inside parent!)
  const childTop = resolveChildVerticalDrop({ lanesTopY: 42, laneH: 40, lanesCount: 2, relY: 45 });
  assert.equal(childTop.insert, true);
  assert.equal(childTop.insertIndex, 0);

  // Child lanes: bottom below lane 1 -> insert at lane 2
  const childBottom = resolveChildVerticalDrop({ lanesTopY: 42, laneH: 40, lanesCount: 2, relY: 130 });
  assert.equal(childBottom.insert, true);
  assert.equal(childBottom.insertIndex, 2);
});

test('applyDragPreview with insert=true promotes overlapping temp/child to first and splits merged rows', async () => {
  const { applyDragPreview, parseIsoDay } = await import('../frontend/js/core/calendar.js');
  const hset = new Set();

  const tasks = [
    {
      id: 'g0',
      kind: 'group',
      parent_id: null,
      start_date: '2026-12-14',
      duration_days: 8,
      row_index: 0,
      lane_index: 0,
      lanes: 2,
    },
    {
      id: 'c0',
      kind: 'task',
      parent_id: 'g0',
      start_date: '2026-12-14',
      duration_days: 3,
      row_index: 0,
      lane_index: 0,
    },
    {
      id: 'c1',
      kind: 'task',
      parent_id: 'g0',
      start_date: '2026-12-14',
      duration_days: 3,
      row_index: 0,
      lane_index: 1,
    },
    {
      id: 't_new',
      kind: 'task',
      parent_id: null,
      start_date: '2026-12-15',
      duration_days: 2,
      row_index: 1,
      lane_index: 0,
    },
  ];

  // 1) Promote overlapping temp task t_new to row 0 (#1!)
  const rTop = applyDragPreview(tasks, hset, {
    taskId: 't_new',
    mode: 'move',
    startDay: parseIsoDay('2026-12-15'),
    durationDays: 2,
    rowIndex: 0,
    insert: true,
  });
  assert.equal(rTop.ok, true);
  assert.equal(rTop.movePayload.insert, true);
  assert.equal(rTop.movePayload.row_index, 0);
  const byId1 = new Map(rTop.tasks.map((x) => [x.id, x]));
  assert.equal(byId1.get('t_new').row_index, 0);
  assert.equal(byId1.get('g0').row_index, 1);

  // 2) Promote overlapping child c1 to lane 0 (#1 inside g0!)
  const rChild = applyDragPreview(tasks, hset, {
    taskId: 'c1',
    mode: 'move',
    startDay: parseIsoDay('2026-12-14'),
    durationDays: 3,
    laneIndex: 0,
    insert: true,
  });
  assert.equal(rChild.ok, true);
  assert.equal(rChild.movePayload.insert, true);
  assert.equal(rChild.movePayload.lane_index, 0);
  const byId2 = new Map(rChild.tasks.map((x) => [x.id, x]));
  assert.equal(byId2.get('c1').lane_index, 0);
  assert.equal(byId2.get('c0').lane_index, 1);

  // 3) Split a merged row (tA + tB both row 0) by inserting tB at row 0!
  const merged = [
    { id: 'tA', kind: 'task', parent_id: null, start_date: '2026-12-14', duration_days: 2, row_index: 0, lane_index: 0 },
    { id: 'tB', kind: 'task', parent_id: null, start_date: '2026-12-18', duration_days: 2, row_index: 0, lane_index: 0 },
  ];
  const rSplit = applyDragPreview(merged, hset, {
    taskId: 'tB',
    mode: 'move',
    startDay: parseIsoDay('2026-12-18'),
    durationDays: 2,
    rowIndex: 0,
    insert: true,
  });
  assert.equal(rSplit.ok, true);
  const byId3 = new Map(rSplit.tasks.map((x) => [x.id, x]));
  assert.equal(byId3.get('tB').row_index, 0);
  assert.equal(byId3.get('tA').row_index, 1);
});

test('day offset scroll shows 2 past weeks normally and keeps Today on-screen when zoomed or showing weekends', async () => {
  const { DEFAULT_PAST_DAYS, computeDayOffsetScrollLeft } = await import(
    '../frontend/js/core/gantt_helpers.js'
  );
  assert.equal(DEFAULT_PAST_DAYS, 14);

  // Normal day scale (34px, 10 working days before Today, 960px viewport): full 2 weeks fit cleanly
  const normalLeft = computeDayOffsetScrollLeft({
    todayCol: 30,
    anchorCol: 20,
    dayWidth: 34,
    viewportWidth: 960,
  });
  assert.equal(normalLeft, 20 * 34);
  const normalTodayX = 30 * 34 + 17 - normalLeft;
  assert.ok(normalTodayX > 0 && normalTodayX < 960 * 0.65);

  // Max zoom (84px, 10 working days before Today, 800px viewport): idealLeft would push Today
  // off-screen (840px > 800px); helper clamps scrollLeft so Today remains at <= 65% of viewport!
  const zoomedLeft = computeDayOffsetScrollLeft({
    todayCol: 30,
    anchorCol: 20,
    dayWidth: 84,
    viewportWidth: 800,
  });
  assert.ok(zoomedLeft > 20 * 84);
  const zoomedTodayX = 30 * 84 + 42 - zoomedLeft;
  assert.ok(zoomedTodayX <= Math.ceil(800 * 0.65) + 1 && zoomedTodayX > 0);

  // Weekends visible (14 cols before Today, 66px width, 860px viewport): Today stays visible!
  const wkndLeft = computeDayOffsetScrollLeft({
    todayCol: 40,
    anchorCol: 26,
    dayWidth: 66,
    viewportWidth: 860,
  });
  const wkndTodayX = 40 * 66 + 33 - wkndLeft;
  assert.ok(wkndTodayX <= Math.ceil(860 * 0.65) + 1 && wkndTodayX > 0);
});

test('left reorder activation and vertical move intent prevent accidental horizontal-jitter splits', async () => {
  const {
    resolveTopVerticalDrop,
    resolveVerticalMoveIntent,
    shouldActivateLeftReorderDrag,
  } = await import('../frontend/js/core/gantt_helpers.js');

  // 5px horizontal jitter on a merged item in #LT MUST NOT activate split drag!
  assert.equal(shouldActivateLeftReorderDrag({ dx: 6, dy: 0, splitSingleItem: true }), false);
  assert.equal(shouldActivateLeftReorderDrag({ dx: 10, dy: 8, splitSingleItem: true }), false);
  assert.equal(shouldActivateLeftReorderDrag({ dx: 5, dy: 2, splitSingleItem: false }), false);
  // Deliberate vertical pull DOES activate
  assert.equal(shouldActivateLeftReorderDrag({ dx: 2, dy: 14, splitSingleItem: true }), true);
  assert.equal(shouldActivateLeftReorderDrag({ dx: 1, dy: -8, splitSingleItem: false }), true);

  // Expanded group at Row 0 (height 160, firstEdge 28) sharing row with a temp task (peerCount=2):
  // dragging horizontally (dx=+80, dy=+12 -> relY=24 inside firstEdge) MUST NOT split!
  const rows = [
    { rowIndex: 0, y: 0, height: 160, hasExpandedGroup: true },
    { rowIndex: 1, y: 160, height: 44, hasExpandedGroup: false },
  ];
  const dropEdge = resolveTopVerticalDrop(rows, 24);
  assert.equal(dropEdge.insert, true);
  const horizIntent = resolveVerticalMoveIntent({
    drop: dropEdge,
    ownIndex: 0,
    peerCount: 2,
    dx: 80,
    dy: 12,
  });
  assert.equal(horizIntent.insert, false);
  assert.equal(horizIntent.targetIndex, 0);

  // Sole task on Row 0 dragged vertically onto its own top edge -> stays insert=false (no bogus insert!)
  const soleIntent = resolveVerticalMoveIntent({
    drop: dropEdge,
    ownIndex: 0,
    peerCount: 1,
    dx: 0,
    dy: -20,
  });
  assert.equal(soleIntent.insert, false);
  assert.equal(soleIntent.targetIndex, 0);

  // Merged task on Row 0 deliberately pulled vertically upward (dy=-18, dx=3) -> splits cleanly!
  const splitIntent = resolveVerticalMoveIntent({
    drop: dropEdge,
    ownIndex: 0,
    peerCount: 2,
    dx: 3,
    dy: -18,
  });
  assert.equal(splitIntent.insert, true);
  assert.equal(splitIntent.targetIndex, 0);
});

test('buildInsertDragPreviewTasks previews horizontal date shift even when overlapping old row mate', async () => {
  const { buildInsertDragPreviewTasks, parseIsoDay } = await import(
    '../frontend/js/core/calendar.js'
  );
  const hset = new Set();
  const merged = [
    { id: 'tA', kind: 'task', parent_id: null, start_date: '2026-12-14', duration_days: 3, row_index: 0, lane_index: 0 },
    { id: 'tB', kind: 'task', parent_id: null, start_date: '2026-12-18', duration_days: 2, row_index: 0, lane_index: 0 },
  ];

  // Dragging tB left+up onto 2026-12-14 (overlapping tA) keeps row_index steady while showing 2026-12-14!
  const preview = buildInsertDragPreviewTasks(merged, hset, {
    taskId: 'tB',
    startDay: parseIsoDay('2026-12-14'),
    durationDays: 2,
  });
  const byId = new Map(preview.map((t) => [t.id, t]));
  assert.equal(byId.get('tB').start_date, '2026-12-14');
  assert.equal(byId.get('tB').row_index, 0);
  assert.equal(byId.get('tA').start_date, '2026-12-14');
});

test('report.js escapes Wiki strikethrough/macros and sanitizes URL brackets while keeping Jira keys clean', async () => {
  const { escapeWikiText, sanitizeWikiUrl, buildReportText } = await import(
    '../frontend/js/core/report.js'
  );
  assert.equal(escapeWikiText('AUTH-102'), 'AUTH-102');
  assert.equal(escapeWikiText('API -old- !alert! --sep'), 'API \\-old\\- \\!alert\\! \\--sep');
  assert.equal(
    sanitizeWikiUrl('https://wiki.local/page?a=1|2[3] 4\n'),
    'https://wiki.local/page?a=1%7C2%5B3%5D%204'
  );

  const wiki = buildReportText(
    {
      holidays: [],
      users: [{ id: 1, display_name: 'Kang' }],
      tasks: [
        {
          id: 't1',
          kind: 'task',
          parent_id: null,
          name: 'Fix -legacy- !img! AUTH-102',
          status: 'in_progress',
          owner_id: 1,
          start_date: '2026-12-21',
          duration_days: 1,
          row_index: 0,
          lane_index: 0,
          custom_fields: [
            { type: 'url', label: 'Spec', value: 'https://wiki.local/a|b[1]' },
          ],
        },
      ],
    },
    { format: 'wiki', includeDone: true, includeCustom: true, t: makeTStub() }
  );
  assert.match(wiki, /Fix \\-legacy\\- \\!img\\! AUTH-102/);
  assert.match(wiki, /\[Spec\|https:\/\/wiki\.local\/a%7Cb%5B1%5D\]/);
});

test('computeNextZoomWidth avoids boundary inversion when dayWidth is below first zoom step', async () => {
  const { computeNextZoomWidth, MIN_DAY_WIDTH, MAX_DAY_WIDTH } = await import(
    '../frontend/js/core/gantt_helpers.js'
  );
  // Previously at 16px (reached via Ctrl+wheel), zoom(-1) fell back to ZOOM_STEPS[0] (18px) and zoomed IN!
  assert.equal(computeNextZoomWidth(16, -1), MIN_DAY_WIDTH);
  assert.equal(computeNextZoomWidth(18, -1), MIN_DAY_WIDTH);
  assert.equal(computeNextZoomWidth(16, 1), 18);
  assert.equal(computeNextZoomWidth(18, 1), 22);
  assert.equal(computeNextZoomWidth(30, -1), 26);
  assert.equal(computeNextZoomWidth(30, 1), 36);
  assert.equal(computeNextZoomWidth(MAX_DAY_WIDTH, 1), MAX_DAY_WIDTH);
});

test('api.js preserves currentBoardRev on 409 BOARD_CONFLICT and maps 413/429 error codes', async () => {
  const { api, ApiError, getBoardRev, setBoardRev } = await import(
    '../frontend/js/core/api.js'
  );
  const origFetch = globalThis.fetch;
  try {
    setBoardRev(5);
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          error_code: 'BOARD_CONFLICT',
          detail: 'Board has been modified',
          board_rev: 9,
          tasks: [],
        }),
        { status: 409, headers: { 'content-type': 'application/json' } }
      );

    await assert.rejects(
      () => api.updateTask('t1', { name: 'Stale Edit' }),
      (err) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 409);
        assert.equal(err.error_code, 'BOARD_CONFLICT');
        assert.equal(err.data.board_rev, 9);
        return true;
      }
    );
    // Must NOT silently advance to rev 9 before the UI reloads fresh board data
    assert.equal(getBoardRev(), 5);

    // Non-JSON 413 and 429 fallback mapping
    globalThis.fetch = async () => new Response('Too Large', { status: 413 });
    await assert.rejects(
      () => api.getBoard(),
      (err) => err instanceof ApiError && err.error_code === 'PAYLOAD_TOO_LARGE'
    );

    globalThis.fetch = async () => new Response('Too Many Requests', { status: 429 });
    await assert.rejects(
      () => api.login('admin', 'wrong'),
      (err) => err instanceof ApiError && err.error_code === 'RATE_LIMITED'
    );
  } finally {
    globalThis.fetch = origFetch;
    setBoardRev(null);
  }
});

test('CSV export lists groups with their children, honours filters and guards spreadsheet formulas', async () => {
  const { buildTasksCsv, csvCell, TASK_CSV_COLUMNS } = await import('../frontend/js/core/csv.js');
  const { computePrintShellHeight } = await import('../frontend/js/core/gantt_helpers.js');

  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('two\nlines'), '"two\nlines"');
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvCell('-5 days'), "'-5 days");
  assert.equal(csvCell('@handle'), "'@handle");
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(0), '0');

  const board = {
    holidays: [],
    special_workdays: [],
    users: [{ id: 1, username: 'kang', display_name: 'Kang' }],
    task_types: [{ id: 7, name: 'コード', names: { en: 'Coding' } }],
    tasks: [
      // 2027-06-07 is a Monday
      { id: 't', kind: 'task', parent_id: null, name: 'Loose', type_id: 7, owner_id: 1, status: 'todo', progress: 0, start_date: '2027-06-10', duration_days: 2, row_index: 1, lane_index: 0, is_milestone: true, note: 'a "quoted", note' },
      { id: 'g', kind: 'group', parent_id: null, name: 'Launch', type_id: null, owner_id: 1, status: 'in_progress', progress: 50, start_date: '2027-06-07', duration_days: 5, row_index: 0, lane_index: 0, note: '' },
      { id: 'c2', kind: 'task', parent_id: 'g', name: 'Second', type_id: 7, owner_id: 1, status: 'todo', progress: 0, start_date: '2027-06-09', duration_days: 1, row_index: 0, lane_index: 1, note: '' },
      { id: 'c1', kind: 'task', parent_id: 'g', name: 'First', type_id: 7, owner_id: 99, status: 'done', progress: 100, start_date: '2027-06-07', duration_days: 2, row_index: 0, lane_index: 0, note: '' },
    ],
  };

  const lines = buildTasksCsv(board).split('\r\n');
  assert.equal(lines[0], TASK_CSV_COLUMNS.join(','));
  assert.deepEqual(lines.slice(1), [
    'group,,Launch,,kang,in_progress,50,2027-06-07,2027-06-11,5,0,',
    'task,Launch,First,コード,,done,100,2027-06-07,2027-06-08,2,0,',
    'task,Launch,Second,コード,kang,todo,0,2027-06-09,2027-06-09,1,0,',
    // end date skips the weekend: Thu 10 + Fri 11
    'task,,Loose,コード,kang,todo,0,2027-06-10,2027-06-11,2,1,"a ""quoted"", note"',
    '',
  ]);

  // "Include done" off drops finished tasks; the group stays because a child is still open.
  const open = buildTasksCsv(board, { includeDone: false });
  assert.ok(!open.includes('First') && open.includes('Launch') && open.includes('Second'));
  // A status filter that no child and not the group matches drops the group as well.
  const doneOnly = buildTasksCsv(board, { filteredOnly: true, filter: { status: 'done' } }).split('\r\n');
  assert.deepEqual(doneOnly.slice(1, -1).map((l) => l.split(',')[2]), ['Launch', 'First']);
  assert.equal(buildTasksCsv({ tasks: [] }), `${TASK_CSV_COLUMNS.join(',')}\r\n`);

  // Print layout: the shell grows by what the chart viewport hides, and never shrinks.
  assert.equal(computePrintShellHeight(800, 500, 1400), 1700);
  assert.equal(computePrintShellHeight(800, 500, 300), 800);
  assert.equal(computePrintShellHeight(undefined, undefined, 250), 250);
});

test('a configured working week decides which weekdays are worked, hidden and counted', async () => {
  const { buildVisibleDays, endIso, isWeekend, isWorkingDay, makeCalendarSet, normalizeWorkWeek, parseIsoDay } =
    await import('../frontend/js/core/calendar.js');

  // default: Monday to Friday (2026-12-26 is a Saturday)
  const std = makeCalendarSet([], []);
  assert.equal(isWorkingDay(parseIsoDay('2026-12-25'), std), true);
  assert.equal(isWorkingDay(parseIsoDay('2026-12-26'), std), false);
  assert.equal(isWeekend(parseIsoDay('2026-12-26')), true, 'no calendar given: Saturday and Sunday');

  // Sunday to Thursday week: Friday and Saturday are off, Sunday is worked
  const sunThu = makeCalendarSet(['2026-12-28'], ['2026-12-26'], [6, 0, 1, 2, 3]);
  assert.equal(isWorkingDay(parseIsoDay('2026-12-25'), sunThu), false, 'Friday is off');
  assert.equal(isWorkingDay(parseIsoDay('2026-12-27'), sunThu), true, 'Sunday is worked');
  assert.equal(isWorkingDay(parseIsoDay('2026-12-28'), sunThu), false, 'a holiday still wins');
  assert.equal(isWorkingDay(parseIsoDay('2026-12-26'), sunThu), true, 'a special workday still wins');
  // 3 working days from Thu 24: Thu 24, Sat 26 (special), Sun 27
  assert.equal(endIso('2026-12-24', 3, sunThu), '2026-12-27');

  // "hide weekends" hides the weekdays that are not worked
  const vis = buildVisibleDays(parseIsoDay('2026-12-24'), parseIsoDay('2026-12-27'), {
    hideWeekends: true,
    hideHolidays: false,
    holidaySet: sunThu,
  }).map((d) => d.iso);
  assert.deepEqual(vis, ['2026-12-24', '2026-12-26', '2026-12-27']);

  assert.deepEqual(normalizeWorkWeek([3, 3, 0, 9, '1']), [0, 3]);
  assert.deepEqual(normalizeWorkWeek([]), [0, 1, 2, 3, 4]);
  assert.deepEqual(normalizeWorkWeek(null), [0, 1, 2, 3, 4]);
});

test('makeCalendarSet supports special workdays overriding weekends and holidays in scheduling, visibility, and reports', async () => {
  const {
    buildVisibleDays,
    endIso,
    isHoliday,
    isSpecialWorkday,
    isWorkingDay,
    makeCalendarSet,
    parseIsoDay,
  } = await import('../frontend/js/core/calendar.js');
  const { buildReportText } = await import('../frontend/js/core/report.js');

  // 2026-12-26 = Saturday (special workday), 2026-12-27 = Sunday (weekend),
  // 2026-12-29 = Company holiday, 2027-01-01 = Statutory holiday overridden as special workday
  const cal = makeCalendarSet(['2026-12-29', '2027-01-01'], ['2026-12-26', '2027-01-01']);

  assert.equal(isSpecialWorkday(parseIsoDay('2026-12-26'), cal), true);
  assert.equal(isWorkingDay(parseIsoDay('2026-12-26'), cal), true);
  assert.equal(isWorkingDay(parseIsoDay('2026-12-27'), cal), false);
  assert.equal(isHoliday(parseIsoDay('2026-12-29'), cal), true);
  assert.equal(isWorkingDay(parseIsoDay('2026-12-29'), cal), false);
  assert.equal(isHoliday(parseIsoDay('2027-01-01'), cal), false);
  assert.equal(isWorkingDay(parseIsoDay('2027-01-01'), cal), true);

  // 3 working days starting Thu 2026-12-24 -> Thu 24, Fri 25, Sat 26 (special workday!)
  assert.equal(endIso('2026-12-24', 3, cal), '2026-12-26');

  // Even when BOTH hideWeekends and hideHolidays are true, special workdays remain visible!
  const vis = buildVisibleDays(parseIsoDay('2026-12-24'), parseIsoDay('2027-01-02'), {
    hideWeekends: true,
    hideHolidays: true,
    holidaySet: cal,
  });
  const visIsos = vis.map((d) => d.iso);
  assert.ok(visIsos.includes('2026-12-26'), 'Special workday Saturday must stay visible');
  assert.ok(!visIsos.includes('2026-12-27'), 'Regular Sunday must be hidden');
  assert.ok(!visIsos.includes('2026-12-29'), 'Company holiday must be hidden');
  assert.ok(visIsos.includes('2027-01-01'), 'Special workday overriding holiday must stay visible');
  assert.equal(vis.find((d) => d.iso === '2026-12-26').isSpecialWorkday, true);
  assert.equal(vis.find((d) => d.iso === '2026-12-26').isOff, false);

  // Report builder uses special_workdays for end date calculation
  const report = buildReportText(
    {
      holidays: ['2026-12-29'],
      special_workdays: ['2026-12-26'],
      users: [{ id: 1, display_name: 'Kang' }],
      tasks: [
        {
          id: 't1',
          kind: 'task',
          parent_id: null,
          name: '年末リリース',
          status: 'in_progress',
          owner_id: 1,
          start_date: '2026-12-24',
          duration_days: 3,
          row_index: 0,
          lane_index: 0,
        },
      ],
    },
    { format: 'text', includeDone: true, includeCustom: false, t: makeTStub() }
  );
  assert.match(report, /\[12\/24 - 12\/26\]/);
});

test('resolveTrapFocusIndex keeps Tab and Shift+Tab inside the open modal', async () => {
  const { resolveTrapFocusIndex, TRAP_BLOCK, TRAP_NATIVE } = await import('../frontend/js/core/focus_trap.js');

  // Focus is behind the overlay (e.g. on the header button that opened the modal): pull it inside.
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: -1, shiftKey: false }), 0);
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: -1, shiftKey: true }), 4);

  // Wrap at both ends instead of escaping to the page.
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: 4, shiftKey: false }), 0);
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: 0, shiftKey: true }), 4);

  // In the middle the browser's own tab order applies.
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: 2, shiftKey: false }), TRAP_NATIVE);
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: 4, shiftKey: true }), TRAP_NATIVE);
  assert.equal(resolveTrapFocusIndex({ count: 5, activeIndex: 0, shiftKey: false }), TRAP_NATIVE);

  // A single control keeps focus; a modal with nothing focusable swallows Tab entirely.
  assert.equal(resolveTrapFocusIndex({ count: 1, activeIndex: 0, shiftKey: false }), 0);
  assert.equal(resolveTrapFocusIndex({ count: 1, activeIndex: 0, shiftKey: true }), 0);
  assert.equal(resolveTrapFocusIndex({ count: 0, activeIndex: -1, shiftKey: false }), TRAP_BLOCK);

  // Stale or malformed indexes are treated as "outside".
  assert.equal(resolveTrapFocusIndex({ count: 3, activeIndex: 7, shiftKey: false }), 0);
  assert.equal(resolveTrapFocusIndex({ count: 3, activeIndex: undefined, shiftKey: true }), 2);
});

test('legend filter: "my open tasks" matches own unfinished work and toggles without losing other dimensions', async () => {
  const {
    isMyOpenTasksFilter,
    normalizeLegendFilter,
    taskMatchesLegendFilter,
    toggleMyOpenTasksFilter,
  } = await import('../frontend/js/core/gantt_helpers.js');

  const mine = toggleMyOpenTasksFilter(null, 7);
  assert.deepEqual(mine, { typeId: null, status: null, ownerId: 7, openOnly: true, query: '' });
  assert.equal(isMyOpenTasksFilter(mine, 7), true);
  assert.equal(isMyOpenTasksFilter(mine, 8), false);
  assert.equal(isMyOpenTasksFilter({ ownerId: 7 }, 7), false, 'owner chip alone is not "my open tasks"');

  const leaf = (over) => ({ kind: 'task', type_id: 1, status: 'todo', owner_id: 7, ...over });
  assert.equal(taskMatchesLegendFilter(leaf({}), [], mine), true);
  assert.equal(taskMatchesLegendFilter(leaf({ status: 'in_progress' }), [], mine), true);
  assert.equal(taskMatchesLegendFilter(leaf({ status: 'done' }), [], mine), false);
  assert.equal(taskMatchesLegendFilter(leaf({ owner_id: 8 }), [], mine), false);

  // A group matches through any matching child, or through its own owner/status when no type filter is set.
  const group = { kind: 'group', type_id: null, status: 'in_progress', owner_id: 1 };
  assert.equal(taskMatchesLegendFilter(group, [leaf({ owner_id: 8 }), leaf({})], mine), true);
  assert.equal(taskMatchesLegendFilter(group, [leaf({ status: 'done' })], mine), false);
  assert.equal(taskMatchesLegendFilter({ ...group, owner_id: 7 }, [], mine), true);
  assert.equal(taskMatchesLegendFilter({ ...group, owner_id: 7, status: 'done' }, [], mine), false);
  assert.equal(taskMatchesLegendFilter({ ...group, owner_id: 7 }, [], { ...mine, typeId: 1 }), false);

  // Existing dimensions keep their old behavior, and no filter matches everything.
  assert.equal(taskMatchesLegendFilter(leaf({ status: 'done' }), [], null), true);
  assert.equal(taskMatchesLegendFilter(leaf({ type_id: 2 }), [], { typeId: 1 }), false);
  assert.equal(taskMatchesLegendFilter(leaf({ status: 'done' }), [], { status: 'done' }), true);

  // Toggling off clears only owner + open-only; a Done status chip is dropped when switching on.
  assert.deepEqual(toggleMyOpenTasksFilter({ ...mine, typeId: 3 }, 7), {
    typeId: 3,
    status: null,
    ownerId: null,
    openOnly: false,
    query: '',
  });
  assert.equal(toggleMyOpenTasksFilter(mine, 7), null);
  assert.deepEqual(toggleMyOpenTasksFilter({ status: 'done', typeId: 3 }, 7), {
    typeId: 3,
    status: null,
    ownerId: 7,
    openOnly: true,
    query: '',
  });
  // the search text survives the "my tasks" toggle in both directions
  assert.equal(toggleMyOpenTasksFilter({ query: 'api' }, 7).query, 'api');
  assert.deepEqual(toggleMyOpenTasksFilter({ query: 'api', ownerId: 7, openOnly: true }, 7), {
    typeId: null,
    status: null,
    ownerId: null,
    openOnly: false,
    query: 'api',
  });
  assert.equal(normalizeLegendFilter({ status: 'done', openOnly: true }).openOnly, false);
  assert.equal(normalizeLegendFilter({ status: 'bogus' }), null);
});

test('member edit scope and PATCH body are limited to values of own tasks', async () => {
  const { buildMemberTaskPatch, resolveTaskEditScope } = await import('../frontend/js/core/gantt_helpers.js');

  const admin = { id: 1, role: 'admin' };
  const member = { id: 7, role: 'user' };
  const own = { id: 't1', owner_id: 7 };
  const other = { id: 't2', owner_id: 8 };

  assert.equal(resolveTaskEditScope({ user: admin, task: other, editMode: true }), 'full');
  assert.equal(resolveTaskEditScope({ user: member, task: own, editMode: true }), 'values');
  assert.equal(resolveTaskEditScope({ user: member, task: other, editMode: true }), 'none');
  assert.equal(resolveTaskEditScope({ user: member, task: own, editMode: false }), 'none');
  assert.equal(resolveTaskEditScope({ user: admin, task: own, editMode: false }), 'none');
  assert.equal(resolveTaskEditScope({ user: member, task: own, editMode: true, isSnapshot: true }), 'none');
  assert.equal(resolveTaskEditScope({ user: admin, task: own, editMode: true, isArchived: true }), 'none');
  assert.equal(resolveTaskEditScope({ user: null, task: own, editMode: true }), 'none');

  const originalFields = [
    { id: 'a', label: 'Ticket', type: 'text', value: 'AUTH-1' },
    {
      id: 'b',
      label: 'Risk',
      type: 'select',
      value: 'Low',
      options: [
        { id: 'o1', label: 'Low', color: '#dbeafe' },
        { id: 'o2', label: 'High', color: '#fee2e2' },
      ],
    },
  ];
  const patch = buildMemberTaskPatch({
    status: 'in_progress',
    progress: '140',
    note: 'n',
    originalFields,
    // UI state that drifted from the stored definitions must not leak into the request.
    editedFields: [
      { id: 'b', label: 'Renamed', type: 'text', value: ' High ', options: [] },
      { id: 'zzz', label: 'Injected', type: 'text', value: 'x' },
    ],
  });
  assert.deepEqual(Object.keys(patch).sort(), ['custom_fields', 'note', 'progress', 'status']);
  assert.equal(patch.progress, 100);
  assert.deepEqual(patch.custom_fields, [
    originalFields[0],
    { ...originalFields[1], value: 'High' },
  ]);

  // A member adds fields the board already has: sent after the task's own, as the board defines them.
  const boardFields = [
    { id: 'a', label: 'Ticket', type: 'text' },
    { id: 'c', label: 'Link', type: 'url' },
    { id: 'd', label: 'Team', type: 'select', options: [{ id: 'o9', label: 'Core', color: '#dbeafe' }] },
  ];
  const withAdded = buildMemberTaskPatch({
    status: 'todo',
    progress: null,
    note: '',
    originalFields,
    boardFields,
    editedFields: [
      { id: 'd', label: 'Drifted', type: 'text', value: ' Core ', options: [] },
      { id: 'a', value: 'AUTH-2' },
      { id: 'c', value: ' https://example.com/a ' },
      { id: 'c', value: 'twice' },
      { id: 'zzz', label: 'Injected', type: 'text', value: 'x' },
    ],
  });
  assert.deepEqual(withAdded.custom_fields, [
    { ...originalFields[0], value: 'AUTH-2' },
    originalFields[1],
    { id: 'd', label: 'Team', type: 'select', value: 'Core', options: boardFields[2].options },
    { id: 'c', label: 'Link', type: 'url', value: 'https://example.com/a', options: [] },
  ]);
  // Added but left empty: not sent, because a member could not take it off the task again.
  const leftEmpty = buildMemberTaskPatch({
    status: 'todo',
    progress: null,
    note: '',
    originalFields,
    boardFields,
    editedFields: [{ id: 'c', value: '  ' }, { id: 'd', value: '' }],
  });
  assert.deepEqual(leftEmpty.custom_fields, originalFields);

  // Groups with children have auto progress: the key is omitted entirely.
  const autoProgress = buildMemberTaskPatch({ status: 'todo', progress: null, note: '', originalFields: [] });
  assert.equal('progress' in autoProgress, false);
});

test('text and filled-control color tokens meet WCAG 4.5:1 contrast in light and dark themes', () => {
  const blockOf = (selector) => {
    const start = cssSrc.indexOf(`${selector} {`);
    assert.ok(start !== -1, `Missing token block ${selector}`);
    return cssSrc.slice(start, cssSrc.indexOf('\n}', start));
  };
  const light = blockOf(':root');
  const dark = blockOf(':root[data-theme="dark"]');
  const hexOf = (block, name) => block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\b`))?.[1];
  // Dark theme inherits any token it does not override.
  const token = (theme, name) => {
    const value = (theme === 'dark' && hexOf(dark, name)) || hexOf(light, name);
    assert.ok(value, `Token --${name} must be a 6-digit hex color`);
    return value;
  };
  const luminance = (hex) => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  const pairs = [
    ['text-primary', 'bg-surface'],
    ['text-secondary', 'bg-surface'],
    ['text-muted', 'bg-surface'],
    ['text-muted', 'bg-app'],
    ['text-muted', 'bg-subtle'],
    ['text-holiday', 'bg-surface'],
    ['status-in-progress', 'bg-surface'],
    ['status-done', 'bg-surface'],
    ['milestone-text', 'bg-surface'],
    ['on-accent', 'accent-fill'],
    ['on-accent', 'accent-fill-hover'],
    ['on-accent', 'danger-fill'],
    ['on-accent', 'danger-fill-hover'],
    ['on-accent', 'toast-bg'],
    ['on-accent', 'toast-success'],
    ['on-accent', 'toast-error'],
    ['on-accent', 'toast-info'],
    ['inverse-text', 'inverse-bg'],
  ];
  for (const theme of ['light', 'dark']) {
    for (const [fg, bg] of pairs) {
      const ratio = contrast(token(theme, fg), token(theme, bg));
      assert.ok(ratio >= 4.5, `${theme}: --${fg} on --${bg} is ${ratio.toFixed(2)}:1, needs 4.5:1`);
    }
  }
});

test('computeFitAllView keeps the day scale while columns fit, else falls back to a coarser scale', async () => {
  const { computeFitAllView, MIN_DAY_WIDTH } = await import('../frontend/js/core/gantt_helpers.js');
  const coarse = [
    { scale: 'week', dayWidth: 10 },
    { scale: 'month', dayWidth: 3.5 },
    { scale: 'quarter', dayWidth: 1.4 },
  ];
  // 20 columns in 1000px: day scale, width capped so a short plan is not blown up
  assert.deepEqual(computeFitAllView({ columnCount: 20, viewportWidth: 1000, coarseScales: coarse }), {
    scale: 'day',
    dayWidth: 50,
  });
  assert.equal(computeFitAllView({ columnCount: 3, viewportWidth: 1000, coarseScales: coarse }).dayWidth, 58);
  // exactly at the minimum readable width stays on the day scale
  assert.deepEqual(
    computeFitAllView({ columnCount: 60, viewportWidth: 60 * MIN_DAY_WIDTH, coarseScales: coarse }),
    { scale: 'day', dayWidth: MIN_DAY_WIDTH }
  );
  // one column more no longer fits: finest coarser scale that fits
  assert.equal(
    computeFitAllView({ columnCount: 61, viewportWidth: 60 * MIN_DAY_WIDTH, coarseScales: coarse }).scale,
    'week'
  );
  assert.equal(computeFitAllView({ columnCount: 200, viewportWidth: 960, coarseScales: coarse }).scale, 'month');
  assert.equal(computeFitAllView({ columnCount: 500, viewportWidth: 960, coarseScales: coarse }).scale, 'quarter');
  // nothing fits: coarsest scale rather than an unusable width
  assert.deepEqual(computeFitAllView({ columnCount: 5000, viewportWidth: 960, coarseScales: coarse }), {
    scale: 'quarter',
    dayWidth: 1.4,
  });
  // degenerate input never yields NaN or zero width
  const odd = computeFitAllView({ columnCount: 0, viewportWidth: 0, coarseScales: coarse });
  assert.ok(Number.isFinite(odd.dayWidth) && odd.dayWidth > 0);
});

test('task search: query is part of the legend filter and matches names loosely', async () => {
  const { normalizeLegendFilter, normalizeSearchQuery, taskMatchesLegendFilter, taskNameMatchesQuery } =
    await import('../frontend/js/core/gantt_helpers.js');

  assert.equal(normalizeSearchQuery('  api   設計 \n'), 'api 設計');
  assert.equal(normalizeSearchQuery('x'.repeat(200)).length, 80);
  assert.equal(normalizeLegendFilter({ query: '   ' }), null, 'blank search is no filter');
  assert.deepEqual(normalizeLegendFilter({ query: ' api ' }), {
    typeId: null,
    status: null,
    ownerId: null,
    openOnly: false,
    query: 'api',
  });

  // case-insensitive, full-width/half-width insensitive, every word must occur
  assert.ok(taskNameMatchesQuery('Backend API 実装', 'api'));
  assert.ok(taskNameMatchesQuery('Backend API 実装', 'ＡＰＩ'));
  assert.ok(taskNameMatchesQuery('ﾊﾞｯｸｱｯﾌﾟ構築', 'バックアップ'));
  assert.ok(taskNameMatchesQuery('Backend API 実装', '実装 back'));
  assert.ok(!taskNameMatchesQuery('Backend API 実装', 'api frontend'));
  assert.ok(taskNameMatchesQuery('anything', ''));
  assert.ok(taskNameMatchesQuery('a.b(c)', '.b('), 'query is plain text, not a pattern');

  const group = { id: 'g', kind: 'group', name: '認証基盤', status: 'in_progress', owner_id: 1 };
  const kids = [
    { id: 'c1', kind: 'task', name: 'DB 設計', status: 'done', owner_id: 2, type_id: 1 },
    { id: 'c2', kind: 'task', name: 'API 実装', status: 'todo', owner_id: 3, type_id: 2 },
  ];
  // a group lights up when its own name or any child matches
  assert.ok(taskMatchesLegendFilter(group, kids, { query: 'api' }));
  assert.ok(taskMatchesLegendFilter(group, kids, { query: '認証' }));
  assert.ok(!taskMatchesLegendFilter(group, kids, { query: 'frontend' }));
  assert.ok(taskMatchesLegendFilter(kids[1], [], { query: 'api' }));
  assert.ok(!taskMatchesLegendFilter(kids[0], [], { query: 'api' }));
  // search combines with the other dimensions (AND)
  assert.ok(taskMatchesLegendFilter(kids[1], [], { query: 'api', ownerId: 3 }));
  assert.ok(!taskMatchesLegendFilter(kids[1], [], { query: 'api', ownerId: 2 }));
  assert.ok(!taskMatchesLegendFilter(group, kids, { query: 'api', status: 'done' }));
});

test('saved views: stored as the filter part of the URL, upsert / remove / active lookup', async () => {
  const { buildViewQuery, findActiveSavedView, normalizeSavedViews, removeSavedView, upsertSavedView } =
    await import('../frontend/js/core/gantt_helpers.js');

  // only filter params survive, in a fixed order, so equal filters compare equal
  assert.equal(buildViewQuery('?task=abc&q=api&owner=member_a&open=1&utm=x'), 'owner=member_a&open=1&q=api');
  assert.equal(buildViewQuery('open=1&owner=member_a&q=api'), 'owner=member_a&open=1&q=api');
  assert.equal(buildViewQuery('?task=abc'), '');

  let views = upsertSavedView([], '  My   open  ', '?owner=member_a&open=1&task=zzz');
  assert.deepEqual(views, [{ name: 'My open', query: 'owner=member_a&open=1' }]);
  views = upsertSavedView(views, 'Done', 'status=done');
  views = upsertSavedView(views, 'My open', 'owner=member_b&open=1'); // same name replaces in place
  assert.deepEqual(
    views.map((v) => `${v.name}|${v.query}`),
    ['My open|owner=member_b&open=1', 'Done|status=done']
  );
  // nothing to save without a name or without an active filter
  assert.equal(upsertSavedView(views, '   ', 'status=done').length, 2);
  assert.equal(upsertSavedView(views, 'Empty', '?task=abc').length, 2);

  assert.equal(findActiveSavedView(views, '?status=done&task=t1')?.name, 'Done');
  assert.equal(findActiveSavedView(views, '?status=todo'), null);
  assert.equal(findActiveSavedView(views, ''), null);

  assert.deepEqual(
    removeSavedView(views, 'Done').map((v) => v.name),
    ['My open']
  );

  // whatever localStorage held is sanitised: junk dropped, duplicates collapsed, count capped
  const dirty = [null, 'x', { name: '', query: 'status=done' }, { name: 'A', query: '' }, { name: 'A', query: 'q=1' }, { name: 'A', query: 'q=2' }];
  assert.deepEqual(normalizeSavedViews(dirty), [{ name: 'A', query: 'q=1' }]);
  assert.deepEqual(normalizeSavedViews('not an array'), []);
  const many = Array.from({ length: 50 }, (_, i) => ({ name: `v${i}`, query: `q=${i}` }));
  assert.equal(normalizeSavedViews(many).length, 20);
  assert.equal(normalizeSavedViews([{ name: 'n'.repeat(100), query: 'q=1' }])[0].name.length, 40);
});

test('hierarchy choices: one value per place, a group with tasks can only stay a group', async () => {
  const { hierarchyChoices, hierarchyRequestFor, hierarchyValueOf } = await import(
    '../frontend/js/core/gantt_helpers.js'
  );
  const tasks = [
    { id: 'g2', kind: 'group', parent_id: null, name: 'Second', row_index: 2 },
    { id: 'g1', kind: 'group', parent_id: null, name: 'First', row_index: 0 },
    { id: 'c1', kind: 'task', parent_id: 'g1', name: 'Child', row_index: 0 },
    { id: 't', kind: 'task', parent_id: null, name: 'Solo', row_index: 1 },
  ];
  const byId = Object.fromEntries(tasks.map((task) => [task.id, task]));

  assert.equal(hierarchyValueOf(byId.t), 'top');
  assert.equal(hierarchyValueOf(byId.g1), 'group');
  assert.equal(hierarchyValueOf(byId.c1), 'child:g1');
  for (const task of tasks) {
    const body = hierarchyRequestFor(hierarchyValueOf(task));
    assert.deepEqual(body, { kind: task.kind, parent_id: task.parent_id });
  }

  // groups in board order, the task's own place included
  assert.deepEqual(hierarchyChoices(byId.c1, tasks), [
    { value: 'top', disabled: false },
    { value: 'group', disabled: false },
    { value: 'child:g1', name: 'First', disabled: false },
    { value: 'child:g2', name: 'Second', disabled: false },
  ]);
  // a group is never offered itself; with tasks inside it can go nowhere else
  assert.deepEqual(hierarchyChoices(byId.g1, tasks), [
    { value: 'top', disabled: true },
    { value: 'group', disabled: false },
    { value: 'child:g2', name: 'Second', disabled: true },
  ]);
  assert.deepEqual(
    hierarchyChoices(byId.g2, tasks).map((choice) => choice.disabled),
    [false, false, false]
  );
});

test('undo history: records own edits, steps back and forward, forgets on foreign changes', async () => {
  const { createUndoHistory, isUndoableRequest } = await import('../frontend/js/core/undo_history.js');

  assert.ok(isUndoableRequest('POST', '/api/tasks'));
  assert.ok(isUndoableRequest('patch', '/api/tasks/abc-1'));
  assert.ok(isUndoableRequest('DELETE', '/api/tasks/abc-1?x=1'));
  assert.ok(isUndoableRequest('PUT', '/api/board/tasks/move'));
  assert.ok(isUndoableRequest('PUT', '/api/board/tasks/reorder'));
  assert.ok(isUndoableRequest('PUT', '/api/tasks/abc-1/hierarchy'));
  assert.ok(isUndoableRequest('POST', '/api/templates/3/apply'));
  assert.ok(!isUndoableRequest('POST', '/api/tasks/abc-1/archive'), 'archiving is outside undo');
  assert.ok(!isUndoableRequest('POST', '/api/tasks/abc-1/unarchive'));
  assert.ok(!isUndoableRequest('POST', '/api/snapshots/4/restore'));
  assert.ok(!isUndoableRequest('GET', '/api/tasks'));

  const s = (label) => [{ id: label }];
  const h = createUndoHistory({ limit: 3 });
  assert.equal(h.canUndo(), false);
  assert.equal(h.nextUndo(), null);

  h.observe({ method: 'GET', path: '/api/board?include_archived=true', tasks: s('A'), rev: 10 });
  h.observe({ method: 'PATCH', path: '/api/tasks/t1', tasks: s('B'), rev: 11 });
  h.observe({ method: 'PUT', path: '/api/board/tasks/move', tasks: s('C'), rev: 12 });
  assert.equal(h.canUndo(), true);
  assert.equal(h.canRedo(), false);

  // undo sends the state before the last edit, guarded by the newest revision
  assert.deepEqual(h.nextUndo(), { tasks: s('B'), expectedRev: 12 });
  h.observe({ method: 'PUT', path: '/api/board/state', tasks: s('B'), rev: 13 }); // ignored: reported via applied()
  h.applied('undo', s('B'), 13);
  assert.deepEqual(h.nextUndo(), { tasks: s('A'), expectedRev: 13 });
  assert.deepEqual(h.nextRedo(), { tasks: s('C'), expectedRev: 13 });
  h.applied('redo', s('C'), 14);
  assert.equal(h.canRedo(), false);
  assert.deepEqual(h.nextUndo(), { tasks: s('B'), expectedRev: 14 });

  // a new edit after an undo drops the redo branch
  h.applied('undo', s('B'), 15);
  h.observe({ method: 'POST', path: '/api/tasks', tasks: s('D'), rev: 16 });
  assert.equal(h.canRedo(), false);
  assert.deepEqual(h.nextUndo(), { tasks: s('B'), expectedRev: 16 });

  // reloading the same revision keeps the history; a newer one (someone else's edit) empties it
  h.observe({ method: 'GET', path: '/api/board', tasks: s('D'), rev: 16 });
  assert.equal(h.canUndo(), true);
  h.observe({ method: 'GET', path: '/api/board', tasks: s('E'), rev: 17 });
  assert.equal(h.canUndo(), false);

  // only the newest `limit` steps are kept
  for (let i = 0; i < 5; i += 1) h.observe({ method: 'PATCH', path: '/api/tasks/t', tasks: s(`n${i}`), rev: 18 + i });
  let steps = 0;
  let rev = 22;
  while (h.canUndo()) {
    h.applied('undo', h.nextUndo().tasks, (rev += 1));
    steps += 1;
  }
  assert.equal(steps, 3);

  // things undo cannot reverse empty the history: archive, a write with no task list, a conflict, a rev gap
  const fresh = () => {
    const x = createUndoHistory();
    x.observe({ method: 'GET', path: '/api/board', tasks: s('A'), rev: 1 });
    x.observe({ method: 'PATCH', path: '/api/tasks/t', tasks: s('B'), rev: 2 });
    assert.equal(x.canUndo(), true);
    return x;
  };
  let x = fresh();
  x.observe({ method: 'POST', path: '/api/tasks/t/archive', tasks: s('C'), rev: 3 });
  assert.equal(x.canUndo(), false);
  x.observe({ method: 'PATCH', path: '/api/tasks/t', tasks: s('D'), rev: 4 });
  assert.deepEqual(x.nextUndo(), { tasks: s('C'), expectedRev: 4 }, 'history resumes after the archive');

  x = fresh();
  x.observe({ method: 'DELETE', path: '/api/task-types/2', tasks: null, rev: 3 });
  assert.equal(x.canUndo(), false);
  x.observe({ method: 'PATCH', path: '/api/tasks/t', tasks: s('D'), rev: 4 });
  assert.equal(x.canUndo(), false, 'no known starting point until the board is loaded again');

  x = fresh();
  x.observe({ conflict: true });
  assert.equal(x.canUndo(), false);

  x = fresh();
  x.observe({ method: 'PATCH', path: '/api/tasks/t', tasks: s('C'), rev: 5 });
  assert.equal(x.canUndo(), false, 'a revision jump means an edit we did not see');

  // other GETs that happen to carry a revision do not disturb anything
  x = fresh();
  x.observe({ method: 'GET', path: '/api/snapshots', tasks: null, rev: 2 });
  assert.equal(x.canUndo(), true);
});

test('layout class follows the 672 / 1056 breakpoints', async () => {
  const { resolveLayoutClass } = await import('../frontend/js/core/gantt_helpers.js');
  assert.equal(resolveLayoutClass(375), 'sm');
  assert.equal(resolveLayoutClass(671.5), 'sm');
  assert.equal(resolveLayoutClass(672), 'md');
  assert.equal(resolveLayoutClass(768), 'md');
  assert.equal(resolveLayoutClass(1055.9), 'md');
  assert.equal(resolveLayoutClass(1056), 'lg');
  assert.equal(resolveLayoutClass(1280), 'lg');
  assert.equal(resolveLayoutClass(undefined), 'lg', 'unknown width keeps full editing');
});

test('board requests carry the selected board; shared requests do not', async () => {
  const { isBoardScopedPath, withBoardParam } = await import('../frontend/js/core/api.js');

  assert.equal(withBoardParam('/api/board', 3), '/api/board?board=3');
  assert.equal(withBoardParam('/api/board?include_archived=true', 3), '/api/board?include_archived=true&board=3');
  assert.equal(withBoardParam('/api/board/tasks/move', 3), '/api/board/tasks/move?board=3');
  assert.equal(withBoardParam('/api/tasks/abc/archive', 3), '/api/tasks/abc/archive?board=3');
  assert.equal(withBoardParam('/api/snapshots/by-date?date=2030-01-01', 3), '/api/snapshots/by-date?date=2030-01-01&board=3');
  assert.equal(withBoardParam('/api/recurring/r1?archive_future=true', 3), '/api/recurring/r1?archive_future=true&board=3');
  assert.equal(withBoardParam('/api/templates/t1/apply', 3), '/api/templates/t1/apply?board=3');
  assert.equal(withBoardParam('/api/templates/from-group/g1', 3), '/api/templates/from-group/g1?board=3');

  // Instance-wide data and the board list itself are not addressed to one board.
  for (const shared of ['/api/boards', '/api/boards/3/archive', '/api/templates', '/api/templates/t1',
    '/api/users', '/api/task-types', '/api/holidays', '/api/notifications/channels', '/api/backup/json']) {
    assert.equal(isBoardScopedPath(shared), false, shared);
    assert.equal(withBoardParam(shared, 3), shared);
  }

  // An answer for a board the user has since left must not be applied to the board on screen.
  const { isStaleBoardResponse } = await import('../frontend/js/core/api.js');
  assert.equal(isStaleBoardResponse('/api/board', 2, 3), true);
  assert.equal(isStaleBoardResponse('/api/tasks/abc', null, 2), true, 'default board -> board 2');
  assert.equal(isStaleBoardResponse('/api/tasks/abc', 2, 2), false);
  assert.equal(isStaleBoardResponse('/api/users', 2, 3), false, 'shared data is still valid');

  // No board selected (default board): the address is left alone, so old links keep working.
  assert.equal(withBoardParam('/api/board', null), '/api/board');
  assert.equal(withBoardParam('/api/board', 0), '/api/board');
});

test('board switcher: url parameter parsing and what each role is offered', async () => {
  const { buildBoardSwitcherModel, parseBoardParam } = await import('../frontend/js/core/gantt_helpers.js');

  assert.equal(parseBoardParam('2'), 2);
  assert.equal(parseBoardParam(' 17 '), 17);
  for (const bad of [null, '', '0', '-1', '1.5', 'abc', '2;drop', '99999999999']) {
    assert.equal(parseBoardParam(bad), null, String(bad));
  }

  const main = { id: 1, name: 'Main', archived: false, is_default: true };
  const ops = { id: 2, name: 'Ops', archived: false, is_default: false };
  const old = { id: 3, name: 'Old', archived: true, is_default: false };

  // One board, member: nothing to choose, so no switcher.
  assert.equal(buildBoardSwitcherModel([main], main, { isAdmin: false }).visible, false);
  // One board, administrator: shown, because "new board" lives there. The default board cannot be archived.
  const adminOne = buildBoardSwitcherModel([main], main, { isAdmin: true });
  assert.equal(adminOne.visible, true);
  assert.deepEqual(adminOne.actions, ['new', 'rename']);

  const member = buildBoardSwitcherModel([main, ops], ops, { isAdmin: false });
  assert.equal(member.visible, true);
  assert.deepEqual(member.active.map((b) => b.id), [1, 2]);
  assert.deepEqual(member.actions, []);

  const admin = buildBoardSwitcherModel([main, ops, old], ops, { isAdmin: true });
  assert.deepEqual(admin.archived.map((b) => b.id), [3]);
  assert.deepEqual(admin.actions, ['new', 'rename', 'archive']);
  assert.deepEqual(buildBoardSwitcherModel([main, ops, old], old, { isAdmin: true }).actions, ['new', 'rename', 'unarchive']);

  // A member who opened an archived board by link still sees which board is on screen.
  const linked = buildBoardSwitcherModel([main], old, { isAdmin: false });
  assert.equal(linked.visible, true);
  assert.deepEqual(linked.archived.map((b) => b.id), [3]);
});

test('holiday feed helpers: keyword list splitting and country labels', async () => {
  const { regionLabel, splitKeywordList } = await import('../frontend/js/core/holiday_helpers.js');

  assert.deepEqual(splitKeywordList('祝日、Public holiday , ,x\nx'), ['祝日', 'Public holiday', 'x']);
  assert.deepEqual(splitKeywordList('   '), []);
  assert.deepEqual(splitKeywordList(null), []);

  assert.equal(regionLabel('JP', 'en'), 'Japan');
  assert.equal(regionLabel('us', 'ja'), 'アメリカ合衆国');
  assert.equal(regionLabel('DE', 'zh-CN'), '德国');
  assert.equal(regionLabel('custom', 'en'), 'custom', 'not a region code: returned as is');
  assert.equal(regionLabel('JP', 'not a locale !!'), 'JP', 'unknown locale falls back to the code');
});

test('i18n: ja / zh / en have identical keys, placeholders and no empty strings', async () => {
  const i18n = await import('../frontend/js/core/i18n.js');
  const { dict, errors } = i18n.getDictionaries();
  assert.deepEqual(
    i18n.LANGUAGES.map((l) => l.code),
    ['ja', 'zh', 'en']
  );
  const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [name, table] of [
    ['DICT', dict],
    ['ERROR_MESSAGES', errors],
  ]) {
    const base = Object.keys(table.ja).sort();
    for (const lang of ['zh', 'en']) {
      const keys = Object.keys(table[lang]).sort();
      assert.deepEqual(
        keys.filter((k) => !base.includes(k)),
        [],
        `${name}.${lang} has keys missing from ja`
      );
      assert.deepEqual(
        base.filter((k) => !keys.includes(k)),
        [],
        `${name}.${lang} is missing keys`
      );
      for (const k of base) {
        assert.ok(String(table[lang][k]).trim().length > 0, `${name}.${lang}.${k} is empty`);
        assert.deepEqual(
          placeholders(table[lang][k]),
          placeholders(table.ja[k]),
          `${name}.${lang}.${k} placeholders differ from ja`
        );
      }
    }
  }
  // A key written twice in one table silently keeps the last text (a task toast once read
  // "holidays imported"). Only the source shows it: every key line must be a distinct key.
  const keyLines = (file) =>
    fs.readFileSync(new URL(`../frontend/js/core/${file}`, import.meta.url), 'utf8').match(/^ {2,4}\w+: ['"`]/gm)
      .length;
  const count = (lang) => Object.keys(dict[lang]).length + Object.keys(errors[lang]).length;
  assert.equal(keyLines('i18n.js'), count('ja') + count('zh'), 'i18n.js repeats a key inside one table');
  assert.equal(keyLines('i18n_en.js'), count('en'), 'i18n_en.js repeats a key inside one table');

  // English strings must not carry leftover Japanese or Chinese text
  const cjk = /[\u3040-\u30ff\u4e00-\u9fff]/;
  for (const [k, v] of Object.entries({ ...dict.en, ...errors.en })) {
    assert.ok(!cjk.test(v), `en.${k} contains CJK text: ${v}`);
  }
});

test('i18n: language switch drives t(), date headers and the html lang attribute', async () => {
  const i18n = await import('../frontend/js/core/i18n.js');
  const before = i18n.getLang();
  try {
    i18n.setLang('en');
    assert.equal(i18n.t('loginBtn'), 'Sign in');
    assert.equal(i18n.t('targetChildOf', { name: 'API' }), 'Subtask of "API"');
    assert.equal(i18n.formatMonthHeader(2026, 12), 'Dec 2026');
    assert.equal(i18n.formatYearLabel(2026), '2026');
    assert.equal(i18n.formatMonthLabel(1), 'Jan');
    assert.equal(i18n.getWeekdays().length, 7);
    assert.equal(i18n.formatDays(3), '3d');
    assert.equal(i18n.getHtmlLang(), 'en');
    assert.equal(i18n.translateError({ error_code: 'RATE_LIMITED' }), 'Too many attempts. Wait a moment and try again');
    // a type shows the name for the viewer's language, else its plain name
    assert.equal(i18n.getTypeName({ name: '調査', names: { ja: '調査', zh: '调查', en: 'Research' } }), 'Research');
    assert.equal(i18n.getTypeName({ name: '調査', names: { zh: '调查' } }), '調査');
    assert.equal(i18n.getTypeName({ name: 'Ops' }), 'Ops');
    // a snapshot saved by an older release
    assert.equal(i18n.getTypeName({ name_ja: '調査', name_zh: '调查' }), '調査');
    assert.equal(i18n.getTypeName(null), '');

    i18n.setLang('zh');
    assert.equal(i18n.formatMonthHeader(2026, 12), '2026年12月');
    assert.equal(i18n.formatMonthLabel(1), '1月');
    assert.equal(i18n.getHtmlLang(), 'zh-CN');

    i18n.setLang('fr'); // unknown language is ignored
    assert.equal(i18n.getLang(), 'zh');
  } finally {
    i18n.setLang(before);
  }
});

test("share links: address parsing, link state and local expiry day", async () => {
  const share = await import("../frontend/js/core/share.js");
  const token = "Ab3_-".repeat(9);
  assert.equal(share.parseShareToken(`/share/${token}`), token);
  assert.equal(share.parseShareToken(`/share/${token}/`), token);
  for (const path of ["/", "/share/", "/share/short", `/share/${token}/board`, `/x/share/${token}`, `/share/${token}?a`]) {
    assert.equal(share.parseShareToken(path), null, path);
  }
  assert.equal(share.buildShareUrl("https://wbs.example.com/", "/share/abc"), "https://wbs.example.com/share/abc");
  const now = new Date("2026-12-27T00:00:00Z");
  assert.equal(share.shareLinkStatus({ expires_at: null, revoked_at: null }, now), "active");
  assert.equal(share.shareLinkStatus({ expires_at: "2026-12-27T00:00:01+00:00" }, now), "active");
  assert.equal(share.shareLinkStatus({ expires_at: "2026-12-27T00:00:00+00:00" }, now), "expired");
  // revoked wins over expired
  assert.equal(share.shareLinkStatus({ expires_at: "2020-01-01T00:00:00+00:00", revoked_at: "2026-01-01" }, now), "revoked");
  assert.equal(share.formatLocalDay(""), "");
  assert.match(share.formatLocalDay("2026-12-27T12:00:00+00:00"), /^2026-12-2[78]$/);
  assert.ok(share.SHARE_EXPIRY_CHOICES.includes(0));
});

test("i18n: a page without a language switch follows the browser", async () => {
  const i18n = await import("../frontend/js/core/i18n.js");
  assert.equal(i18n.pickBrowserLang(["fr-FR", "zh-TW", "en"]), "zh");
  assert.equal(i18n.pickBrowserLang(["EN-us"]), "en");
  assert.equal(i18n.pickBrowserLang(["fr", "de"]), null);
  assert.equal(i18n.pickBrowserLang(undefined), null);
});

test("dependencies: late links, task links, candidates and the connector path", async () => {
  const deps = await import("../frontend/js/core/dependencies.js");
  const { makeCalendarSet } = await import("../frontend/js/core/calendar.js");
  const cal = makeCalendarSet(["2026-12-09"], [], null);
  const tasks = [
    { id: "a", name: "A", start_date: "2026-12-07", duration_days: 2, parent_id: null },
    { id: "b", name: "B", start_date: "2026-12-09", duration_days: 1, parent_id: null },
    { id: "c", name: "C", start_date: "2026-12-14", duration_days: 1, parent_id: null },
    { id: "g", name: "G", start_date: "2026-12-07", duration_days: 5, parent_id: null, kind: "group" },
    { id: "k", name: "K", start_date: "2026-12-07", duration_days: 1, parent_id: "g" },
  ];
  const links = [
    { id: 1, predecessor_id: "a", successor_id: "b", lag_days: 0 },
    { id: 2, predecessor_id: "a", successor_id: "c", lag_days: 1 },
    { id: 3, predecessor_id: "a", successor_id: "gone", lag_days: 0 },
  ];
  // A ends Tue 12-08; 12-09 is a holiday, so the next working day is Thu 12-10.
  assert.deepEqual(deps.findLateDependencies(tasks, links, cal), [
    { id: 1, predecessor_id: "a", successor_id: "b", required_start: "2026-12-10" },
  ]);
  assert.deepEqual(deps.visibleDependencies(tasks, links).map((d) => d.id), [1, 2]);
  const ofA = deps.linksOfTask("a", tasks, links);
  assert.equal(ofA.predecessors.length, 0);
  assert.deepEqual(ofA.successors.map((l) => l.task.id), ["b", "c"]);
  assert.deepEqual(deps.linksOfTask("b", tasks, links).predecessors.map((l) => l.task.id), ["a"]);
  // Not itself, not already linked; a child cannot wait for its own group, nor a group for its child.
  assert.deepEqual(deps.predecessorCandidates("b", tasks, links).map((t) => t.id), ["c", "g", "k"]);
  assert.deepEqual(deps.predecessorCandidates("k", tasks, links).map((t) => t.id), ["a", "b", "c"]);
  assert.deepEqual(deps.predecessorCandidates("g", tasks, links).map((t) => t.id), ["a", "b", "c"]);

  const from = { left: 0, right: 100, top: 0, bottom: 20 };
  assert.equal(deps.buildDependencyPath(from, { left: 140, right: 200, top: 0, bottom: 20 }), "M100 10H140");
  assert.equal(deps.buildDependencyPath(from, { left: 104, right: 200, top: 0, bottom: 20 }), "M100 10H104");
  assert.equal(
    deps.buildDependencyPath(from, { left: 140, right: 200, top: 40, bottom: 60 }),
    "M100 10H108V50H140"
  );
  // The target starts before the source ends: the line goes round through the gap between rows.
  assert.equal(
    deps.buildDependencyPath(from, { left: 60, right: 90, top: 40, bottom: 60 }),
    "M100 10H108V30H52V50H60"
  );
});

test("baseline: how far each task moved from the chosen snapshot, in working days", async () => {
  const base = await import("../frontend/js/core/baseline.js");
  const { makeCalendarSet } = await import("../frontend/js/core/calendar.js");
  const cal = makeCalendarSet([], [], null);
  const planned = [
    { id: "a", start_date: "2026-12-07", duration_days: 3 },
    { id: "b", start_date: "2026-12-07", duration_days: 2 },
    { id: "c", start_date: "2026-12-10", duration_days: 1 },
    { id: "g", kind: "group", start_date: "2026-12-07", duration_days: 5 },
    { id: "old", start_date: "2026-12-07", duration_days: 1 },
  ];
  const live = [
    { id: "a", start_date: "2026-12-07", duration_days: 3 }, // unchanged
    { id: "b", start_date: "2026-12-11", duration_days: 2 }, // Fri + Mon: over a weekend
    { id: "c", start_date: "2026-12-09", duration_days: 1 }, // one day earlier
    { id: "g", kind: "group", start_date: "2026-12-07", duration_days: 9 },
    { id: "new", start_date: "2026-12-07", duration_days: 1 },
  ];
  const deltas = base.computeBaselineDeltas(live, planned, cal);
  assert.deepEqual([...deltas.keys()], ["a", "b", "c"]);
  assert.equal(base.hasBaselineChange(deltas.get("a")), false);
  assert.deepEqual(
    { s: deltas.get("b").startDelta, e: deltas.get("b").endDelta, end: deltas.get("b").end_date },
    { s: 4, e: 4, end: "2026-12-08" }
  );
  assert.deepEqual({ s: deltas.get("c").startDelta, e: deltas.get("c").endDelta }, { s: -1, e: -1 });
  assert.equal(base.hasBaselineChange(undefined), false);
  assert.equal(base.formatSignedDays(4), "+4");
  assert.equal(base.formatSignedDays(-1), "-1");
  assert.equal(base.baselineStorageKey(3), "wbs_baseline_3");
  assert.equal(base.baselineStorageKey(null), "wbs_baseline_default");
});

test("workload: tasks per owner and visible day, merged into runs", async () => {
  const load = await import("../frontend/js/core/load.js");
  const cal = await import("../frontend/js/core/calendar.js");
  const holidays = cal.makeCalendarSet([], [], null);
  const days = cal.buildVisibleDays(cal.parseIsoDay("2026-12-07"), cal.parseIsoDay("2026-12-15"), {
    hideWeekends: false,
    hideHolidays: false,
    holidaySet: holidays,
  });
  const users = [
    { id: 1, display_name: "Ann", color: "#111111" },
    { id: 2, display_name: "Bob", color: "#222222" },
    { id: 3, display_name: "Idle", color: "#333333" },
  ];
  const tasks = [
    { id: "a", owner_id: 1, start_date: "2026-12-07", duration_days: 3 }, // Mon-Wed
    { id: "b", owner_id: 1, start_date: "2026-12-09", duration_days: 4 }, // Wed-Mon, over a weekend
    { id: "g", owner_id: 1, kind: "group", start_date: "2026-12-07", duration_days: 7 },
    { id: "c", owner_id: 2, start_date: "2026-12-15", duration_days: 1 },
    { id: "n", owner_id: null, start_date: "2026-12-07", duration_days: 1 },
  ];
  const rows = load.computeOwnerLoad(tasks, users, days, holidays);
  assert.deepEqual(rows.map((r) => r.name), ["Ann", "Bob"]);
  // Columns: 0 Mon, 1 Tue, 2 Wed, 3 Thu, 4 Fri, 5 Sat, 6 Sun, 7 Mon, 8 Tue
  assert.deepEqual(rows[0].segments, [
    { startCol: 0, endCol: 1, count: 1 },
    { startCol: 2, endCol: 2, count: 2 },
    { startCol: 3, endCol: 4, count: 1 },
    { startCol: 7, endCol: 7, count: 1 },
  ]);
  assert.equal(rows[0].peak, 2);
  assert.deepEqual(rows[1].segments, [{ startCol: 8, endCol: 8, count: 1 }]);
  assert.deepEqual([0, 1, 3, 4, 9, -2].map(load.loadLevel), [0, 1, 3, 4, 4, 0]);
});

test("undo history survives a write that leaves every task as it was", async () => {
  const { createUndoHistory } = await import("../frontend/js/core/undo_history.js");
  const h = createUndoHistory();
  const t1 = [{ id: "a", start_date: "2026-12-07" }];
  const t2 = [{ id: "a", start_date: "2026-12-08" }];
  h.sync(t1, 1);
  h.record(t2, 2);
  assert.equal(h.canUndo(), true);
  // A dependency was added: the revision moves on, the tasks do not.
  h.record(structuredClone(t2), 3, { undoable: false });
  assert.equal(h.canUndo(), true);
  // A write we cannot undo that did change tasks still clears the history.
  h.record(t1, 4, { undoable: false });
  assert.equal(h.canUndo(), false);
});

test("baseline: planned end uses the calendar saved with the baseline; one key per board", async () => {
  const base = await import("../frontend/js/core/baseline.js");
  const { makeCalendarSet } = await import("../frontend/js/core/calendar.js");
  const then = makeCalendarSet([], [], null);
  const now = makeCalendarSet(["2026-12-08"], [], null); // a holiday added after the plan was saved
  const planned = [{ id: "a", start_date: "2026-12-07", duration_days: 2 }]; // Mon + Tue
  const live = [{ id: "a", start_date: "2026-12-07", duration_days: 2 }]; // now Mon + Wed
  const sameCal = base.computeBaselineDeltas(live, planned, now);
  assert.equal(sameCal.get("a").endDelta, 0); // the old reading hid the slip
  const deltas = base.computeBaselineDeltas(live, planned, now, then);
  assert.equal(deltas.get("a").end_date, "2026-12-08");
  assert.equal(deltas.get("a").endDelta, 1);
  assert.equal(deltas.get("a").startDelta, 0);

  assert.deepEqual(base.baselineStorageKeys(1, true), ["wbs_baseline_1", "wbs_baseline_default"]);
  assert.deepEqual(base.baselineStorageKeys(4, false), ["wbs_baseline_4"]);
  assert.deepEqual(base.baselineStorageKeys(null, true), ["wbs_baseline_default"]);
});

test("multi-select: modifier keys anywhere, plain taps on touch once a selection exists", async () => {
  const { shouldToggleMultiSelect, LONG_PRESS_MS } = await import("../frontend/js/core/gantt_helpers.js");
  assert.equal(shouldToggleMultiSelect({ ctrlKey: true }, 0), true);
  assert.equal(shouldToggleMultiSelect({ metaKey: true }, 0), true);
  assert.equal(shouldToggleMultiSelect({ shiftKey: true }, 3), true);
  assert.equal(shouldToggleMultiSelect({ pointerType: "mouse" }, 3), false);
  assert.equal(shouldToggleMultiSelect({ pointerType: "touch" }, 0), false);
  assert.equal(shouldToggleMultiSelect({ pointerType: "touch" }, 1), true);
  assert.equal(shouldToggleMultiSelect(null, 1), false);
  assert.ok(LONG_PRESS_MS >= 400);
});

test('board custom fields: add offers the fields a task does not hold; deleting one is not undoable', async () => {
  const { boardFieldEntry, unusedBoardFields } = await import('../frontend/js/core/gantt_helpers.js');
  const { isBoardScopedPath } = await import('../frontend/js/core/api.js');
  const { isUndoableRequest } = await import('../frontend/js/core/undo_history.js');
  const fields = [
    { id: 'f1', label: 'Jira', type: 'url' },
    { id: 'f2', label: 'Risk', type: 'select', options: [{ id: 'o1', label: 'High', color: '#fee2e2' }] },
    { id: 'f3', label: 'Due', type: 'date' },
  ];
  assert.deepEqual(
    unusedBoardFields(fields, [{ id: 'f2' }, { id: 'cf_new' }]).map((f) => f.id),
    ['f1', 'f3']
  );
  assert.deepEqual(unusedBoardFields(undefined, []), []);
  assert.deepEqual(unusedBoardFields(fields, undefined).length, 3);

  const entry = boardFieldEntry(fields[1]);
  assert.deepEqual(entry, {
    id: 'f2',
    label: 'Risk',
    type: 'select',
    value: '',
    options: [{ id: 'o1', label: 'High', color: '#fee2e2' }],
  });
  entry.options[0].label = 'changed';
  assert.equal(fields[1].options[0].label, 'High');
  assert.deepEqual(boardFieldEntry(fields[0]).options, []);

  assert.equal(isBoardScopedPath('/api/fields/f1'), true);
  assert.equal(isUndoableRequest('DELETE', '/api/fields/f1'), false);
});

test('kanban: a parent task shows its active tasks in three status columns, in schedule order', async () => {
  const { KANBAN_STATUSES, buildKanban, neighbourStatus } = await import('../frontend/js/core/kanban.js');
  const tasks = [
    { id: 'g1', kind: 'group', parent_id: null, name: 'Auth', progress: 47.6, status: 'in_progress' },
    { id: 'g2', kind: 'group', parent_id: null, name: 'Other', progress: 0 },
    { id: 'a', kind: 'task', parent_id: 'g1', name: 'Late start', status: 'in_progress', start_date: '2026-01-12', lane_index: 0 },
    { id: 'b', kind: 'task', parent_id: 'g1', name: 'Early start', status: 'in_progress', start_date: '2026-01-05', lane_index: 1 },
    { id: 'c', kind: 'task', parent_id: 'g1', name: 'Same day, lane 0', status: 'in_progress', start_date: '2026-01-05', lane_index: 0 },
    { id: 'd', kind: 'task', parent_id: 'g1', name: 'Done', status: 'done', start_date: '2026-01-02' },
    { id: 'e', kind: 'task', parent_id: 'g1', name: 'Unknown status', status: 'blocked', start_date: '2026-01-03' },
    { id: 'f', kind: 'task', parent_id: 'g1', name: 'Archived', status: 'todo', archived_at: '2026-01-01T00:00:00' },
    { id: 'x', kind: 'task', parent_id: 'g2', name: 'Other parent', status: 'todo' },
    { id: 'y', kind: 'task', parent_id: null, name: 'Ad hoc', status: 'todo' },
  ];
  const model = buildKanban(tasks, 'g1');
  assert.deepEqual(
    model.columns.map((c) => [c.status, c.tasks.map((t) => t.id)]),
    [
      ['todo', ['e']],
      ['in_progress', ['c', 'b', 'a']],
      ['done', ['d']],
    ]
  );
  assert.deepEqual([model.total, model.done, model.progress, model.group.id], [5, 1, 48, 'g1']);

  // Not a parent task of this board: nothing to show.
  assert.equal(buildKanban(tasks, 'a'), null);
  assert.equal(buildKanban(tasks, 'missing'), null);
  assert.equal(buildKanban(undefined, 'g1'), null);
  assert.equal(buildKanban(tasks, 'g2').total, 1);

  assert.deepEqual(KANBAN_STATUSES, ['todo', 'in_progress', 'done']);
  assert.equal(neighbourStatus('todo', -1), null);
  assert.equal(neighbourStatus('todo', 1), 'in_progress');
  assert.equal(neighbourStatus('in_progress', -1), 'todo');
  assert.equal(neighbourStatus('done', 1), null);
});

test('kanban: moving a card changes the status; "done" is 100% and a reopened card is below it', async () => {
  const { REOPENED_PROGRESS, kanbanMove } = await import('../frontend/js/core/kanban.js');
  const task = (status, progress) => ({ id: 't', kind: 'task', status, progress });

  // Same column, unknown column, no task: nothing to save.
  assert.equal(kanbanMove(task('todo', 0), 'todo'), null);
  assert.equal(kanbanMove(task('todo', 0), 'blocked'), null);
  assert.equal(kanbanMove(null, 'done'), null);

  // Between "to do" and "in progress" only the status changes.
  assert.deepEqual(kanbanMove(task('todo', 30), 'in_progress'), { patch: { status: 'in_progress' }, remember: null });
  assert.deepEqual(kanbanMove(task('in_progress', 30), 'todo'), { patch: { status: 'todo' }, remember: null });

  // Into "done": the server sets 100%; the progress before is kept for the way back.
  assert.deepEqual(kanbanMove(task('in_progress', 60), 'done'), { patch: { status: 'done' }, remember: 60 });

  // Out of "done": what it had before, never more than the cap; without a memory, the cap.
  assert.deepEqual(kanbanMove(task('done', 100), 'in_progress', 60).patch, { status: 'in_progress', progress: 60 });
  assert.deepEqual(kanbanMove(task('done', 100), 'todo', 0).patch, { status: 'todo', progress: 0 });
  assert.deepEqual(kanbanMove(task('done', 100), 'in_progress', 100).patch, {
    status: 'in_progress',
    progress: REOPENED_PROGRESS,
  });
  assert.deepEqual(kanbanMove(task('done', 100), 'in_progress').patch, {
    status: 'in_progress',
    progress: REOPENED_PROGRESS,
  });
  // A "done" task someone set below 100% by hand keeps its number.
  assert.deepEqual(kanbanMove(task('done', 40), 'in_progress', 10).patch, { status: 'in_progress' });
  assert.ok(REOPENED_PROGRESS < 100);
});

test('kanban: who may move a card, the dates on it, and the address parameter', async () => {
  const { canMoveKanbanCard, kanbanCardDates, parseKanbanParam, withKanbanParam } = await import(
    '../frontend/js/core/kanban.js'
  );
  const { makeCalendarSet, parseIsoDay } = await import('../frontend/js/core/calendar.js');
  const admin = { id: 1, role: 'admin' };
  const member = { id: 2, role: 'member' };
  const own = { id: 't1', kind: 'task', parent_id: 'g1', owner_id: 2, status: 'todo' };
  const other = { id: 't2', kind: 'task', parent_id: 'g1', owner_id: 3, status: 'todo' };

  assert.equal(canMoveKanbanCard({ user: admin, task: other, editMode: true }), true);
  assert.equal(canMoveKanbanCard({ user: member, task: own, editMode: true }), true);
  assert.equal(canMoveKanbanCard({ user: member, task: other, editMode: true }), false);
  // Read-only mode, a snapshot, no user, a parent task, an archived task: nothing moves.
  assert.equal(canMoveKanbanCard({ user: admin, task: other, editMode: false }), false);
  assert.equal(canMoveKanbanCard({ user: admin, task: other, editMode: true, isSnapshot: true }), false);
  assert.equal(canMoveKanbanCard({ user: null, task: own, editMode: true }), false);
  assert.equal(canMoveKanbanCard({ user: admin, task: { ...own, kind: 'group' }, editMode: true }), false);
  assert.equal(canMoveKanbanCard({ user: admin, task: { ...own, archived_at: '2026-01-01' }, editMode: true }), false);

  // 2026-01-09 is a Friday: three working days end on Tuesday the 13th.
  const cal = makeCalendarSet([], [], null);
  const today = parseIsoDay('2026-01-14');
  const span = { start_date: '2026-01-09', duration_days: 3, status: 'in_progress' };
  assert.deepEqual(kanbanCardDates(span, cal, today), { range: '1/9 – 1/13', overdue: true });
  assert.deepEqual(kanbanCardDates({ ...span, status: 'done' }, cal, today), { range: '1/9 – 1/13', overdue: false });
  assert.deepEqual(kanbanCardDates(span, cal, parseIsoDay('2026-01-13')), { range: '1/9 – 1/13', overdue: false });
  assert.deepEqual(kanbanCardDates({ start_date: '2026-01-09', duration_days: 1 }, cal, today).range, '1/9');
  assert.deepEqual(kanbanCardDates({ start_date: '' }, cal, today), { range: '', overdue: false });

  assert.equal(withKanbanParam('?owner=a&task=t1', 'g 1'), 'owner=a&task=t1&kanban=g+1');
  assert.equal(withKanbanParam('?owner=a&kanban=g1', null), 'owner=a');
  assert.equal(parseKanbanParam('?kanban=g1&owner=a'), 'g1');
  assert.equal(parseKanbanParam('?kanban=%20'), null);
  assert.equal(parseKanbanParam(''), null);
});

test('kanban: only a saved move counts as moved; a link with a task and a kanban keeps their order', async () => {
  const { settleKanbanMove, urlDialogOrder } = await import('../frontend/js/core/kanban.js');
  const task = { id: 't1' };
  const calls = [];
  assert.equal(
    await settleKanbanMove(async (...args) => (calls.push(args), true), task, 'done'),
    true
  );
  assert.deepEqual(calls, [[task, 'done']]);
  // Refused, conflicting or offline: the caller reported it and nothing moved.
  assert.equal(await settleKanbanMove(async () => false, task, 'done'), false);
  assert.equal(await settleKanbanMove(async () => undefined, task, 'done'), false);
  assert.equal(
    await settleKanbanMove(async () => Promise.reject(new Error('offline')), task, 'done'),
    false
  );

  assert.deepEqual(urlDialogOrder(null, null), []);
  assert.deepEqual(urlDialogOrder('t1', null), ['task']);
  assert.deepEqual(urlDialogOrder(null, 'g1'), ['kanban']);
  // A card's task was opened from the kanban; the kanban was opened from its parent task's dialog.
  assert.deepEqual(urlDialogOrder('t1', 'g1'), ['kanban', 'task']);
  assert.deepEqual(urlDialogOrder('g1', 'g1'), ['task', 'kanban']);
});
