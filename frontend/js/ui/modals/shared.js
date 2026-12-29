// Shared modal stack, DOM helpers, popovers, Confirm & Password dialogs
import { api } from '../../core/api.js';
import { FOCUSABLE_SELECTOR, TRAP_BLOCK, TRAP_NATIVE, resolveTrapFocusIndex } from '../../core/focus_trap.js';
import { t, translateError } from '../../core/i18n.js';

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

// Three columns of different heights: the mark of a parent task's kanban, drawn in the text colour.
export function kanbanIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('kanban-icon');
  for (const [x, height] of [
    [2, 12],
    [6.5, 8],
    [11, 10],
  ]) {
    const bar = document.createElementNS(ns, 'rect');
    bar.setAttribute('x', String(x));
    bar.setAttribute('y', '2');
    bar.setAttribute('width', '3');
    bar.setAttribute('height', String(height));
    bar.setAttribute('rx', '1');
    svg.appendChild(bar);
  }
  return svg;
}

export const MIN_PASSWORD_LENGTH = 8; // keep in sync with backend/core/auth.py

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

// `dismissable: false` keeps the modal open on Escape and backdrop clicks (forced password change).
export function pushModal(overlay, onClose, { dismissable = true } = {}) {
  const root = getModalRoot();
  // Remember what had focus so closing the modal hands focus back to its trigger.
  const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
    ? document.activeElement
    : null;
  root.appendChild(overlay);
  const entry = { overlay, onClose, opener, dismissable };
  modalStack.push(entry);

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay && dismissable) {
      closeModal(entry);
    }
  });

  return () => closeModal(entry);
}

function closeModal(entry, { silent = false } = {}) {
  setActivePopoverCloser(null);
  const idx = modalStack.indexOf(entry);
  if (idx !== -1) modalStack.splice(idx, 1);
  const hadFocus = entry.overlay.contains(document.activeElement) || document.activeElement === document.body;
  entry.overlay.remove();
  if (hadFocus && entry.opener?.isConnected && !entry.opener.disabled) {
    entry.opener.focus({ preventScroll: true });
  }
  if (!silent) {
    entry.onClose?.();
  }
}

function getVisibleFocusables(container) {
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((node) => node.getClientRects().length > 0);
}

// Keep Tab / Shift+Tab inside the top modal so focus never reaches controls behind the overlay.
function trapTabInTopModal(e) {
  if (e.key !== 'Tab' || modalStack.length === 0 || activePopoverCloser) return;
  const overlay = modalStack[modalStack.length - 1].overlay;
  const focusables = getVisibleFocusables(overlay);
  const target = resolveTrapFocusIndex({
    count: focusables.length,
    activeIndex: focusables.indexOf(document.activeElement),
    shiftKey: e.shiftKey,
  });
  if (target === TRAP_NATIVE) return;
  e.preventDefault();
  if (target !== TRAP_BLOCK) focusables[target].focus();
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

window.addEventListener('keydown', trapTabInTopModal, true);

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (activePopoverCloser) {
      e.preventDefault();
      e.stopPropagation();
      setActivePopoverCloser(null);
      return;
    }
    if (modalStack.length > 0) {
      // Mark the key as handled so the board's own Escape shortcut (clear filter / selection)
      // does not also fire for the same keypress.
      e.preventDefault();
      const top = modalStack[modalStack.length - 1];
      if (top.dismissable) closeModal(top);
    }
  }
});

// Focalboard-style tag color palette (8 pastel tones with dark-theme safe contrast)
export const CF_TAG_COLORS = [
  '#dbeafe', // Soft Blue
  '#d1fae5', // Mint
  '#fef3c7', // Amber
  '#ffedd5', // Peach
  '#ffe4e6', // Rose
  '#ede9fe', // Lavender
  '#fce7f3', // Pink
  '#e2e8f0', // Slate
];

export function getTagTextColor(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return '#0f172a';
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 150 ? '#0f172a' : '#ffffff';
}

