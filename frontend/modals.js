// Modal dialogs: Confirm, Task Detail/Edit, Change Password, Admin Settings (4 tabs)

import { api } from './api.js';
import { endIso, parseIsoDay } from './calendar.js';
import {
  getKindLabel,
  getStatusInfo,
  getTypeName,
  t,
  translateError,
} from './i18n.js';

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

function closeModal(entry) {
  const idx = modalStack.indexOf(entry);
  if (idx !== -1) modalStack.splice(idx, 1);
  entry.overlay.remove();
  entry.onClose?.();
}

export function closeAllModals() {
  while (modalStack.length > 0) {
    closeModal(modalStack[modalStack.length - 1]);
  }
}

export function hasOpenModal() {
  return modalStack.length > 0;
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && modalStack.length > 0) {
    closeModal(modalStack[modalStack.length - 1]);
  }
});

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
  onSaved,
  onArchived,
  onTemplateSaved,
  onToast,
}) {
  const holidaySet = new Set(board.holidays || []);
  const isGroup = task.kind === 'group';
  const parentTask = task.parent_id
    ? (board.tasks || []).find((item) => item.id === task.parent_id)
    : null;
  const childTasks = isGroup
    ? (board.tasks || []).filter((item) => item.parent_id === task.id)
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
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.append(titleWrap, closeX);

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

  body.appendChild(metaGrid);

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
  noteInput.rows = 4;
  noteInput.value = task.note || '';
  noteInput.disabled = !canEdit;
  noteRow.appendChild(noteInput);
  body.appendChild(noteRow);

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
        onArchived?.(res.tasks, task);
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
    const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => close());
    footerRight.appendChild(closeBtn);
  }

  footer.append(footerLeft, footerRight);
  form.append(body, footer);
  dialog.append(header, form);
  overlay.appendChild(dialog);

  const close = pushModal(overlay);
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
    };
    if (!isGroup && typeSelect) {
      payload.type_id = Number(typeSelect.value);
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
  initialTab = 'users',
  onBoardChanged,
  onBoardTasksUpdated,
  onRestored,
  onToast,
}) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-lg');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', t('adminModalTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.appendChild(closeX);

  const tabsBar = el('div', 'modal-tabs');
  const tabDefs = [
    { id: 'users', label: t('tabUsers') },
    { id: 'types', label: t('tabTaskTypes') },
    { id: 'holidays', label: t('tabHolidays') },
    { id: 'templates', label: t('tabTemplates') },
    { id: 'recurring', label: t('tabRecurring') },
    { id: 'archive', label: t('tabArchive') },
    { id: 'backup', label: t('tabBackup') },
  ];

  const tabContent = el('div', 'modal-body modal-tab-content');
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

  let activeTab = initialTab;
  const tabButtons = new Map();

  for (const def of tabDefs) {
    const btn = el('button', 'modal-tab-btn', def.label);
    btn.type = 'button';
    btn.dataset.tab = def.id;
    btn.addEventListener('click', () => {
      activeTab = def.id;
      renderActiveTab();
    });
    tabButtons.set(def.id, btn);
    tabsBar.appendChild(btn);
  }

  const footer = el('div', 'modal-footer');
  const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
  closeBtn.type = 'button';
  footer.appendChild(closeBtn);

  dialog.append(header, tabsBar, tabContent, footer);
  overlay.appendChild(dialog);

  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());

  async function renderActiveTab() {
    for (const [id, btn] of tabButtons.entries()) {
      btn.classList.toggle('is-active', id === activeTab);
    }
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
        onBoardTasksUpdated: (tasks) => onBoardTasksUpdated?.(tasks),
        onToast,
      });
    } else if (activeTab === 'archive') {
      await renderArchiveTab();
    } else if (activeTab === 'backup') {
      await renderBackupTab();
    }
  }

  // --- Tab 1: Users ---
  async function renderUsersTab() {
    let users = [];
    try {
      const res = await api.listUsers();
      users = res.users || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const wrap = el('div', 'admin-section');
    const tableWrap = el('div', 'admin-table-wrap');
    const table = el('table', 'admin-table');
    table.innerHTML = `
      <thead>
        <tr>
          <th>${t('colUsername')}</th>
          <th>${t('colDisplayName')}</th>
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
      const saveBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', async () => {
        setErr(null);
        const payload = {
          display_name: nameIn.value.trim(),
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

      const delBtn = el('button', 'btn btn-sm btn-danger-outline', t('deleteBtn'));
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
      tr.append(tdUser, tdName, tdColor, tdRole, tdPw, tdAct);
      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    wrap.appendChild(tableWrap);

    // Add new user form
    const addBox = el('form', 'admin-add-card');
    const grid = el('div', 'admin-add-grid');

    const uIn = el('input', 'form-input form-input-sm');
    uIn.placeholder = t('colUsername');
    uIn.required = true;

    const dIn = el('input', 'form-input form-input-sm');
    dIn.placeholder = t('colDisplayName');
    dIn.required = true;

    const pIn = el('input', 'form-input form-input-sm');
    pIn.type = 'password';
    pIn.placeholder = t('password');
    pIn.required = true;

    const rSel = el('select', 'form-select form-select-sm');
    const rU = el('option', '', t('roleUser'));
    rU.value = 'user';
    const rA = el('option', '', t('roleAdmin'));
    rA.value = 'admin';
    rSel.append(rU, rA);

    const cIn = el('input', 'color-input');
    cIn.type = 'color';
    cIn.value = '#0e9bd8';

    const addBtn = el('button', 'btn btn-sm btn-primary', t('addBtn'));
    addBtn.type = 'submit';

    grid.append(uIn, dIn, pIn, rSel, cIn, addBtn);
    addBox.appendChild(grid);

    addBox.addEventListener('submit', async (e) => {
      e.preventDefault();
      setErr(null);
      addBtn.disabled = true;
      try {
        await api.createUser({
          username: uIn.value.trim(),
          display_name: dIn.value.trim(),
          password: pIn.value,
          role: rSel.value,
          color: cIn.value,
        });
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
    tabContent.appendChild(wrap);
  }

  // --- Tab 2: Task Types ---
  async function renderTypesTab() {
    let types = [];
    try {
      const res = await api.listTaskTypes();
      types = res.task_types || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const wrap = el('div', 'admin-section');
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
      const saveBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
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

      const delBtn = el('button', 'btn btn-sm btn-danger-outline', t('deleteBtn'));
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

    // Add new type form
    const addBox = el('form', 'admin-add-card');
    const grid = el('div', 'admin-add-grid-types');

    const jaIn = el('input', 'form-input form-input-sm');
    jaIn.placeholder = t('colNameJa');
    jaIn.required = true;

    const zhIn = el('input', 'form-input form-input-sm');
    zhIn.placeholder = t('colNameZh');
    zhIn.required = true;

    const cIn = el('input', 'color-input');
    cIn.type = 'color';
    cIn.value = '#93c5fd';

    const sIn = el('input', 'form-input form-input-sm input-num-xs');
    sIn.type = 'number';
    sIn.value = String(types.length);
    sIn.placeholder = t('colSortOrder');

    const addBtn = el('button', 'btn btn-sm btn-primary', t('addBtn'));
    addBtn.type = 'submit';

    grid.append(jaIn, zhIn, cIn, sIn, addBtn);
    addBox.appendChild(grid);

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

  // --- Tab 4: Archived Tasks ---
  async function renderArchiveTab() {
    let archived = [];
    try {
      const res = await api.listArchivedTasks();
      archived = res.tasks || [];
    } catch (err) {
      setErr(err);
      return;
    }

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
  { board, currentUser, setErr, onApplied, onToast }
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
      renderEditor(editingTemplate);
      return;
    }

    const wrap = el('div', 'admin-section');
    const topBar = el('div', 'holidays-top-bar');
    topBar.appendChild(el('div', 'flex-spacer'));
    const newBtn = el('button', 'btn btn-sm btn-primary', t('tplNewBtn'));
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
    topBar.appendChild(newBtn);
    wrap.appendChild(topBar);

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

  const footer = el('div', 'modal-footer');
  const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
  closeBtn.type = 'button';
  footer.appendChild(closeBtn);

  dialog.append(header, body, footer);
  overlay.appendChild(dialog);
  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());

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
  { board, currentUser, setErr, onBoardTasksUpdated, onToast }
) {
  let rules = [];
  let editingRule = null;
  const host = el('div', 'panel-host');
  container.appendChild(host);

  const userMap = new Map((board.users || []).map((u) => [u.id, u]));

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

    const topBar = el('div', 'holidays-top-bar');
    const archiveFutureChk = el('input');
    archiveFutureChk.type = 'checkbox';
    archiveFutureChk.checked = true;
    const archLbl = el('label', 'tb-check');
    archLbl.append(archiveFutureChk, el('span', '', t('recArchiveFuture')));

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
    topBar.append(archLbl, el('div', 'flex-spacer'), matBtn);
    wrap.appendChild(topBar);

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
            <th>${t('recCron')}</th>
            <th>${t('colDays')}</th>
            <th>${t('recPreview')}</th>
            <th>${t('colActions')}</th>
          </tr>
        </thead>
      `;
      const tbody = el('tbody');
      for (const r of rules) {
        const tr = el('tr');

        const tdEn = el('td');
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
        tdEn.appendChild(chk);

        const ownerName = userMap.get(r.owner_id)?.display_name || '?';
        const nextDates = (r.next_runs || [])
          .slice(0, 3)
          .map((o) => o.scheduled_start_date)
          .join(', ');

        tr.append(
          tdEn,
          el('td', '', r.name),
          el('td', '', ownerName),
          el('td', 'mono', r.cron_expr),
          el('td', 'mono', `${r.duration_days}${t('daysUnit')}`),
          el('td', 'mono rec-preview-cell', nextDates || t('recNoRuns'))
        );

        const tdAct = el('td', 'actions-cell');
        const editBtn = el('button', 'btn btn-xs btn-secondary', t('editBtn'));
        editBtn.type = 'button';
        editBtn.addEventListener('click', () => {
          editingRule = { ...r };
          render();
        });

        const delBtn = el('button', 'btn btn-xs btn-danger-outline', t('deleteBtn'));
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          setErr(null);
          delBtn.disabled = true;
          try {
            const res = await api.deleteRecurring(r.id, archiveFutureChk.checked);
            if (editingRule?.id === r.id) editingRule = null;
            onBoardTasksUpdated?.(res.tasks);
            onToast?.(t('recDeleted'), 'success');
            await loadAndRender();
          } catch (err) {
            setErr(err);
            delBtn.disabled = false;
          }
        });
        tdAct.append(editBtn, delBtn);
        tr.appendChild(tdAct);
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      wrap.appendChild(tableWrap);
    }

    // Create / Edit recurring rule card with presets + live cron preview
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

    const form = el('form', 'admin-add-card rec-form');

    const row1 = el('div', 'rec-form-grid');
    const nameIn = el('input', 'form-input form-input-sm');
    nameIn.placeholder = t('taskNamePlaceholder');
    nameIn.value = draft.name;
    nameIn.required = true;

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

    const typeSel = el('select', 'form-select form-select-sm');
    for (const tp of board.task_types || []) {
      const opt = el('option', '', getTypeName(tp));
      opt.value = String(tp.id);
      if (tp.id === draft.type_id) opt.selected = true;
      typeSel.appendChild(opt);
    }

    const ownerSel = el('select', 'form-select form-select-sm');
    for (const u of board.users || []) {
      const opt = el('option', '', u.display_name || u.username);
      opt.value = String(u.id);
      if (u.id === draft.owner_id) opt.selected = true;
      ownerSel.appendChild(opt);
    }

    const durIn = el('input', 'form-input form-input-sm input-num-xs');
    durIn.type = 'number';
    durIn.min = '1';
    durIn.value = String(draft.duration_days || 1);
    durIn.title = t('colDays');

    row1.append(nameIn, targetSel, typeSel, ownerSel, durIn);
    form.appendChild(row1);

    const presetsRow = el('div', 'rec-presets');
    const presets = [
      { label: t('recPresetWeeklyMon'), expr: '0 9 * * 1' },
      { label: t('recPresetWeeklyFri'), expr: '0 9 * * 5' },
      { label: t('recPresetMonthly1'), expr: '0 9 1 * *' },
      { label: t('recPresetQuarterly'), expr: '0 9 1 1,4,7,10 *' },
    ];

    const row2 = el('div', 'rec-cron-row');
    const cronIn = el('input', 'form-input form-input-sm mono');
    cronIn.value = draft.cron_expr || '0 9 * * 1';
    cronIn.placeholder = t('recCron');
    cronIn.required = true;

    const horizonIn = el('input', 'form-input form-input-sm input-num-xs');
    horizonIn.type = 'number';
    horizonIn.min = '7';
    horizonIn.max = '365';
    horizonIn.value = String(draft.horizon_days || 90);
    horizonIn.title = t('recHorizon');

    const submitBtn = el(
      'button',
      'btn btn-sm btn-primary',
      draft.id ? t('saveBtn') : t('addBtn')
    );
    submitBtn.type = 'submit';
    row2.append(cronIn, horizonIn, submitBtn);

    if (draft.id) {
      const cancelEditBtn = el('button', 'btn btn-sm btn-secondary', t('cancelBtn'));
      cancelEditBtn.type = 'button';
      cancelEditBtn.addEventListener('click', () => {
        editingRule = null;
        render();
      });
      row2.appendChild(cancelEditBtn);
    }

    const previewLine = el('div', 'rec-live-preview mono');

    let previewTimer = null;
    const triggerPreview = () => {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(async () => {
        const expr = cronIn.value.trim();
        if (!expr) {
          previewLine.textContent = '';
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
          previewLine.textContent =
            occ.length > 0
              ? `${t('recPreview')}: ${occ.map((o) => o.scheduled_start_date).join(' · ')}`
              : t('recNoRuns');
        } catch (err) {
          previewLine.classList.add('is-invalid');
          previewLine.textContent = translateError(err);
        }
      }, 220);
    };

    for (const p of presets) {
      const chip = el('button', 'btn btn-xs btn-secondary', p.label);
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

    form.append(presetsRow, row2, previewLine);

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
          onBoardTasksUpdated?.(res.tasks);
          onToast?.(t('recUpdated'), 'success');
        } else {
          const res = await api.createRecurring(payload);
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
    host.appendChild(wrap);
    triggerPreview();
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

  const footer = el('div', 'modal-footer');
  const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
  closeBtn.type = 'button';
  footer.appendChild(closeBtn);

  dialog.append(header, body, footer);
  overlay.appendChild(dialog);
  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());

  renderRecurringPanel(body, {
    board,
    currentUser,
    setErr,
    onBoardTasksUpdated,
    onToast,
  });
}
