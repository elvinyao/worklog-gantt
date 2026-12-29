// Task Detail / Edit Modal (Focalboard-style custom fields & per-task reminders)
import { api } from '../../core/api.js';
import { endIso, makeCalendarSet, parseIsoDay } from '../../core/calendar.js';
import {
  MAX_LAG_DAYS,
  findLateDependencies,
  linksOfTask,
  predecessorCandidates,
} from '../../core/dependencies.js';
import {
  boardFieldEntry,
  buildMemberTaskPatch,
  hierarchyChoices,
  hierarchyRequestFor,
  hierarchyValueOf,
  unusedBoardFields,
} from '../../core/gantt_helpers.js';
import {
  getKindLabel,
  getStatusInfo,
  getTypeName,
  t,
  translateError,
} from '../../core/i18n.js';
import {
  CF_TAG_COLORS,
  el,
  genCfId,
  getCfTypes,
  getTagTextColor,
  kanbanIcon,
  openAnchoredPopover,
  openConfirmModal,
  pushModal,
} from './shared.js';

// 2. Task Detail / Edit Modal
// ---------------------------------------------------------------------------
export function openTaskModal({
  task,
  board,
  canEdit,
  // Members editing a task they own: status / progress / note / custom field values only.
  canEditValues = canEdit,
  isAdminUser = false,
  isArchived = false,
  onClose,
  onBoardConflict,
  onSaved,
  onArchived,
  onUnarchived,
  onPurged,
  onTemplateSaved,
  onDependenciesChanged,
  onHierarchyChanged,
  onBoardFieldDeleted,
  onOpenKanban,
  onToast,
}) {
  const holidaySet = makeCalendarSet(board.holidays, board.special_workdays, board.work_week);
  const isGroup = task.kind === 'group';
  const allPool = isArchived
    ? [...(board.tasks || []), ...(board.archived_tasks || [])]
    : board.tasks || [];
  const parentTask = task.parent_id
    ? allPool.find((item) => item.id === task.parent_id)
    : null;
  const childTasks = isGroup
    ? (isArchived ? board.archived_tasks || [] : board.tasks || []).filter(
        (item) => item.parent_id === task.id
      )
    : [];

  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-md');

  // Header
  const header = el('div', 'modal-header');
  const titleWrap = el('div', 'modal-title-wrap');
  titleWrap.appendChild(
    el('h3', 'modal-title', canEditValues ? t('taskEditTitle') : t('taskDetailTitle'))
  );
  const kindPill = el('span', 'badge badge-neutral', getKindLabel(task.kind, task.parent_id));
  titleWrap.appendChild(kindPill);
  const headerActs = el('div', 'modal-footer-group');
  const copyLinkBtn = el('button', 'icon-btn', '🔗');
  copyLinkBtn.type = 'button';
  copyLinkBtn.title = t('copyTaskLink');
  copyLinkBtn.setAttribute('aria-label', t('copyTaskLink'));
  copyLinkBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      onToast?.(t('taskLinkCopied'), 'success');
    } catch {
      onToast?.(window.location.href, 'info');
    }
  });
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  if (isGroup && !isArchived && onOpenKanban) {
    const kanbanBtn = el('button', 'icon-btn');
    kanbanBtn.type = 'button';
    kanbanBtn.title = t('kanbanOpen');
    kanbanBtn.setAttribute('aria-label', t('kanbanOpen'));
    kanbanBtn.appendChild(kanbanIcon());
    kanbanBtn.addEventListener('click', () => onOpenKanban(task.id));
    headerActs.appendChild(kanbanBtn);
  }
  headerActs.append(copyLinkBtn, closeX);
  header.append(titleWrap, headerActs);

  // Body Form
  const form = el('form', 'modal-form');
  const body = el('div', 'modal-body');

  const errorBanner = el('div', 'form-error');
  errorBanner.hidden = true;
  body.appendChild(errorBanner);

  const showErr = (err) => {
    errorBanner.textContent = translateError(err);
    errorBanner.hidden = false;
  };
  const clearErr = () => {
    errorBanner.hidden = true;
    errorBanner.textContent = '';
  };

  // Hierarchy: an administrator moves the task between ad hoc / group / task of a group.
  // Like a dependency, the change is saved at once; the dialog then reopens on the moved task.
  if (canEdit && isAdminUser && !isArchived) {
    const row = el('div', 'form-row');
    row.appendChild(el('label', 'form-label', t('fieldHierarchy')));
    const select = el('select', 'form-select');
    const current = hierarchyValueOf(task);
    for (const choice of hierarchyChoices(task, board.tasks)) {
      const label =
        choice.value === 'top'
          ? t('kindTemp')
          : choice.value === 'group'
            ? t('kindGroup')
            : `${t('kindChild')} · ${choice.name}`;
      const opt = el('option', '', label);
      opt.value = choice.value;
      opt.disabled = choice.disabled && choice.value !== current;
      if (choice.value === current) opt.selected = true;
      select.appendChild(opt);
    }
    // Picking only arms the button: arrow keys on a closed select fire `change` per step.
    const applyBtn = el('button', 'btn btn-primary', t('hierarchyApplyBtn'));
    applyBtn.type = 'button';
    applyBtn.hidden = true;
    select.addEventListener('change', () => {
      applyBtn.hidden = select.value === current;
    });
    applyBtn.addEventListener('click', async () => {
      clearErr();
      // The dialog reopens on the moved task, which would drop edits not saved yet.
      const dirty =
        nameInput.value !== (task.name || '') ||
        startInput.value !== (task.start_date || '') ||
        durInput.value !== String(task.duration_days || 1) ||
        noteInput.value !== (task.note || '') ||
        ownerSelect.value !== String(task.owner_id) ||
        statusSelect.value !== (task.status || 'todo');
      if (dirty) {
        showErr(t('hierarchySaveFirst'));
        return;
      }
      select.disabled = true;
      applyBtn.disabled = true;
      try {
        const res = await api.changeTaskHierarchy(task.id, hierarchyRequestFor(select.value));
        close();
        onHierarchyChanged?.(res, task);
      } catch (err) {
        if (err?.error_code === 'BOARD_CONFLICT') {
          close();
          onBoardConflict?.(err);
          return;
        }
        select.value = current;
        select.disabled = false;
        applyBtn.disabled = false;
        applyBtn.hidden = true;
        showErr(err);
      }
    });
    const pick = el('div', 'hierarchy-pick');
    pick.append(select, applyBtn);
    row.appendChild(pick);
    body.appendChild(row);
  } else if (parentTask) {
    const row = el('div', 'form-row');
    row.appendChild(el('label', 'form-label', t('fieldParent')));
    const parentChip = el('div', 'static-value', parentTask.name);
    row.appendChild(parentChip);
    body.appendChild(row);
  }

  // Name
  const nameRow = el('div', 'form-row');
  nameRow.appendChild(el('label', 'form-label', t('fieldName')));
  const nameInput = el('input', 'form-input');
  nameInput.type = 'text';
  nameInput.value = task.name || '';
  nameInput.required = true;
  nameInput.disabled = !canEdit;
  nameRow.appendChild(nameInput);
  body.appendChild(nameRow);

  // Grid row: Type (for non-group) + Owner + Status
  const metaGrid = el('div', 'form-grid-2');

  let typeSelect = null;
  if (!isGroup) {
    const typeCol = el('div', 'form-row');
    typeCol.appendChild(el('label', 'form-label', t('fieldType')));
    typeSelect = el('select', 'form-select');
    typeSelect.disabled = !canEdit;
    for (const tp of board.task_types || []) {
      const opt = el('option', '', getTypeName(tp));
      opt.value = String(tp.id);
      if (tp.id === task.type_id) opt.selected = true;
      typeSelect.appendChild(opt);
    }
    typeCol.appendChild(typeSelect);
    metaGrid.appendChild(typeCol);
  }

  const ownerCol = el('div', 'form-row');
  ownerCol.appendChild(el('label', 'form-label', t('fieldOwner')));
  const ownerSelect = el('select', 'form-select');
  ownerSelect.disabled = !canEdit;
  for (const u of board.users || []) {
    const opt = el('option', '', u.display_name || u.username);
    opt.value = String(u.id);
    if (u.id === task.owner_id) opt.selected = true;
    ownerSelect.appendChild(opt);
  }
  ownerCol.appendChild(ownerSelect);
  metaGrid.appendChild(ownerCol);

  const statusCol = el('div', 'form-row');
  statusCol.appendChild(el('label', 'form-label', t('fieldStatus')));
  const statusSelect = el('select', 'form-select');
  statusSelect.disabled = !canEditValues;
  for (const st of ['todo', 'in_progress', 'done']) {
    const info = getStatusInfo(st);
    const opt = el('option', '', `${info.icon} ${info.label}`);
    opt.value = st;
    if (st === (task.status || 'todo')) opt.selected = true;
    statusSelect.appendChild(opt);
  }
  statusCol.appendChild(statusSelect);
  metaGrid.appendChild(statusCol);

  const progressCol = el('div', 'form-row');
  const progressAuto = isGroup && childTasks.length > 0;
  progressCol.appendChild(
    el(
      'label',
      'form-label',
      progressAuto ? `${t('fieldProgress')} (${t('progressAutoHint')})` : t('fieldProgress')
    )
  );
  const initProg = Math.max(0, Math.min(100, Math.round(Number(task.progress) || 0)));
  const progressWrap = el('div', 'progress-input-wrap');
  const progressRange = el('input', 'progress-range-input');
  progressRange.type = 'range';
  progressRange.min = '0';
  progressRange.max = '100';
  progressRange.step = '5';
  progressRange.value = String(initProg);
  progressRange.disabled = !canEditValues || progressAuto;

  const progressInput = el('input', 'form-input progress-num-input');
  progressInput.type = 'number';
  progressInput.min = '0';
  progressInput.max = '100';
  progressInput.step = '1';
  progressInput.value = String(initProg);
  progressInput.disabled = !canEditValues || progressAuto;

  progressRange.addEventListener('input', () => {
    progressInput.value = progressRange.value;
  });
  progressInput.addEventListener('input', () => {
    const v = parseInt(progressInput.value, 10);
    if (Number.isInteger(v)) {
      progressRange.value = String(Math.max(0, Math.min(100, v)));
    }
  });
  statusSelect.addEventListener('change', () => {
    if (!progressAuto && statusSelect.value === 'done') {
      progressRange.value = '100';
      progressInput.value = '100';
    }
  });
  progressWrap.append(progressRange, progressInput);
  progressCol.appendChild(progressWrap);
  metaGrid.appendChild(progressCol);

  body.appendChild(metaGrid);

  let milestoneChk = null;
  if (!isGroup) {
    const msRow = el('label', 'checkbox-row');
    milestoneChk = el('input');
    milestoneChk.type = 'checkbox';
    milestoneChk.checked = Boolean(task.is_milestone);
    milestoneChk.disabled = !canEdit;
    msRow.append(milestoneChk, el('span', '', t('milestoneLabel')));
    body.appendChild(msRow);
  }

  // Date & Duration row
  const schedGrid = el('div', 'form-grid-3');

  const startCol = el('div', 'form-row');
  startCol.appendChild(el('label', 'form-label', t('fieldStartDate')));
  const startInput = el('input', 'form-input');
  startInput.type = 'date';
  startInput.value = task.start_date || '';
  startInput.required = true;
  startInput.disabled = !canEdit;
  startCol.appendChild(startInput);

  const durCol = el('div', 'form-row');
  durCol.appendChild(el('label', 'form-label', t('fieldDuration')));
  const durInput = el('input', 'form-input');
  durInput.type = 'number';
  durInput.min = '1';
  durInput.step = '1';
  durInput.value = String(task.duration_days || 1);
  durInput.required = true;
  durInput.disabled = !canEdit;
  durCol.appendChild(durInput);

  const endCol = el('div', 'form-row');
  endCol.appendChild(el('label', 'form-label', t('fieldEndDate')));
  const endPreview = el('div', 'static-value mono');
  const updateEndPreview = () => {
    const iso = endIso(startInput.value, Number(durInput.value), holidaySet);
    endPreview.textContent = iso || '—';
  };
  updateEndPreview();
  startInput.addEventListener('input', updateEndPreview);
  durInput.addEventListener('input', updateEndPreview);
  if (milestoneChk) {
    milestoneChk.addEventListener('change', () => {
      if (milestoneChk.checked) {
        durInput.value = '1';
        updateEndPreview();
      }
    });
  }
  endCol.appendChild(endPreview);

  schedGrid.append(startCol, durCol, endCol);
  body.appendChild(schedGrid);

  // Group summary + shift_children checkbox
  let shiftChildrenCheckbox = null;
  if (isGroup) {
    const childDaysSum = childTasks.reduce(
      (sum, c) => sum + (Number(c.duration_days) || 0),
      0
    );
    const summaryBox = el(
      'div',
      'group-summary-box',
      t('groupSummary', { count: childTasks.length, days: childDaysSum })
    );
    body.appendChild(summaryBox);

    if (canEdit) {
      const shiftLabel = el('label', 'checkbox-row');
      shiftChildrenCheckbox = el('input');
      shiftChildrenCheckbox.type = 'checkbox';
      shiftChildrenCheckbox.checked = true;
      shiftLabel.append(
        shiftChildrenCheckbox,
        el('span', '', t('shiftChildrenLabel'))
      );
      body.appendChild(shiftLabel);
    }
  }

  // Note
  const noteRow = el('div', 'form-row note-section');
  noteRow.appendChild(el('label', 'form-label', t('fieldNote')));
  const noteInput = el('textarea', 'form-textarea');
  noteInput.rows = 3;
  noteInput.value = task.note || '';
  noteInput.disabled = !canEditValues;
  noteRow.appendChild(noteInput);
  body.appendChild(noteRow);

  // Dependencies (Finish-to-Start). A change here is saved at once, apart from the form.
  let depState = isArchived ? [] : board.dependencies || [];
  let depTasks = board.tasks || [];
  const canLink = isAdminUser && !isArchived;
  const depRow = el('div', 'form-row dep-section');
  const runDep = async (call) => {
    try {
      const res = await call();
      depState = res.dependencies || [];
      if (Array.isArray(res.tasks)) depTasks = res.tasks;
      onDependenciesChanged?.(res);
    } catch (err) {
      if (err?.error_code === 'BOARD_CONFLICT') {
        close();
        onBoardConflict?.(err);
        return;
      }
      showErr(err);
    }
    renderDeps();
  };
  const renderDeps = () => {
    depRow.innerHTML = '';
    const { predecessors, successors } = linksOfTask(task.id, depTasks, depState);
    depRow.hidden = !canLink && predecessors.length + successors.length === 0;
    if (depRow.hidden) return;
    depRow.appendChild(el('label', 'form-label', t('depSectionTitle')));
    const late = new Map(
      findLateDependencies(depTasks, depState, holidaySet).map((item) => [item.id, item])
    );
    const list = el('div', 'dep-list');
    const addItem = (kindLabel, link, showHint) => {
      const { dependency, task: other } = link;
      const item = el('div', 'dep-item');
      item.appendChild(el('span', 'dep-kind', kindLabel));
      const name = el('span', 'dep-name', other.name);
      name.title = other.name;
      item.appendChild(name);
      const lateInfo = late.get(dependency.id);
      if (lateInfo) {
        item.classList.add('is-late');
        if (showHint) {
          item.appendChild(
            el('span', 'dep-late', t('depLateHint', { date: lateInfo.required_start }))
          );
        }
      }
      const lag = el('input', 'form-input form-input-sm input-num-xs dep-lag');
      lag.type = 'number';
      lag.min = '0';
      lag.max = String(MAX_LAG_DAYS);
      lag.value = String(dependency.lag_days);
      lag.title = t('depLagLabel');
      lag.setAttribute('aria-label', t('depLagLabel'));
      lag.disabled = !canLink;
      lag.addEventListener('change', () => {
        const value = parseInt(lag.value, 10);
        if (!Number.isInteger(value) || value < 0 || value > MAX_LAG_DAYS) {
          lag.value = String(dependency.lag_days);
          return;
        }
        if (value === dependency.lag_days) return;
        runDep(() => api.updateDependency(dependency.id, { lag_days: value }));
      });
      item.appendChild(lag);
      if (canLink) {
        const del = el('button', 'btn btn-xs btn-ghost dep-del', '×');
        del.type = 'button';
        del.title = t('depRemoveTip');
        del.setAttribute('aria-label', t('depRemoveTip'));
        del.addEventListener('click', () => runDep(() => api.deleteDependency(dependency.id)));
        item.appendChild(del);
      }
      list.appendChild(item);
    };
    for (const link of predecessors) addItem(t('depPredecessor'), link, true);
    for (const link of successors) addItem(t('depSuccessor'), link, false);
    if (list.childElementCount > 0) depRow.appendChild(list);
    if (canLink) {
      const candidates = predecessorCandidates(task.id, depTasks, depState);
      const addBox = el('div', 'dep-add');
      const select = el('select', 'form-select form-select-sm');
      select.setAttribute('aria-label', t('depAddPlaceholder'));
      const first = el('option', '', t('depAddPlaceholder'));
      first.value = '';
      select.appendChild(first);
      const byId = new Map(depTasks.map((item) => [item.id, item]));
      for (const cand of candidates) {
        const parent = cand.parent_id ? byId.get(cand.parent_id) : null;
        const opt = el('option', '', parent ? `${parent.name} / ${cand.name}` : cand.name);
        opt.value = cand.id;
        select.appendChild(opt);
      }
      select.disabled = candidates.length === 0;
      select.addEventListener('change', () => {
        if (!select.value) return;
        const predecessorId = select.value;
        runDep(() =>
          api.createDependency({ predecessor_id: predecessorId, successor_id: task.id, lag_days: 0 })
        );
      });
      addBox.appendChild(select);
      depRow.appendChild(addBox);
    }
  };
  renderDeps();
  body.appendChild(depRow);

  // Custom Fields (Focalboard-style 2-column properties + Select dropdown)
  // Fields belong to the board: an entry's id is the board field's id, and renaming it or
  // editing its options here changes it for every task once this task is saved.
  const cfState = (task.custom_fields || []).map((cf) => ({
    id: cf.id || genCfId('cf'),
    label: cf.label || '',
    type: cf.type || 'text',
    value: cf.value || '',
    options: Array.isArray(cf.options)
      ? cf.options.map((opt, i) => ({
          id: opt.id || genCfId('opt'),
          label: opt.label || '',
          color: opt.color || CF_TAG_COLORS[i % CF_TAG_COLORS.length],
        }))
      : [],
  }));

  const cfSection = el('div', 'form-row cf-section');
  cfSection.appendChild(el('label', 'form-label', t('fieldCustomFields')));

  const cfList = el('div', 'cf-prop-list');

  const createSelectPill = (opt, { removable = false, onRemove } = {}) => {
    const color = opt?.color || CF_TAG_COLORS[0];
    const pill = el('span', 'cf-select-pill');
    pill.style.backgroundColor = color;
    pill.style.color = getTagTextColor(color);
    pill.appendChild(el('span', 'cf-select-pill-text', opt?.label || ''));
    if (removable) {
      const xBtn = el('button', 'cf-pill-clear', '×');
      xBtn.type = 'button';
      xBtn.title = t('cfSelectClear');
      xBtn.setAttribute('aria-label', t('cfSelectClear'));
      xBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onRemove?.();
      });
      pill.appendChild(xBtn);
    }
    return pill;
  };

  let openNamePopoverForId = null;
  // Members add fields the board already has to their own tasks; creating one stays with administrators.
  const canAddKnownFields = canEditValues && !canEdit && !isArchived;
  let addPropBtn = null;

  const openPropertyConfigPopover = (anchorBtn, cf, idx) => {
    const box = el('div', 'cf-pop-panel');

    const nameIn = el('input', 'form-input form-input-sm cf-pop-name-in');
    nameIn.type = 'text';
    nameIn.value = cf.label;
    nameIn.placeholder = t('cfLabelPlaceholder');
    nameIn.addEventListener('input', () => {
      cf.label = nameIn.value;
      anchorBtn.textContent = cf.label.trim() || t('cfLabelPlaceholder');
      anchorBtn.classList.toggle('is-placeholder', !cf.label.trim());
    });
    nameIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        popApi.close();
      }
    });

    // The type of a field the board already has is fixed: other tasks hold values of it.
    const typeRow = el('div', 'cf-pop-type-row');
    typeRow.hidden = !cf.isNew;
    typeRow.appendChild(el('span', 'cf-pop-label', t('cfTypeLabel')));
    const typeSel = el('select', 'form-select form-select-xs');
    for (const def of getCfTypes()) {
      const o = el('option', '', def.label);
      o.value = def.type;
      if (def.type === cf.type) o.selected = true;
      typeSel.appendChild(o);
    }
    typeSel.addEventListener('change', () => {
      const nextType = typeSel.value;
      if (nextType === cf.type) return;
      cf.type = nextType;
      cf.value = '';
      if (nextType === 'select') {
        if (!Array.isArray(cf.options)) cf.options = [];
      } else {
        cf.options = [];
      }
      popApi.close();
      renderCustomFields();
    });
    typeRow.appendChild(typeSel);

    const divider = el('div', 'cf-pop-sep');
    const delBtn = el('button', 'cf-pop-menu-item', t('cfRemoveFromTask'));
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => {
      cfState.splice(idx, 1);
      popApi.close();
      renderCustomFields();
    });

    box.append(nameIn, typeRow, divider, delBtn);
    // A member reaches this only for a field just added and not saved yet: taking it off again
    // is all there is to do; the field itself is the board's.
    if (!canEdit) {
      nameIn.hidden = true;
      typeRow.hidden = true;
      divider.hidden = true;
    }
    if (!cf.isNew && isAdminUser) {
      const purgeBtn = el('button', 'cf-pop-menu-item cf-pop-danger', t('cfDeleteFromBoard'));
      purgeBtn.type = 'button';
      purgeBtn.addEventListener('click', async () => {
        popApi.close();
        const name = cf.label.trim() || t('cfLabelPlaceholder');
        const ok = await openConfirmModal({
          message: t('cfDeleteFromBoardConfirm', { name }),
          confirmLabel: t('cfDeleteFromBoard'),
          danger: true,
        });
        if (!ok) return;
        try {
          const res = await api.deleteBoardField(cf.id);
          const at = cfState.indexOf(cf);
          if (at >= 0) cfState.splice(at, 1);
          board.board_fields = res.board_fields || [];
          renderCustomFields();
          onBoardFieldDeleted?.(res);
        } catch (err) {
          if (err?.error_code === 'BOARD_CONFLICT') {
            close();
            onBoardConflict?.(err);
            return;
          }
          showErr(err);
        }
      });
      box.appendChild(purgeBtn);
    }
    const popApi = openAnchoredPopover(anchorBtn, box);
    requestAnimationFrame(() => {
      if (nameIn.hidden) {
        delBtn.focus();
        return;
      }
      nameIn.focus();
      nameIn.select();
    });
  };

  const openSelectPopover = (anchorEl, cf) => {
    if (!Array.isArray(cf.options)) cf.options = [];
    const box = el('div', 'cf-pop-panel cf-select-pop');

    const searchIn = el('input', 'form-input form-input-sm cf-select-search');
    searchIn.type = 'text';
    searchIn.placeholder = t('cfSelectSearchPlaceholder');

    const optsWrap = el('div', 'cf-select-opts');
    let editingOptId = null;

    const createOptionAndSelect = (rawLabel) => {
      const label = rawLabel.trim().slice(0, 100);
      if (!label) return;
      const existing = cf.options.find((o) => o.label === label);
      if (existing) {
        cf.value = existing.label;
      } else if (!canEdit) {
        return; // value-only editors pick from existing options
      } else {
        const nextColor = CF_TAG_COLORS[cf.options.length % CF_TAG_COLORS.length];
        cf.options.push({ id: genCfId('opt'), label, color: nextColor });
        cf.value = label;
      }
      searchIn.value = '';
      renderCustomFields();
      popApi.close();
    };

    const renderOptions = () => {
      optsWrap.innerHTML = '';
      const q = searchIn.value.trim();
      const qLower = q.toLowerCase();
      const filtered = q
        ? cf.options.filter((o) => o.label.toLowerCase().includes(qLower))
        : cf.options;

      if (cf.value && !q) {
        const clearRow = el('button', 'cf-pop-menu-item cf-select-clear-item', t('cfSelectClear'));
        clearRow.type = 'button';
        clearRow.addEventListener('click', () => {
          cf.value = '';
          renderCustomFields();
          popApi.close();
        });
        optsWrap.appendChild(clearRow);
      }

      for (const opt of filtered) {
        const rowWrap = el('div', 'cf-select-opt-wrap');
        const optRow = el('div', 'cf-select-opt-row');
        if (cf.value === opt.label) optRow.classList.add('is-selected');

        const pickBtn = el('button', 'cf-select-opt-pick');
        pickBtn.type = 'button';
        pickBtn.appendChild(createSelectPill(opt));
        pickBtn.addEventListener('click', () => {
          cf.value = opt.label;
          renderCustomFields();
          popApi.close();
        });

        const moreBtn = el('button', 'icon-btn icon-btn-sm cf-opt-more-btn', '•••');
        moreBtn.type = 'button';
        moreBtn.title = t('cfOptionEditTitle');
        moreBtn.setAttribute('aria-label', t('cfOptionEditTitle'));
        moreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          editingOptId = editingOptId === opt.id ? null : opt.id;
          renderOptions();
          popApi.reposition();
        });

        optRow.append(pickBtn);
        if (canEdit) optRow.append(moreBtn);
        rowWrap.appendChild(optRow);

        if (editingOptId === opt.id) {
          const editBox = el('div', 'cf-opt-editor');
          const renameIn = el('input', 'form-input form-input-xs');
          renameIn.type = 'text';
          renameIn.value = opt.label;
          renameIn.placeholder = t('cfOptionNamePlaceholder');
          const commitRename = () => {
            const nextLbl = renameIn.value.trim().slice(0, 100);
            if (!nextLbl || nextLbl === opt.label) return;
            if (cf.options.some((o) => o.id !== opt.id && o.label === nextLbl)) {
              renameIn.value = opt.label;
              return;
            }
            const wasSelected = cf.value === opt.label;
            opt.label = nextLbl;
            if (wasSelected) cf.value = nextLbl;
            renderCustomFields();
            renderOptions();
          };
          renameIn.addEventListener('blur', commitRename);
          renameIn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              commitRename();
              editingOptId = null;
              renderOptions();
            }
          });

          const swatchRow = el('div', 'cf-color-swatches');
          for (const hex of CF_TAG_COLORS) {
            const sw = el('button', 'cf-color-swatch');
            sw.type = 'button';
            sw.style.backgroundColor = hex;
            if ((opt.color || '').toLowerCase() === hex.toLowerCase()) {
              sw.classList.add('is-active');
            }
            sw.addEventListener('click', (e) => {
              e.stopPropagation();
              opt.color = hex;
              renderCustomFields();
              renderOptions();
            });
            swatchRow.appendChild(sw);
          }

          const rmOptBtn = el('button', 'cf-pop-menu-item cf-pop-danger', t('deleteBtn'));
          rmOptBtn.type = 'button';
          rmOptBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (cf.value === opt.label) cf.value = '';
            cf.options = cf.options.filter((o) => o.id !== opt.id);
            editingOptId = null;
            renderCustomFields();
            renderOptions();
            popApi.reposition();
          });

          editBox.append(renameIn, swatchRow, rmOptBtn);
          rowWrap.appendChild(editBox);
        }

        optsWrap.appendChild(rowWrap);
      }

      const exactExists =
        Boolean(q) && cf.options.some((o) => o.label === q);
      if (canEdit && q && !exactExists && cf.options.length < 50) {
        const createBtn = el(
          'button',
          'cf-pop-menu-item cf-select-create-btn',
          t('cfSelectCreateOption', { name: q })
        );
        createBtn.type = 'button';
        createBtn.addEventListener('click', () => createOptionAndSelect(q));
        optsWrap.appendChild(createBtn);
      }
    };

    searchIn.addEventListener('input', () => {
      editingOptId = null;
      renderOptions();
      popApi.reposition();
    });
    searchIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        const q = searchIn.value.trim();
        if (q) {
          createOptionAndSelect(q);
        }
      }
    });

    box.append(searchIn, optsWrap);
    const popApi = openAnchoredPopover(anchorEl, box);
    renderOptions();
    popApi.reposition();
    requestAnimationFrame(() => searchIn.focus());
  };

  const renderCustomFields = () => {
    cfList.innerHTML = '';
    let pendingAnchor = null;
    let pendingCf = null;
    let pendingIdx = -1;

    cfState.forEach((cf, idx) => {
      const row = el('div', 'cf-prop-row');

      // Left column: clickable property name (no type badge!)
      if (canEdit || cf.isAdded) {
        const nameBtn = el(
          'button',
          `cf-prop-name-btn${cf.label.trim() ? '' : ' is-placeholder'}`,
          cf.label.trim() || t('cfLabelPlaceholder')
        );
        nameBtn.type = 'button';
        nameBtn.title = cf.label.trim() || t('cfLabelPlaceholder');
        nameBtn.addEventListener('click', () => {
          openPropertyConfigPopover(nameBtn, cf, idx);
        });
        row.appendChild(nameBtn);
        if (openNamePopoverForId && cf.id === openNamePopoverForId) {
          pendingAnchor = nameBtn;
          pendingCf = cf;
          pendingIdx = idx;
        }
      } else {
        const nameStatic = el('div', 'cf-prop-name-static', cf.label.trim() || '—');
        nameStatic.title = cf.label.trim() || '';
        row.appendChild(nameStatic);
      }

      // Right column: Focalboard-style borderless-until-hover value cell
      const valCol = el('div', 'cf-prop-val');

      if (cf.type === 'select') {
        const matchedOpt = (cf.options || []).find((o) => o.label === cf.value);
        if (canEditValues) {
          const trigger = el('div', 'cf-select-trigger');
          trigger.tabIndex = 0;
          trigger.setAttribute('role', 'button');
          if (matchedOpt) {
            trigger.appendChild(
              createSelectPill(matchedOpt, {
                removable: true,
                onRemove: () => {
                  cf.value = '';
                  renderCustomFields();
                },
              })
            );
          } else {
            trigger.appendChild(el('span', 'cf-empty-placeholder', t('cfEmptyVal')));
          }
          trigger.addEventListener('click', () => openSelectPopover(trigger, cf));
          trigger.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openSelectPopover(trigger, cf);
            }
          });
          valCol.appendChild(trigger);
        } else {
          const roWrap = el('div', 'cf-select-readonly');
          if (matchedOpt) {
            roWrap.appendChild(createSelectPill(matchedOpt));
          } else if (cf.value) {
            roWrap.appendChild(
              createSelectPill({ label: cf.value, color: CF_TAG_COLORS[0] })
            );
          } else {
            roWrap.appendChild(el('span', 'cf-empty-placeholder', '—'));
          }
          valCol.appendChild(roWrap);
        }
      } else {
        const valIn = el('input', 'cf-prop-input');
        if (cf.type === 'date') {
          valIn.type = 'date';
        } else if (cf.type === 'datetime') {
          valIn.type = 'datetime-local';
        } else if (cf.type === 'url') {
          valIn.type = 'url';
          valIn.placeholder = 'https://...';
        } else {
          valIn.type = 'text';
          valIn.placeholder = t('cfEmptyVal');
        }
        valIn.value = cf.value;
        valIn.disabled = !canEditValues;
        valCol.appendChild(valIn);

        if (cf.type === 'url') {
          row.dataset.cfType = 'url';
          const linkA = el('a', 'icon-btn icon-btn-sm cf-ext-link', '↗');
          linkA.target = '_blank';
          linkA.rel = 'noopener noreferrer';
          linkA.title = t('cfOpenLink');
          linkA.setAttribute('aria-label', t('cfOpenLink'));
          const syncLink = () => {
            const v = (cf.value || '').trim();
            row.dataset.cfUrl = v;
            const valid = /^https?:\/\//i.test(v);
            linkA.href = valid ? v : '#';
            linkA.hidden = !valid;
          };
          syncLink();
          valIn.addEventListener('input', () => {
            cf.value = valIn.value;
            syncLink();
          });
          valIn.addEventListener('change', () => {
            cf.value = valIn.value;
            syncLink();
          });
          valCol.appendChild(linkA);
        } else {
          valIn.addEventListener('input', () => {
            cf.value = valIn.value;
          });
        }
      }

      row.appendChild(valCol);
      cfList.appendChild(row);
    });
    cfList.hidden = cfState.length === 0;
    // A member's "add property" offers the board's fields only: gone once the task has them all.
    if (addPropBtn && !canEdit) {
      addPropBtn.hidden = unusedBoardFields(board.board_fields, cfState).length === 0;
    }

    if (pendingAnchor && pendingCf) {
      openNamePopoverForId = null;
      requestAnimationFrame(() => {
        openPropertyConfigPopover(pendingAnchor, pendingCf, pendingIdx);
      });
    }
  };

  const offersKnownFields =
    canAddKnownFields && unusedBoardFields(board.board_fields, cfState).length > 0;

  if (canEdit || cfState.length > 0 || offersKnownFields) {
    cfSection.appendChild(cfList);

    if (canEdit || offersKnownFields) {
      addPropBtn = el('button', 'cf-add-prop-btn', t('cfAddPropBtn'));
      addPropBtn.type = 'button';
      addPropBtn.addEventListener('click', () => {
        const menu = el('div', 'cf-pop-panel cf-type-menu');
        const known = unusedBoardFields(board.board_fields, cfState);
        for (const field of known) {
          const item = el('button', 'cf-pop-menu-item cf-known-field', field.label);
          item.type = 'button';
          item.title = field.label;
          item.addEventListener('click', () => {
            cfState.push({ ...boardFieldEntry(field), isAdded: true });
            menuApi.close();
            renderCustomFields();
            // Straight on to the new field's value.
            cfList.querySelector('.cf-prop-row:last-child :is(.cf-select-trigger, .cf-prop-input)')?.focus();
          });
          menu.appendChild(item);
        }
        if (known.length && canEdit) menu.appendChild(el('div', 'cf-pop-sep'));
        for (const def of canEdit ? getCfTypes() : []) {
          const item = el(
            'button',
            'cf-pop-menu-item cf-new-field',
            known.length ? t('cfNewOfType', { type: def.label }) : def.label
          );
          item.type = 'button';
          item.addEventListener('click', () => {
            const newId = genCfId('cf');
            cfState.push({
              id: newId,
              label: def.defaultName,
              type: def.type,
              value: '',
              options: [],
              isNew: true,
            });
            openNamePopoverForId = newId;
            menuApi.close();
            renderCustomFields();
          });
          menu.appendChild(item);
        }
        const menuApi = openAnchoredPopover(addPropBtn, menu);
      });
      cfSection.appendChild(addPropBtn);
    }
    renderCustomFields();

    body.appendChild(cfSection);
  }

  // Per-Task Reminder Controls
  const remRow = el('div', 'form-row rem-section');
  remRow.appendChild(el('label', 'form-label', t('fieldReminder')));
  const remControls = el('div', 'rem-controls');
  const remChkLabel = el('label', 'tb-check');
  const remChk = el('input');
  remChk.type = 'checkbox';
  remChk.checked = task.reminder_enabled !== false;
  remChk.disabled = !canEdit;
  remChkLabel.append(remChk, el('span', '', t('reminderEnabledLabel')));

  const remNoteIn = el('input', 'form-input form-input-sm');
  remNoteIn.type = 'text';
  remNoteIn.value = task.reminder_note || '';
  remNoteIn.placeholder = t('reminderNotePlaceholder');
  remNoteIn.disabled = !canEdit;
  remControls.append(remChkLabel, remNoteIn);
  remRow.appendChild(remControls);
  body.appendChild(remRow);

  // Footer
  const footer = el('div', 'modal-footer modal-footer-split');
  const footerLeft = el('div', 'modal-footer-group');
  const footerRight = el('div', 'modal-footer-group');

  if (canEditValues && !canEdit) {
    const cancelBtn = el('button', 'btn btn-secondary', t('cancelBtn'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => close());
    const saveBtn = el('button', 'btn btn-primary', t('saveBtn'));
    saveBtn.type = 'submit';
    footerRight.append(cancelBtn, saveBtn);
  } else if (canEdit) {
    const archiveBtn = el('button', 'btn btn-danger-outline', t('archiveBtn'));
    archiveBtn.type = 'button';
    let armed = false;
    archiveBtn.addEventListener('click', async () => {
      if (!armed) {
        armed = true;
        const shortName =
          task.name.length > 14 ? `${task.name.slice(0, 14)}…` : task.name;
        archiveBtn.textContent = t('confirmArchiveBtn', { name: shortName });
        archiveBtn.classList.remove('btn-danger-outline');
        archiveBtn.classList.add('btn-danger');
        return;
      }
      archiveBtn.disabled = true;
      try {
        const res = await api.archiveTask(task.id);
        close();
        onArchived?.(res, task);
      } catch (err) {
        if (err?.error_code === 'BOARD_CONFLICT') {
          close();
          onBoardConflict?.(err);
          return;
        }
        armed = false;
        archiveBtn.textContent = t('archiveBtn');
        archiveBtn.classList.remove('btn-danger');
        archiveBtn.classList.add('btn-danger-outline');
        archiveBtn.disabled = false;
        showErr(err);
      }
    });
    footerLeft.appendChild(archiveBtn);

    if (isGroup) {
      const tplBtn = el('button', 'btn btn-secondary', t('saveAsTemplateBtn'));
      tplBtn.type = 'button';
      tplBtn.addEventListener('click', async () => {
        tplBtn.disabled = true;
        try {
          const res = await api.createTemplateFromGroup(task.id, nameInput.value.trim() || task.name);
          onTemplateSaved?.(res.template);
          onToast?.(t('templateSaved', { name: res.template?.name || task.name }), 'success');
        } catch (err) {
          showErr(err);
        } finally {
          tplBtn.disabled = false;
        }
      });
      footerLeft.appendChild(tplBtn);
    }

    const cancelBtn = el('button', 'btn btn-secondary', t('cancelBtn'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => close());

    const saveBtn = el('button', 'btn btn-primary', t('saveBtn'));
    saveBtn.type = 'submit';
    footerRight.append(cancelBtn, saveBtn);
  } else {
    if (isArchived && isAdminUser) {
      const restoreBtn = el('button', 'btn btn-primary', t('archiveUnarchiveBtn'));
      restoreBtn.type = 'button';
      restoreBtn.addEventListener('click', async () => {
        restoreBtn.disabled = true;
        try {
          const res = await api.unarchiveTask(task.id);
          close();
          onUnarchived?.(res, task);
        } catch (err) {
          if (err?.error_code === 'BOARD_CONFLICT') {
            close();
            onBoardConflict?.(err);
            return;
          }
          restoreBtn.disabled = false;
          showErr(err);
        }
      });

      const purgeBtn = el('button', 'btn btn-danger-outline', t('archivePurgeBtn'));
      purgeBtn.type = 'button';
      purgeBtn.addEventListener('click', async () => {
        const ok = await openConfirmModal({
          message: t('confirmPurgeTask', { name: task.name }),
          danger: true,
        });
        if (!ok) return;
        purgeBtn.disabled = true;
        try {
          const res = await api.deleteTask(task.id);
          close();
          onPurged?.(res, task);
        } catch (err) {
          if (err?.error_code === 'BOARD_CONFLICT') {
            close();
            onBoardConflict?.(err);
            return;
          }
          purgeBtn.disabled = false;
          showErr(err);
        }
      });
      footerLeft.append(restoreBtn, purgeBtn);
    }

    const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => close());
    footerRight.appendChild(closeBtn);
  }

  footer.append(footerLeft, footerRight);
  form.append(body, footer);
  dialog.append(header, form);
  overlay.appendChild(dialog);

  const close = pushModal(overlay, onClose);
  closeX.addEventListener('click', () => close());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!canEditValues) return;
    clearErr();

    if (!canEdit) {
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await api.updateTask(
          task.id,
          buildMemberTaskPatch({
            status: statusSelect.value,
            progress: progressAuto ? null : progressInput.value,
            note: noteInput.value,
            originalFields: task.custom_fields || [],
            editedFields: cfState,
            boardFields: board.board_fields || [],
          })
        );
        close();
        onSaved?.(res.tasks, res.task);
        onToast?.(t('taskUpdated'), 'success');
      } catch (err) {
        if (err?.error_code === 'BOARD_CONFLICT') {
          close();
          onBoardConflict?.(err);
          return;
        }
        showErr(err);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
      return;
    }

    const name = nameInput.value.trim();
    if (!name) {
      showErr(t('nameRequired'));
      return;
    }

    const dur = parseInt(durInput.value, 10);
    if (!Number.isInteger(dur) || dur < 1) {
      showErr({ error_code: 'INVALID_DURATION' });
      return;
    }

    const payload = {
      name,
      owner_id: Number(ownerSelect.value),
      status: statusSelect.value,
      start_date: startInput.value,
      duration_days: dur,
      note: noteInput.value,
      reminder_enabled: remChk.checked,
      reminder_note: remNoteIn.value.trim(),
      custom_fields: cfState
        .filter(
          (cf) =>
            (cf.label || '').trim() ||
            (cf.value || '').trim() ||
            (cf.type === 'select' && (cf.options || []).length > 0)
        )
        .map((cf) => {
          const item = {
            id: cf.id,
            label: (cf.label || '').trim() || cf.type,
            type: cf.type,
            value: (cf.value || '').trim(),
          };
          if (cf.type === 'select') {
            item.options = (cf.options || []).map((o) => ({
              id: o.id,
              label: (o.label || '').trim(),
              color: o.color || CF_TAG_COLORS[0],
            }));
          }
          return item;
        }),
    };
    if (!isGroup && typeSelect) {
      payload.type_id = Number(typeSelect.value);
    }
    if (!isGroup && milestoneChk) {
      payload.is_milestone = Boolean(milestoneChk.checked);
    }
    if (!progressAuto) {
      const pVal = parseInt(progressInput.value, 10);
      payload.progress = Number.isInteger(pVal) ? Math.max(0, Math.min(100, pVal)) : 0;
    }
    if (isGroup && shiftChildrenCheckbox) {
      payload.shift_children = shiftChildrenCheckbox.checked;
    }

    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await api.updateTask(task.id, payload);
      close();
      onSaved?.(res.tasks, res.task);
      onToast?.(t('taskUpdated'), 'success');
    } catch (err) {
      if (err?.error_code === 'BOARD_CONFLICT') {
        close();
        onBoardConflict?.(err);
        return;
      }
      showErr(err);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  if (canEdit) {
    nameInput.focus();
  } else if (canEditValues) {
    statusSelect.focus();
  }
}

