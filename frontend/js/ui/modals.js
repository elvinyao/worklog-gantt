// Modal dialogs: Confirm, Task Detail/Edit, Change Password, Admin Settings (4 tabs)

import { api } from '../core/api.js';
import { endIso, parseIsoDay } from '../core/calendar.js';
import {
  getKindLabel,
  getLang,
  getStatusInfo,
  getTypeName,
  t,
  translateError,
} from '../core/i18n.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

const modalStack = [];
let activePopoverCloser = null;

function setActivePopoverCloser(fn) {
  if (activePopoverCloser && activePopoverCloser !== fn) {
    const prev = activePopoverCloser;
    activePopoverCloser = null;
    prev();
  }
  activePopoverCloser = fn;
}

function getModalRoot() {
  return document.getElementById('modal-root');
}

function pushModal(overlay, onClose) {
  const root = getModalRoot();
  root.appendChild(overlay);
  const entry = { overlay, onClose };
  modalStack.push(entry);

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) {
      closeModal(entry);
    }
  });

  return () => closeModal(entry);
}

function closeModal(entry, { silent = false } = {}) {
  setActivePopoverCloser(null);
  const idx = modalStack.indexOf(entry);
  if (idx !== -1) modalStack.splice(idx, 1);
  entry.overlay.remove();
  if (!silent) {
    entry.onClose?.();
  }
}

export function closeAllModals({ silent = false } = {}) {
  setActivePopoverCloser(null);
  while (modalStack.length > 0) {
    closeModal(modalStack[modalStack.length - 1], { silent });
  }
}

export function hasOpenModal() {
  return modalStack.length > 0;
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (activePopoverCloser) {
      e.preventDefault();
      e.stopPropagation();
      setActivePopoverCloser(null);
      return;
    }
    if (modalStack.length > 0) {
      closeModal(modalStack[modalStack.length - 1]);
    }
  }
});

// Focalboard-style tag color palette (8 pastel tones with dark-theme safe contrast)
const CF_TAG_COLORS = [
  '#dbeafe', // Soft Blue
  '#d1fae5', // Mint
  '#fef3c7', // Amber
  '#ffedd5', // Peach
  '#ffe4e6', // Rose
  '#ede9fe', // Lavender
  '#fce7f3', // Pink
  '#e2e8f0', // Slate
];

function getTagTextColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return '#0f172a';
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 150 ? '#0f172a' : '#ffffff';
}

function genCfId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function getCfTypes() {
  return [
    { type: 'text', label: t('cfTypeText'), defaultName: t('cfTypeText') },
    { type: 'url', label: t('cfTypeUrl'), defaultName: t('cfTypeUrl') },
    { type: 'date', label: t('cfTypeDate'), defaultName: t('cfTypeDate') },
    { type: 'datetime', label: t('cfTypeDatetime'), defaultName: t('cfTypeDatetime') },
    { type: 'select', label: t('cfTypeSelect'), defaultName: t('cfDefaultSelectName') },
  ];
}

function openAnchoredPopover(anchorEl, contentEl, { onClose } = {}) {
  const pop = el('div', 'cf-popover');
  pop.appendChild(contentEl);
  getModalRoot().appendChild(pop);

  const position = () => {
    if (!anchorEl.isConnected) {
      close();
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    pop.style.top = '0px';
    pop.style.left = '0px';
    const pw = pop.offsetWidth || 240;
    const ph = pop.offsetHeight || 160;
    let left = rect.left;
    if (left + pw > vw - 12) left = Math.max(12, vw - pw - 12);
    let top = rect.bottom + 4;
    if (top + ph > vh - 12 && rect.top - ph - 4 >= 12) {
      top = rect.top - ph - 4;
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  };

  let closed = false;
  const onOutside = (e) => {
    if (closed) return;
    if (pop.contains(e.target) || anchorEl.contains(e.target)) return;
    close();
  };
  const onResize = () => position();

  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('resize', onResize);
    pop.remove();
    if (activePopoverCloser === close) activePopoverCloser = null;
    onClose?.();
  };

  setActivePopoverCloser(close);
  position();
  requestAnimationFrame(position);
  document.addEventListener('mousedown', onOutside, true);
  window.addEventListener('resize', onResize);
  return { pop, close, reposition: position };
}

// ---------------------------------------------------------------------------
// 1. Custom Confirm Dialog
// ---------------------------------------------------------------------------
export function openConfirmModal({ title, message, confirmLabel, danger = false }) {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay modal-overlay-top');
    const dialog = el('div', 'modal-dialog modal-sm');

    const header = el('div', 'modal-header');
    header.appendChild(el('h3', 'modal-title', title || t('confirmTitle')));
    const closeX = el('button', 'icon-btn modal-close', '×');
    closeX.type = 'button';
    header.appendChild(closeX);

    const body = el('div', 'modal-body');
    const msgP = el('p', 'confirm-msg', message);
    body.appendChild(msgP);

    const footer = el('div', 'modal-footer');
    const cancelBtn = el('button', 'btn btn-secondary', t('cancelBtn'));
    cancelBtn.type = 'button';
    const okBtn = el(
      'button',
      danger ? 'btn btn-danger' : 'btn btn-primary',
      confirmLabel || t('confirmOk')
    );
    okBtn.type = 'button';
    footer.append(cancelBtn, okBtn);

    dialog.append(header, body, footer);
    overlay.appendChild(dialog);

    let resolved = false;
    const finish = (val) => {
      if (resolved) return;
      resolved = true;
      close();
      resolve(val);
    };

    const close = pushModal(overlay, () => {
      if (!resolved) {
        resolved = true;
        resolve(false);
      }
    });

    closeX.addEventListener('click', () => finish(false));
    cancelBtn.addEventListener('click', () => finish(false));
    okBtn.addEventListener('click', () => finish(true));
    okBtn.focus();
  });
}