export function genCfId(prefix) {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getCfTypes() {
  return [
    { type: 'text', label: t('cfTypeText'), defaultName: t('cfTypeText') },
    { type: 'url', label: t('cfTypeUrl'), defaultName: t('cfTypeUrl') },
    { type: 'date', label: t('cfTypeDate'), defaultName: t('cfTypeDate') },
    { type: 'datetime', label: t('cfTypeDatetime'), defaultName: t('cfTypeDatetime') },
    { type: 'select', label: t('cfTypeSelect'), defaultName: t('cfDefaultSelectName') },
  ];
}

export function openAnchoredPopover(anchorEl, contentEl, { onClose } = {}) {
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


// Single-line text prompt. Resolves with the trimmed text, or null when cancelled / left empty.
export function openPromptModal({ title, label, value = '', maxLength = 80, confirmLabel }) {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay modal-overlay-top');
    const dialog = el('div', 'modal-dialog modal-sm');

    const header = el('div', 'modal-header');
    header.appendChild(el('h3', 'modal-title', title));
    const closeX = el('button', 'icon-btn modal-close', '×');
    closeX.type = 'button';
    header.appendChild(closeX);

    const form = el('form', 'modal-form');
    const body = el('div', 'modal-body');
    const row = el('div', 'form-row');
    const input = el('input', 'form-input');
    input.type = 'text';
    input.maxLength = maxLength;
    input.value = value;
    input.id = 'prompt-modal-input';
    const lbl = el('label', 'form-label', label || title);
    lbl.htmlFor = input.id;
    row.append(lbl, input);
    body.appendChild(row);

    const footer = el('div', 'modal-footer');
    const cancelBtn = el('button', 'btn btn-secondary', t('cancelBtn'));
    cancelBtn.type = 'button';
    const okBtn = el('button', 'btn btn-primary', confirmLabel || t('saveBtn'));
    okBtn.type = 'submit';
    footer.append(cancelBtn, okBtn);

    form.append(body, footer);
    dialog.append(header, form);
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
        resolve(null);
      }
    });

    const syncOk = () => {
      okBtn.disabled = !input.value.trim();
    };
    input.addEventListener('input', syncOk);
    syncOk();
    closeX.addEventListener('click', () => finish(null));
    cancelBtn.addEventListener('click', () => finish(null));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (text) finish(text);
    });
    input.focus();
    input.select();
  });
}

// 3. Change Own Password Modal
// ---------------------------------------------------------------------------
// `forced: true` is the first sign-in with a password an administrator handed out: the dialog
// cannot be dismissed, Cancel becomes Log out, and `onDone` runs once the new password is saved.
export function openPasswordModal({ onToast, forced = false, onDone, onLogout } = {}) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-sm');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', forced ? t('forcePasswordTitle') : t('changePasswordTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  if (!forced) header.appendChild(closeX);

  const form = el('form', 'modal-form');
  const body = el('div', 'modal-body');
  if (forced) body.appendChild(el('p', 'modal-lead', t('forcePasswordHint')));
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
  const newLabel = el('label', 'form-label', t('newPassword'));
  newLabel.appendChild(el('span', 'form-label-hint', t('passwordRule')));
  newRow.appendChild(newLabel);
  const newInput = el('input', 'form-input');
  newInput.type = 'password';
  newInput.required = true;
  newInput.minLength = MIN_PASSWORD_LENGTH;
  newInput.autocomplete = 'new-password';
  newRow.appendChild(newInput);

  const confRow = el('div', 'form-row');
  confRow.appendChild(el('label', 'form-label', t('confirmPassword')));
  const confInput = el('input', 'form-input');
  confInput.type = 'password';
  confInput.required = true;
  confInput.minLength = MIN_PASSWORD_LENGTH;
  confInput.autocomplete = 'new-password';
  confRow.appendChild(confInput);

  body.append(curRow, newRow, confRow);

  const footer = el('div', 'modal-footer');
  const cancelBtn = el('button', 'btn btn-secondary', forced ? t('logout') : t('cancelBtn'));
  cancelBtn.type = 'button';
  const saveBtn = el('button', 'btn btn-primary', t('saveBtn'));
  saveBtn.type = 'submit';
  footer.append(cancelBtn, saveBtn);

  form.append(body, footer);
  dialog.append(header, form);
  overlay.appendChild(dialog);

  const close = pushModal(overlay, undefined, { dismissable: !forced });
  closeX.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => {
    close();
    if (forced) onLogout?.();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    if (newInput.value.length < MIN_PASSWORD_LENGTH) {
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
      onDone?.();
    } catch (err) {
      errBox.textContent = translateError(err);
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  curInput.focus();
}

