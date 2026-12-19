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
export function openTaskModal({ task, board, canEdit, onSaved, onDeleted, onToast }) {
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
    const delBtn = el('button', 'btn btn-danger-outline', t('deleteBtn'));
    delBtn.type = 'button';
    delBtn.addEventListener('click', async () => {
      const msg =
        isGroup && childTasks.length > 0
          ? t('confirmDeleteGroup', { name: task.name, count: childTasks.length })
          : t('confirmDeleteTask', { name: task.name });
      const ok = await openConfirmModal({ message: msg, danger: true });
      if (!ok) return;
      try {
        const res = await api.deleteTask(task.id);
        close();
        onDeleted?.(res.tasks);
        onToast?.(t('taskDeleted'), 'success');
      } catch (err) {
        showErr(err);
      }
    });
    footerLeft.appendChild(delBtn);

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
  initialTab = 'users',
  onBoardChanged,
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

  // --- Tab 3: Holidays JSON ---
  async function renderHolidaysTab() {
    let holidays = [];
    try {
      const res = await api.getHolidays();
      holidays = res.holidays || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const wrap = el('div', 'admin-section');

    const textarea = el('textarea', 'form-textarea mono holidays-editor');
    textarea.rows = 12;
    textarea.spellcheck = false;
    textarea.value = JSON.stringify(holidays, null, 2);

    const validationBadge = el('div', 'validation-status');
    const bar = el('div', 'holidays-actions');
    const formatBtn = el('button', 'btn btn-sm btn-secondary', t('formatJsonBtn'));
    formatBtn.type = 'button';
    const saveBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
    saveBtn.type = 'button';

    const validateJson = () => {
      try {
        const parsed = JSON.parse(textarea.value);
        if (!Array.isArray(parsed)) {
          validationBadge.className = 'validation-status is-invalid';
          validationBadge.textContent = t('holidaysInvalidFormat');
          saveBtn.disabled = true;
          return null;
        }
        for (const item of parsed) {
          if (typeof item !== 'string' || parseIsoDay(item) === null) {
            validationBadge.className = 'validation-status is-invalid';
            validationBadge.textContent = `${t('holidaysInvalidFormat')} (${String(item)})`;
            saveBtn.disabled = true;
            return null;
          }
        }
        validationBadge.className = 'validation-status is-valid';
        validationBadge.textContent = t('holidaysValid', { count: parsed.length });
        saveBtn.disabled = false;
        return parsed;
      } catch (err) {
        validationBadge.className = 'validation-status is-invalid';
        validationBadge.textContent = t('holidaysInvalidJson', { msg: err.message });
        saveBtn.disabled = true;
        return null;
      }
    };

    textarea.addEventListener('input', validateJson);
    validateJson();

    formatBtn.addEventListener('click', () => {
      const parsed = validateJson();
      if (parsed) {
        const dedup = [...new Set(parsed)].sort();
        textarea.value = JSON.stringify(dedup, null, 2);
        validateJson();
      }
    });

    saveBtn.addEventListener('click', async () => {
      const parsed = validateJson();
      if (!parsed) return;
      setErr(null);
      saveBtn.disabled = true;
      try {
        const res = await api.saveHolidays(parsed);
        textarea.value = JSON.stringify(res.holidays || parsed, null, 2);
        validateJson();
        onToast?.(t('holidaysSaved'), 'success');
        await onBoardChanged?.();
      } catch (err) {
        setErr(err);
      } finally {
        saveBtn.disabled = false;
      }
    });

    bar.append(validationBadge, el('div', 'flex-spacer'), formatBtn, saveBtn);
    wrap.append(textarea, bar);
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