// ---------------------------------------------------------------------------
// 2. Task Detail / Edit Modal
// ---------------------------------------------------------------------------
export function openTaskModal({
  task,
  board,
  canEdit,
  isAdminUser = false,
  isArchived = false,
  onClose,
  onSaved,
  onArchived,
  onUnarchived,
  onPurged,
  onTemplateSaved,
  onToast,
}) {
  const holidaySet = new Set(board.holidays || []);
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
    el('h3', 'modal-title', canEdit ? t('taskEditTitle') : t('taskDetailTitle'))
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

  if (parentTask) {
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
  statusSelect.disabled = !canEdit;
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
  progressRange.disabled = !canEdit || progressAuto;

  const progressInput = el('input', 'form-input progress-num-input');
  progressInput.type = 'number';
  progressInput.min = '0';
  progressInput.max = '100';
  progressInput.step = '1';
  progressInput.value = String(initProg);
  progressInput.disabled = !canEdit || progressAuto;

  progressRange.addEventListener('input', () => {
    progressInput.value = progressRange.value;
  });
  progressInput.addEventListener('input', () => {
    const v = parseInt(progressInput.value, 10);
    if (Number.isInteger(v)) {
      progressRange.value = String(Math.max(0, Math.min(100, v)));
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
  const noteRow = el('div', 'form-row');
  noteRow.appendChild(el('label', 'form-label', t('fieldNote')));
  const noteInput = el('textarea', 'form-textarea');
  noteInput.rows = 3;
  noteInput.value = task.note || '';
  noteInput.disabled = !canEdit;
  noteRow.appendChild(noteInput);
  body.appendChild(noteRow);

  // Custom Fields (Focalboard-style 2-column properties + Select dropdown)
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

    const typeRow = el('div', 'cf-pop-type-row');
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
    const delBtn = el('button', 'cf-pop-menu-item cf-pop-danger', t('deleteBtn'));
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => {
      cfState.splice(idx, 1);
      popApi.close();
      renderCustomFields();
    });

    box.append(nameIn, typeRow, divider, delBtn);
    const popApi = openAnchoredPopover(anchorBtn, box);
    requestAnimationFrame(() => {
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

        optRow.append(pickBtn, moreBtn);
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
      if (q && !exactExists && cf.options.length < 50) {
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
      if (canEdit) {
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
        if (canEdit) {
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
        valIn.disabled = !canEdit;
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

    if (pendingAnchor && pendingCf) {
      openNamePopoverForId = null;
      requestAnimationFrame(() => {
        openPropertyConfigPopover(pendingAnchor, pendingCf, pendingIdx);
      });
    }
  };

  renderCustomFields();

  if (canEdit || cfState.length > 0) {
    cfSection.appendChild(cfList);

    if (canEdit) {
      const addPropBtn = el('button', 'cf-add-prop-btn', t('cfAddPropBtn'));
      addPropBtn.type = 'button';
      addPropBtn.addEventListener('click', () => {
        const menu = el('div', 'cf-pop-panel cf-type-menu');
        for (const def of getCfTypes()) {
          const item = el('button', 'cf-pop-menu-item', def.label);
          item.type = 'button';
          item.addEventListener('click', () => {
            const newId = genCfId('cf');
            cfState.push({
              id: newId,
              label: def.defaultName,
              type: def.type,
              value: '',
              options: [],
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

  if (canEdit) {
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
    if (!canEdit) return;
    clearErr();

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
      showErr(err);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  if (canEdit) {
    nameInput.focus();
  }
}

// ---------------------------------------------------------------------------
// 3. Change Own Password Modal
// ---------------------------------------------------------------------------
export function openPasswordModal({ onToast }) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-sm');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', t('changePasswordTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.appendChild(closeX);

  const form = el('form', 'modal-form');
  const body = el('div', 'modal-body');
  const errBox = el('div', 'form-error');
  errBox.hidden = true;
  body.appendChild(errBox);

  const curRow = el('div', 'form-row');
  curRow.appendChild(el('label', 'form-label', t('currentPassword')));
  const curInput = el('input', 'form-input');
  curInput.type = 'password';
  curInput.required = true;
  curInput.autocomplete = 'current-password';
  curRow.appendChild(curInput);

  const newRow = el('div', 'form-row');
  newRow.appendChild(el('label', 'form-label', t('newPassword')));
  const newInput = el('input', 'form-input');
  newInput.type = 'password';
  newInput.required = true;
  newInput.minLength = 4;
  newInput.autocomplete = 'new-password';
  newRow.appendChild(newInput);

  const confRow = el('div', 'form-row');
  confRow.appendChild(el('label', 'form-label', t('confirmPassword')));
  const confInput = el('input', 'form-input');
  confInput.type = 'password';
  confInput.required = true;
  confInput.minLength = 4;
  confInput.autocomplete = 'new-password';
  confRow.appendChild(confInput);

  body.append(curRow, newRow, confRow);

  const footer = el('div', 'modal-footer');
  const cancelBtn = el('button', 'btn btn-secondary', t('cancelBtn'));
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'btn btn-primary', t('saveBtn'));
  saveBtn.type = 'submit';
  footer.append(cancelBtn, saveBtn);

  form.append(body, footer);
  dialog.append(header, form);
  overlay.appendChild(dialog);

  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => close());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    if (newInput.value.length < 4) {
      errBox.textContent = t('passwordTooShort');
      errBox.hidden = false;
      return;
    }
    if (newInput.value !== confInput.value) {
      errBox.textContent = t('passwordMismatch');
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      await api.updateMyPassword(curInput.value, newInput.value);
      close();
      onToast?.(t('passwordUpdated'), 'success');
    } catch (err) {
      errBox.textContent = translateError(err);
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  curInput.focus();
}

// ---------------------------------------------------------------------------
// 4. Admin Management Modal (Users / Task Types / Holidays JSON / Backup)
// ---------------------------------------------------------------------------
export function openAdminModal({
  currentUser,
  board,
  isAdminUser = true,
  initialTab = null,
  uiScale = 'standard',
  onLanguageChange,
  onUiScaleChange,
  onBoardChanged,
  onBoardTasksUpdated,
  onRestored,
  onToast,
}) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el(
    'div',
    `modal-dialog modal-settings${isAdminUser ? '' : ' modal-settings-sm'}`
  );

  const navGroups = isAdminUser
    ? [
        {
          label: t('navGroupBoard'),
          items: [
            { id: 'users', icon: '👤', label: t('tabUsers') },
            { id: 'types', icon: '🏷', label: t('tabTaskTypes') },
            { id: 'holidays', icon: '📅', label: t('tabHolidays') },
            { id: 'templates', icon: '📋', label: t('tabTemplates') },
            { id: 'recurring', icon: '↻', label: t('tabRecurring') },
          ],
        },
        {
          label: t('navGroupSystem'),
          items: [
            { id: 'notifications', icon: '🔔', label: t('tabNotifications') },
            { id: 'archive', icon: '📦', label: t('tabArchive') },
            { id: 'backup', icon: '💾', label: t('tabBackup') },
            { id: 'audit', icon: '🛡', label: t('tabAudit') },
          ],
        },
        {
          label: t('navGroupPersonal'),
          items: [
            { id: 'general', icon: '🌐', label: t('tabGeneral') },
            { id: 'password', icon: '🔑', label: t('tabPassword') },
          ],
        },
      ]
    : [
        {
          label: t('navGroupPersonal'),
          items: [
            { id: 'general', icon: '🌐', label: t('tabGeneral') },
            { id: 'password', icon: '🔑', label: t('tabPassword') },
          ],
        },
      ];

  const allTabs = navGroups.flatMap((g) => g.items);

  // Left Vertical Sidebar
  const sidebar = el('aside', 'settings-sidebar');
  sidebar.appendChild(
    el('h3', 'settings-sidebar-title', isAdminUser ? t('adminModalTitle') : t('settingsModalTitle'))
  );
  const navEl = el('nav', 'settings-nav');

  const defaultTab = isAdminUser ? 'users' : 'general';
  let activeTab =
    initialTab && allTabs.some((d) => d.id === initialTab) ? initialTab : defaultTab;
  const tabButtons = new Map();

  for (const grp of navGroups) {
    const grpEl = el('div', 'settings-nav-group');
    grpEl.appendChild(el('div', 'settings-nav-label', grp.label));
    for (const def of grp.items) {
      const btn = el('button', 'settings-nav-btn');
      btn.type = 'button';
      btn.dataset.tab = def.id;
      btn.append(el('span', 'settings-nav-icon', def.icon), el('span', '', def.label));
      btn.addEventListener('click', () => {
        if (activeTab === def.id) return;
        activeTab = def.id;
        renderActiveTab();
      });
      tabButtons.set(def.id, btn);
      grpEl.appendChild(btn);
    }
    navEl.appendChild(grpEl);
  }
  sidebar.appendChild(navEl);

  // Right Content Pane
  const mainPane = el('section', 'settings-main');
  const pageHead = el('div', 'settings-page-head');
  const titleWrap = el('div', 'settings-page-title-wrap');
  const pageTitle = el('h3', 'settings-page-title', '');
  const pageBadge = el('span', 'settings-count-badge', '');
  pageBadge.hidden = true;
  titleWrap.append(pageTitle, pageBadge);

  const pageHeadRight = el('div', 'settings-page-actions');
  const pageActionsSlot = el('div', 'settings-page-actions');
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  closeX.title = t('closeBtn');
  pageHeadRight.append(pageActionsSlot, closeX);
  pageHead.append(titleWrap, pageHeadRight);

  const tabContent = el('div', 'settings-page-body');
  const statusErr = el('div', 'form-error');
  statusErr.hidden = true;

  const setErr = (err) => {
    if (!err) {
      statusErr.hidden = true;
      statusErr.textContent = '';
    } else {
      statusErr.textContent = translateError(err);
      statusErr.hidden = false;
    }
  };

  const setPageHeader = ({ count = null, actions = [] } = {}) => {
    if (count !== null && count !== undefined) {
      pageBadge.textContent = String(count);
      pageBadge.hidden = false;
    } else {
      pageBadge.hidden = true;
    }
    pageActionsSlot.innerHTML = '';
    for (const node of actions) {
      if (node) pageActionsSlot.appendChild(node);
    }
  };

  mainPane.append(pageHead, tabContent);
  dialog.append(sidebar, mainPane);
  overlay.appendChild(dialog);

  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());

  async function renderActiveTab() {
    for (const [id, btn] of tabButtons.entries()) {
      btn.classList.toggle('is-active', id === activeTab);
    }
    const curDef = allTabs.find((d) => d.id === activeTab);
    pageTitle.textContent = curDef ? curDef.label : '';
    setPageHeader({ count: null, actions: [] });
    setErr(null);
    tabContent.innerHTML = '';
    tabContent.appendChild(statusErr);

    if (activeTab === 'users') {
      await renderUsersTab();
    } else if (activeTab === 'types') {
      await renderTypesTab();
    } else if (activeTab === 'holidays') {
      await renderHolidaysTab();
    } else if (activeTab === 'templates') {
      await renderTemplatesPanel(tabContent, {
        board,
        currentUser,
        setErr,
        setPageHeader,
        onApplied: async () => {
          close();
          await onBoardChanged?.();
        },
        onToast,
      });
    } else if (activeTab === 'recurring') {
      await renderRecurringPanel(tabContent, {
        board,
        currentUser,
        setErr,
        setPageHeader,
        onBoardTasksUpdated: (tasks) => onBoardTasksUpdated?.(tasks),
        onToast,
      });
    } else if (activeTab === 'notifications') {
      await renderNotificationsTab();
    } else if (activeTab === 'archive') {
      await renderArchiveTab();
    } else if (activeTab === 'backup') {
      await renderBackupTab();
    } else if (activeTab === 'general') {
      renderGeneralTab();
    } else if (activeTab === 'password') {
      renderPasswordTab();
    } else if (activeTab === 'audit') {
      await renderAuditTab();
    }
  }

  function renderGeneralTab() {
    const langCard = el('div', 'settings-row-card');
    langCard.appendChild(el('span', 'settings-form-title', t('labelLanguage')));
    const langWrap = el('div', 'lang-switch');
    for (const [code, label] of [['ja', '日本語'], ['zh', '中文']]) {
      const btn = el('button', `lang-btn${getLang() === code ? ' is-active' : ''}`, label);
      btn.type = 'button';
      btn.dataset.lang = code;
      btn.addEventListener('click', () => {
        if (getLang() === code) return;
        onLanguageChange?.(code);
        close();
        openAdminModal({
          currentUser,
          board,
          isAdminUser,
          initialTab: 'general',
          uiScale,
          onLanguageChange,
          onUiScaleChange,
          onBoardChanged,
          onBoardTasksUpdated,
          onRestored,
          onToast,
        });
      });
      langWrap.appendChild(btn);
    }
    langCard.appendChild(langWrap);
    tabContent.appendChild(langCard);

    const sizeCard = el('div', 'settings-row-card');
    sizeCard.appendChild(el('span', 'settings-form-title', t('labelDisplaySize')));
    const sizeWrap = el('div', 'scale-switch ui-scale-switch');
    const sizeOpts = [
      ['compact', t('uiScaleCompact')],
      ['standard', t('uiScaleStandard')],
      ['large', t('uiScaleLarge')],
    ];
    for (const [key, label] of sizeOpts) {
      const btn = el(
        'button',
        `scale-btn ui-scale-btn${uiScale === key ? ' is-active' : ''}`,
        label
      );
      btn.type = 'button';
      btn.dataset.uiScale = key;
      btn.setAttribute('aria-pressed', String(uiScale === key));
      btn.addEventListener('click', () => {
        if (uiScale === key) return;
        uiScale = key;
        sizeWrap.querySelectorAll('.ui-scale-btn').forEach((node) => {
          const active = node.dataset.uiScale === key;
          node.classList.toggle('is-active', active);
          node.setAttribute('aria-pressed', String(active));
        });
        onUiScaleChange?.(key);
      });
      sizeWrap.appendChild(btn);
    }
    sizeCard.appendChild(sizeWrap);
    tabContent.appendChild(sizeCard);
  }

  function renderPasswordTab() {
    const form = el('form', 'settings-form-card');
    form.style.maxWidth = '440px';

    const curField = el('label', 'settings-field');
    curField.appendChild(el('span', 'settings-field-label', t('currentPassword')));
    const curInput = el('input', 'form-input');
    curInput.type = 'password';
    curInput.required = true;
    curInput.autocomplete = 'current-password';
    curField.appendChild(curInput);

    const newField = el('label', 'settings-field');
    newField.appendChild(el('span', 'settings-field-label', t('newPassword')));
    const newInput = el('input', 'form-input');
    newInput.type = 'password';
    newInput.required = true;
    newInput.minLength = 4;
    newInput.autocomplete = 'new-password';
    newField.appendChild(newInput);

    const confField = el('label', 'settings-field');
    confField.appendChild(el('span', 'settings-field-label', t('confirmPassword')));
    const confInput = el('input', 'form-input');
    confInput.type = 'password';
    confInput.required = true;
    confInput.minLength = 4;
    confInput.autocomplete = 'new-password';
    confField.appendChild(confInput);

    const acts = el('div', 'settings-form-actions');
    const submitBtn = el('button', 'btn btn-primary btn-sm', t('saveBtn'));
    submitBtn.type = 'submit';
    acts.appendChild(submitBtn);
    form.append(curField, newField, confField, acts);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      setErr(null);
      if (newInput.value.length < 4) {
        setErr(t('passwordTooShort'));
        return;
      }
      if (newInput.value !== confInput.value) {
        setErr(t('passwordMismatch'));
        return;
      }
      submitBtn.disabled = true;
      try {
        await api.updateMyPassword(curInput.value, newInput.value);
        curInput.value = '';
        newInput.value = '';
        confInput.value = '';
        onToast?.(t('passwordUpdated'), 'success');
      } catch (err) {
        setErr(err);
      } finally {
        submitBtn.disabled = false;
      }
    });
    tabContent.appendChild(form);
  }

  async function renderAuditTab() {
    try {
      const res = await api.listAuditLogs(100);
      const logs = res.logs || [];
      if (logs.length === 0) {
        setPageHeader({ count: 0 });
        tabContent.appendChild(el('div', 'empty-state', t('auditEmpty')));
        return;
      }

      const filterInput = el('input', 'form-input form-input-sm audit-filter-input');
      filterInput.type = 'search';
      filterInput.placeholder = t('auditFilterPlaceholder');
      setPageHeader({ count: logs.length, actions: [filterInput] });

      const tableWrap = el('div', 'admin-table-wrap');
      const table = el('table', 'admin-table');
      const thead = el('thead');
      const hr = el('tr');
      for (const lbl of [
        t('auditTime'),
        t('auditUser'),
        t('auditIp'),
        t('auditAction'),
        t('auditTarget'),
      ]) {
        hr.appendChild(el('th', '', lbl));
      }
      thead.appendChild(hr);
      const tbody = el('tbody');
      table.append(thead, tbody);
      tableWrap.appendChild(table);
      tabContent.appendChild(tableWrap);

      const renderRows = () => {
        const q = filterInput.value.trim().toLowerCase();
        const filtered = q
          ? logs.filter((lg) =>
              `${lg.username || ''} ${lg.ip_address || ''} ${lg.action || ''} ${lg.target_name || lg.target_id || ''}`
                .toLowerCase()
                .includes(q)
            )
          : logs;
        pageBadge.textContent = String(filtered.length);
        tbody.innerHTML = '';
        for (const lg of filtered) {
          const tr = el('tr');
          tr.appendChild(
            el('td', 'mono', String(lg.created_at || '').replace('T', ' ').slice(0, 19))
          );
          tr.appendChild(el('td', '', lg.username || ''));
          tr.appendChild(el('td', 'mono', lg.ip_address || '—'));
          const tdAct = el('td');
          tdAct.appendChild(el('span', 'code-pill', lg.action || ''));
          tr.appendChild(tdAct);
          tr.appendChild(el('td', '', lg.target_name || lg.target_id || ''));
          tbody.appendChild(tr);
        }
      };

      filterInput.addEventListener('input', renderRows);
      renderRows();
    } catch (err) {
      setErr(err);
    }
  }

  // --- Tab 1: Users ---
  let showAddUserForm = false;
  async function renderUsersTab() {
    let users = [];
    try {
      const res = await api.listUsers();
      users = res.users || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const toggleAddBtn = el(
      'button',
      `btn btn-xs ${showAddUserForm ? 'btn-secondary' : 'btn-primary'}`,
      showAddUserForm ? t('cancelBtn') : t('userAddBtn')
    );
    toggleAddBtn.type = 'button';
    toggleAddBtn.addEventListener('click', () => {
      showAddUserForm = !showAddUserForm;
      renderActiveTab();
    });
    setPageHeader({ count: users.length, actions: [toggleAddBtn] });

    const wrap = el('div', 'admin-section');

    // Toggleable labeled Add User form card
    if (showAddUserForm) {
      const addBox = el('form', 'settings-form-card');
      const fHead = el('div', 'settings-form-head');
      fHead.appendChild(el('span', 'settings-form-title', t('userNewTitle')));
      addBox.appendChild(fHead);

      const grid = el('div', 'settings-form-grid-3');

      const uField = el('label', 'settings-field');
      uField.appendChild(el('span', 'settings-field-label', t('colUsername')));
      const uIn = el('input', 'form-input form-input-sm');
      uIn.placeholder = t('colUsername');
      uIn.required = true;
      uField.appendChild(uIn);

      const dField = el('label', 'settings-field');
      dField.appendChild(el('span', 'settings-field-label', t('colDisplayName')));
      const dIn = el('input', 'form-input form-input-sm');
      dIn.placeholder = t('colDisplayName');
      dIn.required = true;
      dField.appendChild(dIn);

      const pField = el('label', 'settings-field');
      pField.appendChild(el('span', 'settings-field-label', t('password')));
      const pIn = el('input', 'form-input form-input-sm');
      pIn.type = 'password';
      pIn.placeholder = t('password');
      pIn.required = true;
      pField.appendChild(pIn);

      const hField = el('label', 'settings-field');
      hField.appendChild(el('span', 'settings-field-label', t('colChatHandle')));
      const hIn = el('input', 'form-input form-input-sm mono');
      hIn.placeholder = t('chatHandlePlaceholder');
      hField.appendChild(hIn);

      const rField = el('label', 'settings-field');
      rField.appendChild(el('span', 'settings-field-label', t('colRole')));
      const rSel = el('select', 'form-select form-select-sm');
      const rU = el('option', '', t('roleUser'));
      rU.value = 'user';
      const rA = el('option', '', t('roleAdmin'));
      rA.value = 'admin';
      rSel.append(rU, rA);
      rField.appendChild(rSel);

      const cField = el('label', 'settings-field');
      cField.appendChild(el('span', 'settings-field-label', t('colColor')));
      const cIn = el('input', 'color-input');
      cIn.type = 'color';
      cIn.value = '#0e9bd8';
      cField.appendChild(cIn);

      grid.append(uField, dField, pField, hField, rField, cField);

      const acts = el('div', 'settings-form-actions');
      const cancelBtn = el('button', 'btn btn-sm btn-secondary', t('cancelBtn'));
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        showAddUserForm = false;
        renderActiveTab();
      });
      const addBtn = el('button', 'btn btn-sm btn-primary', t('addBtn'));
      addBtn.type = 'submit';
      acts.append(cancelBtn, addBtn);

      addBox.append(grid, acts);

      addBox.addEventListener('submit', async (e) => {
        e.preventDefault();
        setErr(null);
        addBtn.disabled = true;
        try {
          await api.createUser({
            username: uIn.value.trim(),
            display_name: dIn.value.trim(),
            chat_handle: hIn.value.trim().replace(/^@+/, ''),
            password: pIn.value,
            role: rSel.value,
            color: cIn.value,
          });
          showAddUserForm = false;
          onToast?.(t('userCreated'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        } finally {
          addBtn.disabled = false;
        }
      });

      wrap.appendChild(addBox);
    }

    const tableWrap = el('div', 'admin-table-wrap');
    const table = el('table', 'admin-table');
    table.innerHTML = `
      <thead>
        <tr>
          <th>${t('colUsername')}</th>
          <th>${t('colDisplayName')}</th>
          <th>${t('colChatHandle')}</th>
          <th>${t('colColor')}</th>
          <th>${t('colRole')}</th>
          <th>${t('colResetPassword')}</th>
          <th>${t('colActions')}</th>
        </tr>
      </thead>
    `;
    const tbody = el('tbody');

    for (const u of users) {
      const tr = el('tr');
      const tdUser = el('td', 'mono', u.username);

      const tdName = el('td');
      const nameIn = el('input', 'form-input form-input-sm');
      nameIn.value = u.display_name;
      tdName.appendChild(nameIn);

      const tdHandle = el('td');
      const handleIn = el('input', 'form-input form-input-sm mono');
      handleIn.value = u.chat_handle || '';
      handleIn.placeholder = t('chatHandlePlaceholder');
      tdHandle.appendChild(handleIn);

      const tdColor = el('td');
      const colorIn = el('input', 'color-input');
      colorIn.type = 'color';
      colorIn.value = u.color || '#0e9bd8';
      tdColor.appendChild(colorIn);

      const tdRole = el('td');
      const roleSel = el('select', 'form-select form-select-sm');
      const optAdmin = el('option', '', t('roleAdmin'));
      optAdmin.value = 'admin';
      const optUser = el('option', '', t('roleUser'));
      optUser.value = 'user';
      roleSel.append(optAdmin, optUser);
      roleSel.value = u.role;
      tdRole.appendChild(roleSel);

      const tdPw = el('td');
      const pwIn = el('input', 'form-input form-input-sm');
      pwIn.type = 'password';
      pwIn.placeholder = t('resetPasswordPlaceholder');
      tdPw.appendChild(pwIn);

      const tdAct = el('td', 'actions-cell');
      const saveBtn = el('button', 'btn btn-xs btn-primary', t('saveBtn'));
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', async () => {
        setErr(null);
        const payload = {
          display_name: nameIn.value.trim(),
          chat_handle: handleIn.value.trim().replace(/^@+/, ''),
          color: colorIn.value,
          role: roleSel.value,
        };
        if (pwIn.value.trim()) {
          payload.password = pwIn.value;
        }
        saveBtn.disabled = true;
        try {
          await api.updateUser(u.id, payload);
          pwIn.value = '';
          onToast?.(t('userUpdated'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        } finally {
          saveBtn.disabled = false;
        }
      });

      const delBtn = el('button', 'btn btn-xs btn-danger-outline', t('deleteBtn'));
      delBtn.type = 'button';
      if (u.id === currentUser.id) {
        delBtn.disabled = true;
      }
      delBtn.addEventListener('click', async () => {
        const ok = await openConfirmModal({
          message: t('confirmDeleteUser', { name: u.display_name || u.username }),
          danger: true,
        });
        if (!ok) return;
        setErr(null);
        try {
          await api.deleteUser(u.id);
          onToast?.(t('userDeleted'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        }
      });

      tdAct.append(saveBtn, delBtn);
      tr.append(tdUser, tdName, tdHandle, tdColor, tdRole, tdPw, tdAct);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    wrap.appendChild(tableWrap);
    tabContent.appendChild(wrap);
  }

  // --- Tab 2: Task Types ---
  let showAddTypeForm = false;
  async function renderTypesTab() {
    let types = [];
    try {
      const res = await api.listTaskTypes();
      types = res.task_types || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const toggleAddBtn = el(
      'button',
      `btn btn-xs ${showAddTypeForm ? 'btn-secondary' : 'btn-primary'}`,
      showAddTypeForm ? t('cancelBtn') : t('typeAddBtn')
    );
    toggleAddBtn.type = 'button';
    toggleAddBtn.addEventListener('click', () => {
      showAddTypeForm = !showAddTypeForm;
      renderActiveTab();
    });
    setPageHeader({ count: types.length, actions: [toggleAddBtn] });

    const wrap = el('div', 'admin-section');

    if (showAddTypeForm) {
      const addBox = el('form', 'settings-form-card');
      const fHead = el('div', 'settings-form-head');
      fHead.appendChild(el('span', 'settings-form-title', t('typeNewTitle')));
      addBox.appendChild(fHead);

      const grid = el('div', 'settings-form-grid-2');

      const jaField = el('label', 'settings-field');
      jaField.appendChild(el('span', 'settings-field-label', t('colNameJa')));
      const jaIn = el('input', 'form-input form-input-sm');
      jaIn.placeholder = t('colNameJa');
      jaIn.required = true;
      jaField.appendChild(jaIn);

      const zhField = el('label', 'settings-field');
      zhField.appendChild(el('span', 'settings-field-label', t('colNameZh')));
      const zhIn = el('input', 'form-input form-input-sm');
      zhIn.placeholder = t('colNameZh');
      zhIn.required = true;
      zhField.appendChild(zhIn);

      const cField = el('label', 'settings-field');
      cField.appendChild(el('span', 'settings-field-label', t('colColor')));
      const cIn = el('input', 'color-input');
      cIn.type = 'color';
      cIn.value = '#93c5fd';
      cField.appendChild(cIn);

      const sField = el('label', 'settings-field');
      sField.appendChild(el('span', 'settings-field-label', t('colSortOrder')));
      const sIn = el('input', 'form-input form-input-sm input-num-xs');
      sIn.type = 'number';
      sIn.value = String(types.length);
      sField.appendChild(sIn);

      grid.append(jaField, zhField, cField, sField);

      const acts = el('div', 'settings-form-actions');
      const cancelBtn = el('button', 'btn btn-sm btn-secondary', t('cancelBtn'));
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        showAddTypeForm = false;
        renderActiveTab();
      });
      const addBtn = el('button', 'btn btn-sm btn-primary', t('addBtn'));
      addBtn.type = 'submit';
      acts.append(cancelBtn, addBtn);

      addBox.append(grid, acts);

      addBox.addEventListener('submit', async (e) => {
        e.preventDefault();
        setErr(null);
        addBtn.disabled = true;
        try {
          await api.createTaskType({
            name_ja: jaIn.value.trim(),
            name_zh: zhIn.value.trim(),
            color: cIn.value,
            sort_order: parseInt(sIn.value, 10) || 0,
          });
          showAddTypeForm = false;
          onToast?.(t('typeCreated'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        } finally {
          addBtn.disabled = false;
        }
      });

      wrap.appendChild(addBox);
    }

    const tableWrap = el('div', 'admin-table-wrap');
    const table = el('table', 'admin-table');
    table.innerHTML = `
      <thead>
        <tr>
          <th>${t('colNameJa')}</th>
          <th>${t('colNameZh')}</th>
          <th>${t('colColor')}</th>
          <th>${t('colSortOrder')}</th>
          <th>${t('colActions')}</th>
        </tr>
      </thead>
    `;
    const tbody = el('tbody');

    for (const tp of types) {
      const tr = el('tr');

      const tdJa = el('td');
      const jaIn = el('input', 'form-input form-input-sm');
      jaIn.value = tp.name_ja;
      tdJa.appendChild(jaIn);

      const tdZh = el('td');
      const zhIn = el('input', 'form-input form-input-sm');
      zhIn.value = tp.name_zh;
      tdZh.appendChild(zhIn);

      const tdColor = el('td');
      const colorIn = el('input', 'color-input');
      colorIn.type = 'color';
      colorIn.value = tp.color || '#8ab4f8';
      tdColor.appendChild(colorIn);

      const tdSort = el('td');
      const sortIn = el('input', 'form-input form-input-sm input-num-xs');
      sortIn.type = 'number';
      sortIn.value = String(tp.sort_order ?? 0);
      tdSort.appendChild(sortIn);

      const tdAct = el('td', 'actions-cell');
      const saveBtn = el('button', 'btn btn-xs btn-primary', t('saveBtn'));
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', async () => {
        setErr(null);
        saveBtn.disabled = true;
        try {
          await api.updateTaskType(tp.id, {
            name_ja: jaIn.value.trim(),
            name_zh: zhIn.value.trim(),
            color: colorIn.value,
            sort_order: parseInt(sortIn.value, 10) || 0,
          });
          onToast?.(t('typeUpdated'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        } finally {
          saveBtn.disabled = false;
        }
      });

      const delBtn = el('button', 'btn btn-xs btn-danger-outline', t('deleteBtn'));
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        const ok = await openConfirmModal({
          message: t('confirmDeleteType', { name: getTypeName(tp) }),
          danger: true,
        });
        if (!ok) return;
        setErr(null);
        try {
          await api.deleteTaskType(tp.id);
          onToast?.(t('typeDeleted'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        }
      });

      tdAct.append(saveBtn, delBtn);
      tr.append(tdJa, tdZh, tdColor, tdSort, tdAct);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    wrap.appendChild(tableWrap);
    tabContent.appendChild(wrap);
  }

  // --- Tab 3: Structured Holidays (Statutory / Company + CSV + Google Sync) ---
  async function renderHolidaysTab() {
    let data = null;
    try {
      data = await api.getHolidays();
    } catch (err) {
      setErr(err);
      return;
    }

    let statutory = (data.statutory || []).map((x) => ({ ...x }));
    let company = (data.company || []).map((x) => ({ ...x }));
    let activeListKind = 'statutory';
    let rawJsonMode = false;

    const wrap = el('div', 'admin-section');

    // Top bar: Statutory/Company segmented toggle + CSV upload + Google Sync + JSON toggle
    const topBar = el('div', 'holidays-top-bar');
    const subSwitch = el('div', 'scale-switch');
    const btnStat = el('button', 'scale-btn is-active', `${t('holidaysStatutory')} (${statutory.length})`);
    btnStat.type = 'button';
    const btnComp = el('button', 'scale-btn', `${t('holidaysCompany')} (${company.length})`);
    btnComp.type = 'button';
    subSwitch.append(btnStat, btnComp);

    const actions = el('div', 'holidays-top-actions');
    const csvInput = el('input');
    csvInput.type = 'file';
    csvInput.accept = '.csv,text/csv';
    csvInput.hidden = true;
    const csvBtn = el('button', 'btn btn-sm btn-secondary', t('importCsvBtn'));
    csvBtn.type = 'button';
    csvBtn.addEventListener('click', () => csvInput.click());

    csvInput.addEventListener('change', async () => {
      const file = csvInput.files?.[0];
      csvInput.value = '';
      if (!file) return;
      setErr(null);
      csvBtn.disabled = true;
      try {
        const res = await api.importHolidaysCsv(file, 'auto');
        statutory = (res.statutory || []).map((x) => ({ ...x }));
        company = (res.company || []).map((x) => ({ ...x }));
        onToast?.(t('csvImported', { count: res.imported_count ?? 0 }), 'success');
        await onBoardChanged?.();
        renderList();
      } catch (err) {
        setErr(err);
      } finally {
        csvBtn.disabled = false;
      }
    });

    const syncBtn = el('button', 'btn btn-sm btn-secondary', t('syncGoogleBtn'));
    syncBtn.type = 'button';
    syncBtn.addEventListener('click', async () => {
      setErr(null);
      syncBtn.disabled = true;
      try {
        const res = await api.syncGoogleHolidays();
        statutory = (res.statutory || []).map((x) => ({ ...x }));
        company = (res.company || []).map((x) => ({ ...x }));
        onToast?.(t('googleSynced', { count: res.synced_count ?? statutory.length }), 'success');
        await onBoardChanged?.();
        renderList();
      } catch (err) {
        setErr(err);
      } finally {
        syncBtn.disabled = false;
      }
    });

    const rawToggleBtn = el('button', 'btn btn-sm btn-secondary', t('rawJsonBtn'));
    rawToggleBtn.type = 'button';
    rawToggleBtn.addEventListener('click', () => {
      rawJsonMode = !rawJsonMode;
      rawToggleBtn.classList.toggle('btn-primary-soft', rawJsonMode);
      rawToggleBtn.classList.toggle('btn-secondary', !rawJsonMode);
      renderList();
    });

    actions.append(csvInput, csvBtn, syncBtn, rawToggleBtn);
    topBar.append(subSwitch, actions);
    wrap.appendChild(topBar);

    const listHost = el('div', 'holidays-list-host');
    wrap.appendChild(listHost);

    // Inline add row (shown in structured mode)
    const addForm = el('form', 'admin-add-card');
    const addGrid = el('div', 'holiday-add-grid');
    const dateIn = el('input', 'form-input form-input-sm mono');
    dateIn.type = 'date';
    dateIn.required = true;
    const nameIn = el('input', 'form-input form-input-sm');
    nameIn.placeholder = t('holidayNamePlaceholder');
    const addBtn = el('button', 'btn btn-sm btn-primary', t('addBtn'));
    addBtn.type = 'submit';
    addGrid.append(dateIn, nameIn, addBtn);
    addForm.appendChild(addGrid);
    wrap.appendChild(addForm);

    const persistHolidays = async () => {
      setErr(null);
      try {
        const res = await api.saveHolidaysStructured(statutory, company);
        statutory = (res.statutory || []).map((x) => ({ ...x }));
        company = (res.company || []).map((x) => ({ ...x }));
        onToast?.(t('holidaysSaved'), 'success');
        await onBoardChanged?.();
        renderList();
      } catch (err) {
        setErr(err);
      }
    };

    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const d = dateIn.value;
      if (!d || parseIsoDay(d) === null) return;
      const nm = nameIn.value.trim();
      const list = activeListKind === 'statutory' ? statutory : company;
      const existing = list.find((item) => item.date === d);
      if (existing) existing.name = nm;
      else list.push({ date: d, name: nm });
      list.sort((a, b) => a.date.localeCompare(b.date));
      dateIn.value = '';
      nameIn.value = '';
      await persistHolidays();
    });

    const renderList = () => {
      btnStat.textContent = `${t('holidaysStatutory')} (${statutory.length})`;
      btnComp.textContent = `${t('holidaysCompany')} (${company.length})`;
      btnStat.classList.toggle('is-active', activeListKind === 'statutory');
      btnComp.classList.toggle('is-active', activeListKind === 'company');
      subSwitch.hidden = rawJsonMode;
      addForm.hidden = rawJsonMode;

      listHost.innerHTML = '';

      if (rawJsonMode) {
        const ta = el('textarea', 'form-textarea mono holidays-editor');
        ta.rows = 12;
        ta.spellcheck = false;
        ta.value = JSON.stringify({ statutory, company }, null, 2);
        const bar = el('div', 'holidays-actions');
        const saveRawBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
        saveRawBtn.type = 'button';
        saveRawBtn.addEventListener('click', async () => {
          setErr(null);
          try {
            const parsed = JSON.parse(ta.value);
            if (Array.isArray(parsed)) {
              const res = await api.saveHolidays(parsed);
              statutory = (res.statutory || []).map((x) => ({ ...x }));
              company = (res.company || []).map((x) => ({ ...x }));
            } else if (parsed && typeof parsed === 'object') {
              const res = await api.saveHolidaysStructured(
                parsed.statutory || [],
                parsed.company || []
              );
              statutory = (res.statutory || []).map((x) => ({ ...x }));
              company = (res.company || []).map((x) => ({ ...x }));
            } else {
              throw { error_code: 'INVALID_HOLIDAYS' };
            }
            onToast?.(t('holidaysSaved'), 'success');
            await onBoardChanged?.();
            renderList();
          } catch (err) {
            setErr(err?.error_code ? err : { error_code: 'INVALID_HOLIDAYS' });
          }
        });
        bar.append(el('div', 'flex-spacer'), saveRawBtn);
        listHost.append(ta, bar);
        return;
      }

      const list = activeListKind === 'statutory' ? statutory : company;
      if (list.length === 0) {
        listHost.appendChild(el('p', 'admin-help', t('noBackups')));
        return;
      }

      const tableWrap = el('div', 'admin-table-wrap holiday-table-scroll');
      const table = el('table', 'admin-table');
      const tbody = el('tbody');
      for (const item of list) {
        const tr = el('tr');
        tr.append(el('td', 'mono holiday-date-col', item.date), el('td', '', item.name || '—'));
        const tdAct = el('td', 'actions-cell holiday-act-col');
        const rmBtn = el('button', 'icon-btn icon-btn-sm', '×');
        rmBtn.type = 'button';
        rmBtn.title = t('deleteBtn');
        rmBtn.setAttribute('aria-label', t('deleteBtn'));
        rmBtn.addEventListener('click', async () => {
          if (activeListKind === 'statutory') {
            statutory = statutory.filter((x) => x.date !== item.date);
          } else {
            company = company.filter((x) => x.date !== item.date);
          }
          await persistHolidays();
        });
        tdAct.appendChild(rmBtn);
        tr.appendChild(tdAct);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      listHost.appendChild(tableWrap);
    };

    btnStat.addEventListener('click', () => {
      activeListKind = 'statutory';
      renderList();
    });
    btnComp.addEventListener('click', () => {
      activeListKind = 'company';
      renderList();
    });

    renderList();
    tabContent.appendChild(wrap);
  }

  // --- Tab 6: Notifications / Reminders (Mattermost Webhook Plugin) ---
  async function renderNotificationsTab() {
    let channels = [];
    let logs = [];
    try {
      const [chRes, logRes] = await Promise.all([
        api.listNotificationChannels(),
        api.listNotificationLogs(),
      ]);
      channels = chRes.channels || [];
      logs = logRes.logs || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const ch = channels[0] || {
      id: 'default_mattermost',
      plugin_type: 'mattermost',
      name: 'Mattermost',
      enabled: false,
      config: {},
      schedule_time: '09:00',
      days_before_end: 1,
      events: ['end_today', 'before_end', 'overdue'],
      template_text: '',
    };
    const cfg = ch.config || {};

    const wrap = el('div', 'admin-section');
    const form = el('form', 'admin-section');

    // Top bar: Plugin badge, global enable toggle, Test, Check Now, Save
    const topBar = el('div', 'holidays-top-bar');
    const leftCtl = el('div', 'holidays-top-actions');
    leftCtl.appendChild(el('span', 'badge badge-neutral', ch.name || 'Mattermost'));

    const enLabel = el('label', 'tb-check');
    const enChk = el('input');
    enChk.type = 'checkbox';
    enChk.checked = Boolean(ch.enabled);
    enLabel.append(enChk, el('span', '', t('notifEnabled')));
    leftCtl.appendChild(enLabel);

    const rightCtl = el('div', 'holidays-top-actions');
    const testBtn = el('button', 'btn btn-sm btn-secondary', t('notifTestBtn'));
    testBtn.type = 'button';
    const runBtn = el('button', 'btn btn-sm btn-secondary', t('notifRunBtn'));
    runBtn.type = 'button';
    const saveBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
    saveBtn.type = 'submit';
    rightCtl.append(testBtn, runBtn, saveBtn);
    topBar.append(leftCtl, rightCtl);
    form.appendChild(topBar);

    // Config Grid
    const cfgGrid = el('div', 'notif-cfg-grid');

    const whRow = el('div', 'form-row notif-wh-col');
    whRow.appendChild(el('label', 'form-label', t('notifWebhookUrl')));
    const whIn = el('input', 'form-input form-input-sm mono');
    whIn.type = 'url';
    whIn.placeholder = 'https://mattermost.example.com/hooks/...';
    whIn.value = cfg.webhook_url || '';
    whRow.appendChild(whIn);

    const timeRow = el('div', 'form-row');
    timeRow.appendChild(el('label', 'form-label', t('notifScheduleTime')));
    const timeIn = el('input', 'form-input form-input-sm mono');
    timeIn.type = 'time';
    timeIn.value = ch.schedule_time || '09:00';
    timeRow.appendChild(timeIn);

    const chanRow = el('div', 'form-row');
    chanRow.appendChild(el('label', 'form-label', t('notifChannel')));
    const chanIn = el('input', 'form-input form-input-sm');
    chanIn.value = cfg.channel || '';
    chanRow.appendChild(chanIn);

    const userRow = el('div', 'form-row');
    userRow.appendChild(el('label', 'form-label', t('notifUsername')));
    const userIn = el('input', 'form-input form-input-sm');
    userIn.value = cfg.username || '';
    userRow.appendChild(userIn);

    cfgGrid.append(whRow, timeRow, chanRow, userRow);
    form.appendChild(cfgGrid);

    // Trigger Events
    const evSet = new Set(ch.events || []);
    const eventsBar = el('div', 'notif-events-bar');

    const mkEventChk = (evKey, labelText, withDaysInput = false) => {
      const lbl = el('label', 'tb-check');
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = evSet.has(evKey);
      chk.dataset.eventKey = evKey;
      lbl.append(chk, el('span', '', labelText));
      if (withDaysInput) {
        const daysIn = el('input', 'form-input form-input-xs notif-days-in mono');
        daysIn.type = 'number';
        daysIn.min = '1';
        daysIn.max = '30';
        daysIn.value = String(ch.days_before_end || 1);
        daysIn.addEventListener('click', (e) => e.stopPropagation());
        lbl.appendChild(daysIn);
        return { lbl, chk, daysIn };
      }
      return { lbl, chk };
    };

    const evEndToday = mkEventChk('end_today', t('notifEventEndToday'));
    const evBeforeEnd = mkEventChk('before_end', t('notifEventBeforeEnd'), true);
    const evOverdue = mkEventChk('overdue', t('notifEventOverdue'));
    const evStartToday = mkEventChk('start_today', t('notifEventStartToday'));
    eventsBar.append(evEndToday.lbl, evBeforeEnd.lbl, evOverdue.lbl, evStartToday.lbl);
    form.appendChild(eventsBar);

    // Template + Placeholder chips + Live preview
    const tplRow = el('div', 'form-row');
    tplRow.appendChild(el('label', 'form-label', t('notifTemplate')));

    const chipsRow = el('div', 'notif-chips-row');
    const placeholders = [
      '{event}',
      '{task_name}',
      '{parent_info}',
      '{parent_name}',
      '{progress}',
      '{owner}',
      '{owner_mention}',
      '{start_date}',
      '{end_date}',
      '{duration}',
      '{reminder_note_line}',
      '{links_line}',
    ];

    const tplArea = el('textarea', 'form-textarea mono notif-tpl-area');
    tplArea.rows = 4;
    tplArea.value = ch.template_text || '';

    for (const ph of placeholders) {
      const chip = el('button', 'btn btn-xxs btn-secondary mono', ph);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        const start = tplArea.selectionStart ?? tplArea.value.length;
        const end = tplArea.selectionEnd ?? start;
        tplArea.value =
          tplArea.value.slice(0, start) + ph + tplArea.value.slice(end);
        tplArea.selectionStart = tplArea.selectionEnd = start + ph.length;
        tplArea.focus();
        triggerPreview();
      });
      chipsRow.appendChild(chip);
    }

    const previewBox = el('pre', 'notif-preview-box mono');
    previewBox.title = t('notifPreview');
    previewBox.setAttribute('aria-label', t('notifPreview'));
    tplRow.append(chipsRow, tplArea, previewBox);
    form.appendChild(tplRow);

    let prevTimer = null;
    const triggerPreview = () => {
      clearTimeout(prevTimer);
      prevTimer = setTimeout(async () => {
        try {
          const res = await api.previewNotification(ch.id, {
            template_text: tplArea.value,
            event_type: 'end_today',
          });
          previewBox.textContent = res.rendered_text || '';
        } catch {
          previewBox.textContent = '';
        }
      }, 220);
    };
    tplArea.addEventListener('input', triggerPreview);
    triggerPreview();

    const collectPayload = () => {
      const events = [];
      for (const item of [evEndToday, evBeforeEnd, evOverdue, evStartToday]) {
        if (item.chk.checked) events.push(item.chk.dataset.eventKey);
      }
      return {
        enabled: enChk.checked,
        schedule_time: timeIn.value || '09:00',
        days_before_end: Math.max(1, Math.min(30, parseInt(evBeforeEnd.daysIn.value, 10) || 1)),
        events,
        template_text: tplArea.value,
        config: {
          ...cfg,
          webhook_url: whIn.value.trim(),
          channel: chanIn.value.trim(),
          username: userIn.value.trim(),
          board_url: cfg.board_url || window.location.origin,
        },
      };
    };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      setErr(null);
      saveBtn.disabled = true;
      try {
        await api.updateNotificationChannel(ch.id, collectPayload());
        onToast?.(t('notifSaved'), 'success');
        await renderActiveTab();
      } catch (err) {
        setErr(err);
      } finally {
        saveBtn.disabled = false;
      }
    });

    testBtn.addEventListener('click', async () => {
      setErr(null);
      testBtn.disabled = true;
      try {
        await api.updateNotificationChannel(ch.id, collectPayload());
        await api.testNotification(ch.id, { event_type: 'end_today' });
        onToast?.(t('notifTestSent'), 'success');
        await renderActiveTab();
      } catch (err) {
        setErr(err);
      } finally {
        testBtn.disabled = false;
      }
    });

    runBtn.addEventListener('click', async () => {
      setErr(null);
      runBtn.disabled = true;
      try {
        const res = await api.runNotificationsNow();
        onToast?.(
          t('notifRunDone', {
            sent: res.sent ?? 0,
            failed: res.failed ?? 0,
            skipped: res.skipped ?? 0,
          }),
          'success'
        );
        await renderActiveTab();
      } catch (err) {
        setErr(err);
      } finally {
        runBtn.disabled = false;
      }
    });

    wrap.appendChild(form);

    // Recent Delivery Logs
    const logsCard = el('div', 'admin-card');
    logsCard.appendChild(el('h4', 'admin-sub-title', t('notifLogs')));
    if (logs.length === 0) {
      logsCard.appendChild(el('p', 'admin-help', t('notifNoLogs')));
    } else {
      const tableWrap = el('div', 'admin-table-wrap holiday-table-scroll');
      const table = el('table', 'admin-table');
      const tbody = el('tbody');
      for (const lg of logs.slice(0, 20)) {
        const tr = el('tr');
        const ts = (lg.sent_at || '').replace('T', ' ').slice(0, 16);
        const stBadge = el(
          'span',
          `badge ${lg.status === 'sent' ? 'badge-sent' : 'badge-failed'}`,
          lg.status
        );
        const tdSt = el('td');
        tdSt.appendChild(stBadge);
        const detailText = lg.error_detail || lg.message_preview || '';
        tr.append(
          el('td', 'mono', ts),
          el('td', 'mono', lg.event_type || ''),
          tdSt,
          el('td', 'notif-log-detail', detailText.slice(0, 120))
        );
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      logsCard.appendChild(tableWrap);
    }
    wrap.appendChild(logsCard);
    tabContent.appendChild(wrap);
  }

  // --- Tab 7: Archived Tasks ---
  async function renderArchiveTab() {
    let archived = [];
    try {
      const res = await api.listArchivedTasks();
      archived = res.tasks || [];
    } catch (err) {
      setErr(err);
      return;
    }

    setPageHeader({ count: archived.length });
    const wrap = el('div', 'admin-section');
    if (archived.length === 0) {
      wrap.appendChild(el('p', 'admin-help', t('archiveEmpty')));
      tabContent.appendChild(wrap);
      return;
    }

    const tableWrap = el('div', 'admin-table-wrap');
    const table = el('table', 'admin-table');
    table.innerHTML = `
      <thead>
        <tr>
          <th>${t('colTask')}</th>
          <th>${t('fieldStartDate')}</th>
          <th>${t('colDays')}</th>
          <th>${t('colArchivedAt')}</th>
          <th>${t('colActions')}</th>
        </tr>
      </thead>
    `;
    const tbody = el('tbody');
    for (const item of archived) {
      const tr = el('tr');
      const nameTd = el('td');
      nameTd.append(
        el('span', 'badge badge-neutral', getKindLabel(item.kind, item.parent_id)),
        document.createTextNode(` ${item.name}`)
      );
      const archAt = (item.archived_at || '').replace('T', ' ').slice(0, 16);
      tr.append(
        nameTd,
        el('td', 'mono', item.start_date),
        el('td', 'mono', `${item.duration_days}${t('daysUnit')}`),
        el('td', 'mono', archAt)
      );

      const tdAct = el('td', 'actions-cell');
      const unarchBtn = el('button', 'btn btn-xs btn-primary', t('archiveUnarchiveBtn'));
      unarchBtn.type = 'button';
      unarchBtn.addEventListener('click', async () => {
        setErr(null);
        unarchBtn.disabled = true;
        try {
          await api.unarchiveTask(item.id);
          onToast?.(t('taskRestored'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
          unarchBtn.disabled = false;
        }
      });

      const purgeBtn = el('button', 'btn btn-xs btn-danger-outline', t('archivePurgeBtn'));
      purgeBtn.type = 'button';
      purgeBtn.addEventListener('click', async () => {
        const ok = await openConfirmModal({
          message: t('confirmPurgeTask', { name: item.name }),
          danger: true,
        });
        if (!ok) return;
        setErr(null);
        try {
          await api.deleteTask(item.id);
          onToast?.(t('taskDeleted'), 'success');
          await onBoardChanged?.();
          await renderActiveTab();
        } catch (err) {
          setErr(err);
        }
      });

      tdAct.append(unarchBtn, purgeBtn);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    wrap.appendChild(tableWrap);
    tabContent.appendChild(wrap);
  }

  // --- Tab 4: Backup & Restore ---
  async function renderBackupTab() {
    let backups = [];
    try {
      const res = await api.listBackups();
      backups = res.backups || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const wrap = el('div', 'admin-section backup-section');

    // Manual Downloads + Run Rolling Backup
    const dlCard = el('div', 'admin-card');
    const btnRow = el('div', 'backup-btn-row');

    const dlDb = el('a', 'btn btn-sm btn-secondary', t('downloadDbBtn'));
    dlDb.href = api.backupDbUrl();
    dlDb.setAttribute('download', '');

    const dlJson = el('a', 'btn btn-sm btn-secondary', t('downloadJsonBtn'));
    dlJson.href = api.backupJsonUrl();
    dlJson.setAttribute('download', '');

    const runBtn = el('button', 'btn btn-sm btn-primary', t('runBackupNowBtn'));
    runBtn.type = 'button';
    runBtn.addEventListener('click', async () => {
      setErr(null);
      runBtn.disabled = true;
      try {
        await api.runBackupNow();
        onToast?.(t('backupRunSuccess'), 'success');
        await renderActiveTab();
      } catch (err) {
        setErr(err);
      } finally {
        runBtn.disabled = false;
      }
    });

    btnRow.append(dlDb, dlJson, runBtn);
    dlCard.appendChild(btnRow);
    wrap.appendChild(dlCard);

    // Rolling Backups List
    const listCard = el('div', 'admin-card');
    listCard.appendChild(el('h4', 'admin-sub-title', t('rollingBackupsTitle')));

    if (backups.length === 0) {
      listCard.appendChild(el('p', 'admin-help', t('noBackups')));
    } else {
      const tableWrap = el('div', 'admin-table-wrap');
      const table = el('table', 'admin-table');
      table.innerHTML = `
        <thead>
          <tr>
            <th>${t('colFilename')}</th>
            <th>${t('colBackupKind')}</th>
            <th>${t('colSize')}</th>
            <th>${t('colCreatedAt')}</th>
            <th>${t('colActions')}</th>
          </tr>
        </thead>
      `;
      const tbody = el('tbody');
      for (const b of backups) {
        const tr = el('tr');
        tr.append(
          el('td', 'mono', b.filename),
          el('td', '', b.kind || '—'),
          el('td', 'mono', formatBytes(b.size_bytes)),
          el('td', 'mono', b.created_at || '—')
        );
        const tdAct = el('td');
        const link = el('a', 'btn btn-xs btn-secondary', t('downloadBtn'));
        link.href = api.backupFileUrl(b.filename);
        link.setAttribute('download', b.filename);
        tdAct.appendChild(link);
        tr.appendChild(tdAct);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      listCard.appendChild(tableWrap);
    }
    wrap.appendChild(listCard);

    // Restore Section
    const restoreCard = el('div', 'admin-card restore-card');
    restoreCard.appendChild(el('h4', 'admin-sub-title', t('restoreTitle')));

    const restoreGrid = el('div', 'restore-grid');

    // Restore DB
    const dbBox = el('div', 'restore-item');
    const dbRow = el('div', 'restore-file-row');
    const dbInput = el('input', 'file-input');
    dbInput.type = 'file';
    dbInput.accept = '.db,.sqlite,.sqlite3';
    dbInput.title = t('restoreDbBtn');
    dbInput.setAttribute('aria-label', t('restoreDbBtn'));
    const dbBtn = el('button', 'btn btn-sm btn-danger', t('restoreDbBtn'));
    dbBtn.type = 'button';
    dbBtn.addEventListener('click', async () => {
      const file = dbInput.files?.[0];
      if (!file) {
        setErr(t('selectFileFirst'));
        return;
      }
      const ok = await openConfirmModal({
        message: t('confirmRestoreDb'),
        danger: true,
      });
      if (!ok) return;
      setErr(null);
      dbBtn.disabled = true;
      try {
        await api.restoreDb(file);
        close();
        onToast?.(t('restoreSuccess'), 'success');
        await onRestored?.();
      } catch (err) {
        setErr(err);
      } finally {
        dbBtn.disabled = false;
      }
    });
    dbRow.append(dbInput, dbBtn);
    dbBox.appendChild(dbRow);

    // Restore JSON
    const jsonBox = el('div', 'restore-item');
    const jsonRow = el('div', 'restore-file-row');
    const jsonInput = el('input', 'file-input');
    jsonInput.type = 'file';
    jsonInput.accept = '.json,application/json';
    jsonInput.title = t('restoreJsonBtn');
    jsonInput.setAttribute('aria-label', t('restoreJsonBtn'));
    const jsonBtn = el('button', 'btn btn-sm btn-danger', t('restoreJsonBtn'));
    jsonBtn.type = 'button';
    jsonBtn.addEventListener('click', async () => {
      const file = jsonInput.files?.[0];
      if (!file) {
        setErr(t('selectFileFirst'));
        return;
      }
      const ok = await openConfirmModal({
        message: t('confirmRestoreJson'),
        danger: true,
      });
      if (!ok) return;
      setErr(null);
      jsonBtn.disabled = true;
      try {
        await api.restoreJson(file);
        close();
        onToast?.(t('restoreSuccess'), 'success');
        await onRestored?.();
      } catch (err) {
        setErr(err);
      } finally {
        jsonBtn.disabled = false;
      }
    });
    jsonRow.append(jsonInput, jsonBtn);
    jsonBox.appendChild(jsonRow);

    restoreGrid.append(dbBox, jsonBox);
    restoreCard.appendChild(restoreGrid);
    wrap.appendChild(restoreCard);

    tabContent.appendChild(wrap);
  }

  renderActiveTab();
}

// ---------------------------------------------------------------------------
// 5. Shared Templates Panel + Standalone Modal
// ---------------------------------------------------------------------------
async function renderTemplatesPanel(
  container,
  { board, currentUser, setErr, setPageHeader = null, onApplied, onToast }
) {
  let templates = [];
  let editingTemplate = null;
  const todayIso = new Date().toISOString().slice(0, 10);

  const host = el('div', 'panel-host');
  container.appendChild(host);

  async function loadAndRender() {
    setErr(null);
    try {
      const res = await api.listTemplates();
      templates = res.templates || [];
    } catch (err) {
      setErr(err);
    }
    render();
  }

  function render() {
    host.innerHTML = '';

    if (editingTemplate) {
      if (setPageHeader) setPageHeader({ count: templates.length, actions: [] });
      renderEditor(editingTemplate);
      return;
    }

    const wrap = el('div', 'admin-section');
    const newBtn = el('button', 'btn btn-xs btn-primary', t('tplNewBtn'));
    newBtn.type = 'button';
    newBtn.addEventListener('click', () => {
      editingTemplate = {
        id: null,
        name: '',
        group_name: '',
        group_duration_days: 10,
        default_owner_id: currentUser?.id ?? null,
        note: '',
        children: [
          {
            name: '',
            type_id: board.task_types?.[0]?.id ?? null,
            owner_id: null,
            offset_working_days: 0,
            duration_days: 3,
            lane_index: 0,
            note: '',
          },
        ],
      };
      render();
    });

    if (setPageHeader) {
      setPageHeader({ count: templates.length, actions: [newBtn] });
    } else {
      const topBar = el('div', 'holidays-top-bar');
      topBar.append(el('div', 'flex-spacer'), newBtn);
      wrap.appendChild(topBar);
    }

    if (templates.length === 0) {
      wrap.appendChild(el('p', 'admin-help', t('tplEmpty')));
      host.appendChild(wrap);
      return;
    }

    for (const tpl of templates) {
      const card = el('div', 'admin-card tpl-card');

      const rowTop = el('div', 'tpl-card-head');
      const titleGroup = el('div', 'tpl-card-title-wrap');
      titleGroup.append(
        el('strong', 'tpl-card-name', tpl.name),
        el('span', 'badge badge-neutral', `${tpl.group_duration_days}${t('daysUnit')}`),
        el('span', 'badge badge-neutral', `${(tpl.children || []).length}`)
      );

      const actBtns = el('div', 'actions-cell');
      const editBtn = el('button', 'btn btn-xs btn-secondary', t('editBtn'));
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => {
        editingTemplate = {
          ...tpl,
          children: (tpl.children || []).map((c) => ({ ...c })),
        };
        render();
      });

      const delBtn = el('button', 'btn btn-xs btn-danger-outline', t('deleteBtn'));
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        setErr(null);
        try {
          await api.deleteTemplate(tpl.id);
          onToast?.(t('templateDeleted'), 'success');
          await loadAndRender();
        } catch (err) {
          setErr(err);
        }
      });
      actBtns.append(editBtn, delBtn);
      rowTop.append(titleGroup, actBtns);
      card.appendChild(rowTop);

      // Compact inline apply row: group name + start date + owner + Apply
      const applyForm = el('form', 'tpl-apply-row');
      const gNameIn = el('input', 'form-input form-input-sm');
      gNameIn.value = tpl.group_name;
      gNameIn.placeholder = t('tplGroupName');

      const startIn = el('input', 'form-input form-input-sm mono');
      startIn.type = 'date';
      startIn.value = todayIso;
      startIn.title = t('tplApplyStartDate');

      const ownerSel = el('select', 'form-select form-select-sm');
      for (const u of board.users || []) {
        const opt = el('option', '', u.display_name || u.username);
        opt.value = String(u.id);
        if (u.id === (tpl.default_owner_id ?? currentUser?.id)) opt.selected = true;
        ownerSel.appendChild(opt);
      }

      const applyBtn = el('button', 'btn btn-sm btn-primary', t('tplApplyBtn'));
      applyBtn.type = 'submit';
      applyForm.append(gNameIn, startIn, ownerSel, applyBtn);

      applyForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        setErr(null);
        applyBtn.disabled = true;
        try {
          const res = await api.applyTemplate(tpl.id, {
            start_date: startIn.value || undefined,
            group_name: gNameIn.value.trim() || tpl.group_name,
            owner_id: Number(ownerSel.value) || undefined,
          });
          onToast?.(t('templateApplied', { name: tpl.name }), 'success');
          await onApplied?.(res.tasks, res.group);
        } catch (err) {
          setErr(err);
          applyBtn.disabled = false;
        }
      });

      card.appendChild(applyForm);
      wrap.appendChild(card);
    }

    host.appendChild(wrap);
  }

  function renderEditor(draft) {
    const form = el('form', 'admin-section');

    const topGrid = el('div', 'form-grid-3');

    const nameRow = el('div', 'form-row');
    nameRow.appendChild(el('label', 'form-label', t('tplName')));
    const nameIn = el('input', 'form-input form-input-sm');
    nameIn.value = draft.name;
    nameIn.required = true;
    nameRow.appendChild(nameIn);

    const gNameRow = el('div', 'form-row');
    gNameRow.appendChild(el('label', 'form-label', t('tplGroupName')));
    const gNameIn = el('input', 'form-input form-input-sm');
    gNameIn.value = draft.group_name;
    gNameIn.required = true;
    gNameRow.appendChild(gNameIn);

    const gDurRow = el('div', 'form-row');
    gDurRow.appendChild(el('label', 'form-label', t('tplGroupDays')));
    const gDurIn = el('input', 'form-input form-input-sm');
    gDurIn.type = 'number';
    gDurIn.min = '1';
    gDurIn.value = String(draft.group_duration_days || 10);
    gDurIn.required = true;
    gDurRow.appendChild(gDurIn);

    topGrid.append(nameRow, gNameRow, gDurRow);
    form.appendChild(topGrid);

    const metaGrid = el('div', 'form-grid-2');
    const defOwnerRow = el('div', 'form-row');
    defOwnerRow.appendChild(el('label', 'form-label', t('fieldOwner')));
    const defOwnerSel = el('select', 'form-select form-select-sm');
    for (const u of board.users || []) {
      const opt = el('option', '', u.display_name || u.username);
      opt.value = String(u.id);
      if (u.id === (draft.default_owner_id ?? currentUser?.id)) opt.selected = true;
      defOwnerSel.appendChild(opt);
    }
    defOwnerRow.appendChild(defOwnerSel);

    const noteRow = el('div', 'form-row');
    noteRow.appendChild(el('label', 'form-label', t('fieldNote')));
    const noteIn = el('input', 'form-input form-input-sm');
    noteIn.value = draft.note || '';
    noteRow.appendChild(noteIn);

    metaGrid.append(defOwnerRow, noteRow);
    form.appendChild(metaGrid);

    const childList = el('div', 'tpl-children-list');
    const renderChildrenRows = () => {
      childList.innerHTML = '';
      draft.children.forEach((c, idx) => {
        const row = el('div', 'tpl-child-row');

        const cName = el('input', 'form-input form-input-sm');
        cName.placeholder = t('fieldName');
        cName.value = c.name || '';
        cName.required = true;
        cName.addEventListener('input', () => {
          c.name = cName.value;
        });

        const cType = el('select', 'form-select form-select-sm');
        for (const tp of board.task_types || []) {
          const opt = el('option', '', getTypeName(tp));
          opt.value = String(tp.id);
          if (tp.id === c.type_id) opt.selected = true;
          cType.appendChild(opt);
        }
        c.type_id = Number(cType.value) || null;
        cType.addEventListener('change', () => {
          c.type_id = Number(cType.value) || null;
        });

        const cOwner = el('select', 'form-select form-select-sm');
        const defOpt = el('option', '', '—');
        defOpt.value = '';
        cOwner.appendChild(defOpt);
        for (const u of board.users || []) {
          const opt = el('option', '', u.display_name || u.username);
          opt.value = String(u.id);
          if (u.id === c.owner_id) opt.selected = true;
          cOwner.appendChild(opt);
        }
        cOwner.addEventListener('change', () => {
          c.owner_id = cOwner.value ? Number(cOwner.value) : null;
        });

        const cOff = el('input', 'form-input form-input-sm input-num-xs');
        cOff.type = 'number';
        cOff.min = '0';
        cOff.title = t('tplOffset');
        cOff.placeholder = t('tplOffset');
        cOff.value = String(c.offset_working_days ?? 0);
        cOff.addEventListener('input', () => {
          c.offset_working_days = parseInt(cOff.value, 10) || 0;
        });

        const cDur = el('input', 'form-input form-input-sm input-num-xs');
        cDur.type = 'number';
        cDur.min = '1';
        cDur.title = t('colDays');
        cDur.value = String(c.duration_days ?? 1);
        cDur.addEventListener('input', () => {
          c.duration_days = parseInt(cDur.value, 10) || 1;
        });

        const cLane = el('input', 'form-input form-input-sm input-num-xs');
        cLane.type = 'number';
        cLane.min = '0';
        cLane.title = t('tplLane');
        cLane.value = String(c.lane_index ?? 0);
        cLane.addEventListener('input', () => {
          c.lane_index = parseInt(cLane.value, 10) || 0;
        });

        const rmBtn = el('button', 'icon-btn icon-btn-sm', '×');
        rmBtn.type = 'button';
        rmBtn.addEventListener('click', () => {
          draft.children.splice(idx, 1);
          renderChildrenRows();
        });

        row.append(cName, cType, cOwner, cOff, cDur, cLane, rmBtn);
        childList.appendChild(row);
      });
    };
    renderChildrenRows();

    const childBar = el('div', 'holidays-top-bar');
    childBar.appendChild(el('span', 'form-label', t('tplChildren')));
    const addChildBtn = el('button', 'btn btn-xs btn-secondary', t('tplAddChild'));
    addChildBtn.type = 'button';
    addChildBtn.addEventListener('click', () => {
      draft.children.push({
        name: '',
        type_id: board.task_types?.[0]?.id ?? null,
        owner_id: null,
        offset_working_days: 0,
        duration_days: 2,
        lane_index: draft.children.length,
        note: '',
      });
      renderChildrenRows();
    });
    childBar.appendChild(addChildBtn);

    const btnRow = el('div', 'holidays-top-bar');
    const backBtn = el('button', 'btn btn-sm btn-secondary', t('cancelBtn'));
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => {
      editingTemplate = null;
      setErr(null);
      render();
    });
    const saveBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
    saveBtn.type = 'submit';
    btnRow.append(backBtn, saveBtn);

    form.append(childBar, childList, btnRow);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      setErr(null);
      const payload = {
        name: nameIn.value.trim(),
        group_name: gNameIn.value.trim(),
        group_duration_days: parseInt(gDurIn.value, 10) || 1,
        default_owner_id: Number(defOwnerSel.value) || null,
        note: noteIn.value,
        children: draft.children.map((c) => ({
          name: (c.name || '').trim(),
          type_id: c.type_id ?? null,
          owner_id: c.owner_id ?? null,
          offset_working_days: parseInt(c.offset_working_days, 10) || 0,
          duration_days: parseInt(c.duration_days, 10) || 1,
          lane_index: parseInt(c.lane_index, 10) || 0,
          note: c.note || '',
        })),
      };
      saveBtn.disabled = true;
      try {
        if (draft.id) {
          await api.updateTemplate(draft.id, payload);
        } else {
          await api.createTemplate(payload);
        }
        editingTemplate = null;
        onToast?.(t('templateSaved', { name: payload.name }), 'success');
        await loadAndRender();
      } catch (err) {
        setErr(err);
        saveBtn.disabled = false;
      }
    });

    host.appendChild(form);
  }

  await loadAndRender();
}

export function openTemplatesModal({ board, currentUser, onApplied, onToast }) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-lg');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', t('templatesTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.appendChild(closeX);

  const body = el('div', 'modal-body');
  const errBox = el('div', 'form-error');
  errBox.hidden = true;
  body.appendChild(errBox);
  const setErr = (err) => {
    if (!err) {
      errBox.hidden = true;
      errBox.textContent = '';
    } else {
      errBox.textContent = translateError(err);
      errBox.hidden = false;
    }
  };

  dialog.append(header, body);
  overlay.appendChild(dialog);
  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());

  renderTemplatesPanel(body, {
    board,
    currentUser,
    setErr,
    onApplied: (tasks, group) => {
      close();
      onApplied?.(tasks, group);
    },
    onToast,
  });
}

// ---------------------------------------------------------------------------
// 6. Shared Recurring (Cron) Panel + Standalone Modal
// ---------------------------------------------------------------------------
async function renderRecurringPanel(
  container,
  { board, currentUser, setErr, setPageHeader = null, onBoardTasksUpdated, onToast }
) {
  let rules = [];
  let editingRule = null;
  let showForm = false;
  let deleteConfirmId = null;
  const host = el('div', 'panel-host');
  container.appendChild(host);

  const userMap = new Map((board.users || []).map((u) => [u.id, u]));
  const typeMap = new Map((board.task_types || []).map((tp) => [tp.id, tp]));
  const groupMap = new Map(
    (board.tasks || []).filter((x) => x.kind === 'group').map((g) => [g.id, g])
  );

  async function loadAndRender() {
    setErr(null);
    try {
      const res = await api.listRecurring();
      rules = res.rules || [];
    } catch (err) {
      setErr(err);
    }
    render();
  }

  function render() {
    host.innerHTML = '';
    const wrap = el('div', 'admin-section');

    const matBtn = el('button', 'btn btn-xs btn-secondary', t('recMaterializeBtn'));
    matBtn.type = 'button';
    matBtn.addEventListener('click', async () => {
      setErr(null);
      matBtn.disabled = true;
      try {
        const res = await api.materializeRecurring();
        onBoardTasksUpdated?.(res.tasks);
        onToast?.(t('recMaterialized', { count: res.created_count ?? 0 }), 'success');
        await loadAndRender();
      } catch (err) {
        setErr(err);
      } finally {
        matBtn.disabled = false;
      }
    });

    const addRuleToggle = el(
      'button',
      `btn btn-xs ${showForm ? 'btn-secondary' : 'btn-primary'}`,
      showForm ? t('cancelBtn') : t('recAddRuleBtn')
    );
    addRuleToggle.type = 'button';
    addRuleToggle.addEventListener('click', () => {
      showForm = !showForm;
      if (!showForm) editingRule = null;
      deleteConfirmId = null;
      render();
    });

    if (setPageHeader) {
      setPageHeader({ count: rules.length, actions: [matBtn, addRuleToggle] });
    } else {
      const topBar = el('div', 'holidays-top-bar');
      topBar.append(el('div', 'flex-spacer'), matBtn, addRuleToggle);
      wrap.appendChild(topBar);
    }

    // Collapsible / On-demand clean labeled form card
    if (showForm) {
      const draft = editingRule || {
        id: null,
        name: '',
        parent_id: null,
        type_id: board.task_types?.[0]?.id ?? null,
        owner_id: currentUser?.id ?? board.users?.[0]?.id,
        duration_days: 1,
        cron_expr: '0 9 * * 1',
        horizon_days: 90,
        enabled: true,
      };

      const form = el('form', 'settings-form-card');
      const formHead = el('div', 'settings-form-head');
      formHead.appendChild(
        el('span', 'settings-form-title', draft.id ? t('recEditRuleTitle') : t('recNewRuleTitle'))
      );

      const presetsRow = el('div', 'rec-presets');
      const presets = [
        { label: t('recPresetWeeklyMon'), expr: '0 9 * * 1' },
        { label: t('recPresetWeeklyFri'), expr: '0 9 * * 5' },
        { label: t('recPresetMonthly1'), expr: '0 9 1 * *' },
        { label: t('recPresetQuarterly'), expr: '0 9 1 1,4,7,10 *' },
      ];
      formHead.appendChild(presetsRow);
      form.appendChild(formHead);

      const grid1 = el('div', 'settings-form-grid-3');

      const nameField = el('label', 'settings-field');
      nameField.appendChild(el('span', 'settings-field-label', t('fieldName')));
      const nameIn = el('input', 'form-input form-input-sm');
      nameIn.placeholder = t('taskNamePlaceholder');
      nameIn.value = draft.name;
      nameIn.required = true;
      nameField.appendChild(nameIn);

      const targetField = el('label', 'settings-field');
      targetField.appendChild(el('span', 'settings-field-label', t('recTargetLabel')));
      const targetSel = el('select', 'form-select form-select-sm');
      const optTop = el('option', '', t('recTargetTop'));
      optTop.value = '';
      targetSel.appendChild(optTop);
      for (const g of (board.tasks || []).filter((x) => x.kind === 'group')) {
        const opt = el('option', '', t('targetChildOf', { name: g.name }));
        opt.value = g.id;
        if (g.id === draft.parent_id) opt.selected = true;
        targetSel.appendChild(opt);
      }
      targetField.appendChild(targetSel);

      const typeField = el('label', 'settings-field');
      typeField.appendChild(el('span', 'settings-field-label', t('fieldType')));
      const typeSel = el('select', 'form-select form-select-sm');
      for (const tp of board.task_types || []) {
        const opt = el('option', '', getTypeName(tp));
        opt.value = String(tp.id);
        if (tp.id === draft.type_id) opt.selected = true;
        typeSel.appendChild(opt);
      }
      typeField.appendChild(typeSel);

      const ownerField = el('label', 'settings-field');
      ownerField.appendChild(el('span', 'settings-field-label', t('fieldOwner')));
      const ownerSel = el('select', 'form-select form-select-sm');
      for (const u of board.users || []) {
        const opt = el('option', '', u.display_name || u.username);
        opt.value = String(u.id);
        if (u.id === draft.owner_id) opt.selected = true;
        ownerSel.appendChild(opt);
      }
      ownerField.appendChild(ownerSel);

      const durField = el('label', 'settings-field');
      durField.appendChild(el('span', 'settings-field-label', t('recDurationLabel')));
      const durIn = el('input', 'form-input form-input-sm');
      durIn.type = 'number';
      durIn.min = '1';
      durIn.value = String(draft.duration_days || 1);
      durField.appendChild(durIn);

      const horField = el('label', 'settings-field');
      horField.appendChild(el('span', 'settings-field-label', t('recHorizonLabel')));
      const horizonIn = el('input', 'form-input form-input-sm');
      horizonIn.type = 'number';
      horizonIn.min = '7';
      horizonIn.max = '365';
      horizonIn.value = String(draft.horizon_days || 90);
      horField.appendChild(horizonIn);

      grid1.append(nameField, targetField, typeField, ownerField, durField, horField);
      form.appendChild(grid1);

      const grid2 = el('div', 'settings-form-grid-3');
      grid2.style.alignItems = 'end';

      const cronField = el('label', 'settings-field settings-field-span-2');
      cronField.appendChild(el('span', 'settings-field-label', t('recCron')));
      const cronIn = el('input', 'form-input form-input-sm mono');
      cronIn.value = draft.cron_expr || '0 9 * * 1';
      cronIn.placeholder = '0 9 * * 1';
      cronIn.required = true;
      cronField.appendChild(cronIn);

      const formActs = el('div', 'settings-form-actions');
      const cancelBtn = el('button', 'btn btn-sm btn-secondary', t('cancelBtn'));
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => {
        showForm = false;
        editingRule = null;
        render();
      });
      const submitBtn = el(
        'button',
        'btn btn-sm btn-primary',
        draft.id ? t('saveBtn') : t('addBtn')
      );
      submitBtn.type = 'submit';
      formActs.append(cancelBtn, submitBtn);

      grid2.append(cronField, formActs);
      form.appendChild(grid2);

      const previewLine = el('div', 'rec-live-preview date-chip-list');
      let previewTimer = null;
      const triggerPreview = () => {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(async () => {
          const expr = cronIn.value.trim();
          if (!expr) {
            previewLine.innerHTML = '';
            return;
          }
          try {
            const res = await api.previewRecurring({
              cron_expr: expr,
              duration_days: Math.max(1, parseInt(durIn.value, 10) || 1),
              horizon_days: Math.max(7, parseInt(horizonIn.value, 10) || 90),
            });
            const occ = (res.occurrences || []).slice(0, 5);
            previewLine.classList.remove('is-invalid');
            previewLine.innerHTML = '';
            previewLine.appendChild(el('span', 'admin-help', `${t('recPreview')}:`));
            if (occ.length === 0) {
              previewLine.appendChild(el('span', 'admin-help', t('recNoRuns')));
            } else {
              for (const o of occ) {
                previewLine.appendChild(el('span', 'date-chip', o.scheduled_start_date));
              }
            }
          } catch (err) {
            previewLine.classList.add('is-invalid');
            previewLine.textContent = translateError(err);
          }
        }, 220);
      };

      for (const p of presets) {
        const chip = el('button', 'btn btn-xxs btn-secondary', p.label);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          cronIn.value = p.expr;
          triggerPreview();
        });
        presetsRow.appendChild(chip);
      }

      cronIn.addEventListener('input', triggerPreview);
      durIn.addEventListener('input', triggerPreview);
      horizonIn.addEventListener('input', triggerPreview);
      form.appendChild(previewLine);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        setErr(null);
        submitBtn.disabled = true;
        const payload = {
          name: nameIn.value.trim(),
          parent_id: targetSel.value || null,
          type_id: Number(typeSel.value) || null,
          owner_id: Number(ownerSel.value),
          duration_days: Math.max(1, parseInt(durIn.value, 10) || 1),
          cron_expr: cronIn.value.trim(),
          horizon_days: Math.max(7, parseInt(horizonIn.value, 10) || 90),
          enabled: draft.enabled ?? true,
        };
        try {
          if (draft.id) {
            const res = await api.updateRecurring(draft.id, payload);
            editingRule = null;
            showForm = false;
            onBoardTasksUpdated?.(res.tasks);
            onToast?.(t('recUpdated'), 'success');
          } else {
            const res = await api.createRecurring(payload);
            showForm = false;
            onBoardTasksUpdated?.(res.tasks);
            onToast?.(
              t('recCreated', { count: (res.created_tasks || []).length }),
              'success'
            );
          }
          await loadAndRender();
        } catch (err) {
          setErr(err);
          submitBtn.disabled = false;
        }
      });

      wrap.appendChild(form);
      triggerPreview();
    }

    if (rules.length === 0) {
      wrap.appendChild(el('p', 'admin-help', t('recEmpty')));
    } else {
      const tableWrap = el('div', 'admin-table-wrap');
      const table = el('table', 'admin-table');
      table.innerHTML = `
        <thead>
          <tr>
            <th>${t('recEnabled')}</th>
            <th>${t('colTask')}</th>
            <th>${t('colOwner')}</th>
            <th>${t('recScheduleCol')}</th>
            <th>${t('recPreview')}</th>
            <th>${t('colActions')}</th>
          </tr>
        </thead>
      `;
      const tbody = el('tbody');
      for (const r of rules) {
        const tr = el('tr');

        const tdEn = el('td');
        const sw = el('label', 'settings-switch');
        const chk = el('input');
        chk.type = 'checkbox';
        chk.checked = Boolean(r.enabled);
        chk.addEventListener('change', async () => {
          setErr(null);
          try {
            const res = await api.updateRecurring(r.id, { enabled: chk.checked });
            onBoardTasksUpdated?.(res.tasks);
            onToast?.(t('recUpdated'), 'success');
            await loadAndRender();
          } catch (err) {
            chk.checked = !chk.checked;
            setErr(err);
          }
        });
        sw.append(chk, el('span', 'settings-switch-track'));
        tdEn.appendChild(sw);

        const tdTask = el('td');
        tdTask.appendChild(el('div', 'rec-task-cell-title', r.name));
        const targetLabel = r.parent_id
          ? groupMap.get(r.parent_id)?.name || t('recTargetTop')
          : t('recTargetTop');
        const typeObj = typeMap.get(r.type_id);
        const subText = typeObj ? `${targetLabel} · ${getTypeName(typeObj)}` : targetLabel;
        tdTask.appendChild(el('div', 'rec-task-cell-sub', subText));

        const ownerObj = userMap.get(r.owner_id);
        const tdOwner = el('td');
        const ownerChip = el('span', 'lt-owner-chip');
        const dot = el('span', 'owner-dot');
        dot.style.backgroundColor = ownerObj?.color || '#64748b';
        ownerChip.append(dot, document.createTextNode(ownerObj?.display_name || '?'));
        tdOwner.appendChild(ownerChip);

        const tdSched = el('td');
        const schedWrap = el('div', 'date-chip-list');
        schedWrap.append(
          el('span', 'code-pill', r.cron_expr),
          el('span', 'admin-help', `${r.duration_days}${t('daysUnit')}`)
        );
        tdSched.appendChild(schedWrap);

        const tdNext = el('td');
        const nextRuns = (r.next_runs || []).slice(0, 3);
        if (nextRuns.length === 0) {
          tdNext.appendChild(el('span', 'admin-help', t('recNoRuns')));
        } else {
          const chips = el('div', 'date-chip-list');
          for (const o of nextRuns) {
            chips.appendChild(el('span', 'date-chip', o.scheduled_start_date));
          }
          tdNext.appendChild(chips);
        }

        const tdAct = el('td', 'actions-cell');
        const editBtn = el('button', 'btn btn-xs btn-secondary', t('editBtn'));
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
          editingRule = { ...r };
          showForm = true;
          deleteConfirmId = null;
          render();
        });

        const delBtn = el('button', 'btn btn-xs btn-danger-outline', t('deleteBtn'));
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          deleteConfirmId = deleteConfirmId === r.id ? null : r.id;
          render();
        });
        tdAct.append(editBtn, delBtn);
        tr.append(tdEn, tdTask, tdOwner, tdSched, tdNext, tdAct);
        tbody.appendChild(tr);

        // Contextual inline delete confirmation (replaces orphaned top checkbox!)
        if (deleteConfirmId === r.id) {
          const cTr = el('tr', 'rec-inline-confirm');
          const cTd = el('td');
          cTd.colSpan = 6;
          const inner = el('div', 'rec-inline-confirm-inner');
          const archLbl = el('label', 'tb-check');
          const archChk = el('input');
          archChk.type = 'checkbox';
          archChk.checked = true;
          archLbl.append(archChk, el('span', '', t('recArchiveFuture')));

          const btnGrp = el('div', 'actions-cell');
          const cCancel = el('button', 'btn btn-xs btn-secondary', t('cancelBtn'));
          cCancel.type = 'button';
          cCancel.addEventListener('click', () => {
            deleteConfirmId = null;
            render();
          });
          const cConfirm = el('button', 'btn btn-xs btn-danger', t('recDeleteConfirmBtn'));
          cConfirm.type = 'button';
          cConfirm.addEventListener('click', async () => {
            setErr(null);
            cConfirm.disabled = true;
            try {
              const res = await api.deleteRecurring(r.id, archChk.checked);
              if (editingRule?.id === r.id) {
                editingRule = null;
                showForm = false;
              }
              deleteConfirmId = null;
              onBoardTasksUpdated?.(res.tasks);
              onToast?.(t('recDeleted'), 'success');
              await loadAndRender();
            } catch (err) {
              setErr(err);
              cConfirm.disabled = false;
            }
          });
          btnGrp.append(cCancel, cConfirm);
          inner.append(archLbl, btnGrp);
          cTd.appendChild(inner);
          cTr.appendChild(cTd);
          tbody.appendChild(cTr);
        }
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      wrap.appendChild(tableWrap);
    }

    host.appendChild(wrap);
  }

  await loadAndRender();
}

export function openRecurringModal({ board, currentUser, onBoardTasksUpdated, onToast }) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-lg');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', t('recurringTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.appendChild(closeX);

  const body = el('div', 'modal-body');
  const errBox = el('div', 'form-error');
  errBox.hidden = true;
  body.appendChild(errBox);
  const setErr = (err) => {
    if (!err) {
      errBox.hidden = true;
      errBox.textContent = '';
    } else {
      errBox.textContent = translateError(err);
      errBox.hidden = false;
    }
  };

  dialog.append(header, body);
  overlay.appendChild(dialog);
  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());

  renderRecurringPanel(body, {
    board,
    currentUser,
    setErr,
    onBoardTasksUpdated,
    onToast,
  });
}

// ---------------------------------------------------------------------------
// 7. Confluence / Text Report Export Modal (Accessible to ALL Logged-In Users)
// ---------------------------------------------------------------------------
function reportStatusSymbol(status) {
  if (status === 'done') return '■';
  if (status === 'in_progress') return '◆';
  return '◇';
}

function formatShortDate(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const parts = iso.split('-');
  if (parts.length === 3) {
    return `${parts[1]}/${parts[2]}`;
  }
  return iso;
}

function buildReportText(board, { format, includeDone, includeCustom, filteredOnly, filter }) {
  const holidaySet = new Set(board.holidays || []);
  const userMap = new Map((board.users || []).map((u) => [u.id, u]));
  const tasks = board.tasks || [];

  const childrenByParent = new Map();
  for (const item of tasks) {
    if (item.parent_id) {
      if (!childrenByParent.has(item.parent_id)) {
        childrenByParent.set(item.parent_id, []);
      }
      childrenByParent.get(item.parent_id).push(item);
    }
  }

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

  const formatOwner = (ownerId) => {
    const u = userMap.get(ownerId);
    return u?.display_name || u?.username || '';
  };
  const formatSpanBracket = (item) => {
    const end = endIso(item.start_date, item.duration_days, holidaySet) || item.start_date;
    const sShort = formatShortDate(item.start_date);
    const eShort = formatShortDate(end);
    return sShort === eShort ? `[${sShort}]` : `[${sShort} - ${eShort}]`;
  };
  const formatTaskTitle = (item) => (item.is_milestone ? `🚩 ${item.name}` : item.name);
  const formatPct = (item) => `${Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)))}%`;

  const formatCustomFieldLines = (item, isWiki, indentText) => {
    if (!includeCustom) return [];
    const out = [];
    for (const cf of item.custom_fields || []) {
      const val = (cf.value || '').trim();
      if (!val) continue;
      const lbl = (cf.label || cf.type || '').trim();
      if (isWiki && cf.type === 'url' && /^https?:\/\//i.test(val)) {
        out.push(`${indentText}- [${lbl || val}|${val}]`);
      } else {
        out.push(`${indentText}- ${lbl ? `${lbl}: ` : ''}${val}`);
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

  const isWiki = format === 'wiki';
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
    const gPct = formatPct(g);
    const gTitle = isWiki ? `*${g.name}*` : g.name;
    detailLines.push(`${gSym}${gTitle}  ${gSpan} ${gPct}${gOwner ? ` ${gOwner}` : ''}`);
    detailLines.push(...formatCustomFieldLines(g, isWiki, '    '));

    for (const c of visKids) {
      const cSym = reportStatusSymbol(c.status);
      const cOwner = formatOwner(c.owner_id);
      const cSpan = formatSpanBracket(c);
      const cPct = formatPct(c);
      detailLines.push(
        `  ┗${cSym}${formatTaskTitle(c)}  ${cSpan} ${cPct}${cOwner ? ` ${cOwner}` : ''}`
      );
      detailLines.push(...formatCustomFieldLines(c, isWiki, '      '));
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
      const pct = formatPct(item);
      detailLines.push(
        `  ┗${sym}${formatTaskTitle(item)}  ${span} ${pct}${owner ? ` ${owner}` : ''}`
      );
      detailLines.push(...formatCustomFieldLines(item, isWiki, '      '));
    }
  }

  while (detailLines.length > 0 && detailLines[detailLines.length - 1] === '') {
    detailLines.pop();
  }

  const avgPct =
    summaryPool.length > 0
      ? Math.round(
          summaryPool.reduce(
            (sum, x) => sum + Math.max(0, Math.min(100, Math.round(Number(x.progress) || 0))),
            0
          ) / summaryPool.length
        )
      : 0;
  const doneCnt = summaryPool.filter((x) => x.status === 'done').length;
  const progCnt = summaryPool.filter((x) => x.status === 'in_progress').length;
  const todoCnt = summaryPool.length - doneCnt - progCnt;

  const lines = [
    t('reportOverviewHeading'),
    t('reportOverallSummary', {
      pct: avgPct,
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

export function openReportModal({ board, activeFilter, onToast }) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-lg');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', t('reportTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.appendChild(closeX);

  const body = el('div', 'modal-body');
  const controls = el('div', 'report-controls');

  const fmtSel = el('select', 'form-select form-select-sm report-fmt-sel');
  const optText = el('option', '', t('reportFormatText'));
  optText.value = 'text';
  const optWiki = el('option', '', t('reportFormatWiki'));
  optWiki.value = 'wiki';
  fmtSel.append(optText, optWiki);

  const mkChk = (labelText, checked) => {
    const lbl = el('label', 'tb-check');
    const inp = el('input');
    inp.type = 'checkbox';
    inp.checked = checked;
    lbl.append(inp, el('span', '', labelText));
    return { lbl, inp };
  };

  const hasActiveFilter = Boolean(activeFilter);
  const doneChk = mkChk(t('reportIncludeDone'), true);
  const cfChk = mkChk(t('reportIncludeCustom'), true);
  const filtChk = mkChk(t('reportFilteredOnly'), hasActiveFilter);
  if (!hasActiveFilter) {
    filtChk.inp.disabled = true;
  }

  controls.append(fmtSel, doneChk.lbl, cfChk.lbl, filtChk.lbl);

  const previewArea = el('textarea', 'form-textarea mono report-textarea');
  previewArea.rows = 16;
  previewArea.readOnly = true;

  const refresh = () => {
    previewArea.value = buildReportText(board, {
      format: fmtSel.value,
      includeDone: doneChk.inp.checked,
      includeCustom: cfChk.inp.checked,
      filteredOnly: filtChk.inp.checked,
      filter: activeFilter,
    });
  };

  fmtSel.addEventListener('change', refresh);
  doneChk.inp.addEventListener('change', refresh);
  cfChk.inp.addEventListener('change', refresh);
  filtChk.inp.addEventListener('change', refresh);
  refresh();

  body.append(controls, previewArea);

  const footer = el('div', 'modal-footer modal-footer-split');
  const leftBtns = el('div', 'modal-footer-group');
  const copyBtn = el('button', 'btn btn-sm btn-primary', t('reportCopyBtn'));
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(previewArea.value);
      } else {
        previewArea.select();
        document.execCommand('copy');
      }
      onToast?.(t('reportCopied'), 'success');
    } catch {
      previewArea.select();
      document.execCommand('copy');
      onToast?.(t('reportCopied'), 'success');
    }
  });

  const dlBtn = el('button', 'btn btn-sm btn-secondary', t('reportDownloadBtn'));
  dlBtn.type = 'button';
  dlBtn.addEventListener('click', () => {
    const today = new Date().toISOString().slice(0, 10);
    const blob = new Blob([previewArea.value], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wbs-report-${today}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
  leftBtns.append(copyBtn, dlBtn);

  const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
  closeBtn.type = 'button';
  footer.append(leftBtns, closeBtn);

  dialog.append(header, body, footer);
  overlay.appendChild(dialog);
  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());
}
