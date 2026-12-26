// Settings / Admin Management Modal (Users, Task Types, Holidays, Templates, Recurring, Notifications, Archive, Backup, Display, Password, Audit)
import { api } from '../../core/api.js';
import {
  SHARE_EXPIRY_CHOICES,
  buildShareUrl,
  formatLocalDay,
  shareLinkStatus,
} from '../../core/share.js';
import { normalizeWorkWeek, parseIsoDay } from '../../core/calendar.js';
import { regionLabel as regionLabelFor, splitKeywordList } from '../../core/holiday_helpers.js';
import {
  LANGUAGES,
  getHtmlLang,
  getKindLabel,
  getLang,
  getTypeName,
  t,
  translateError,
} from '../../core/i18n.js';

const regionLabel = (code) => regionLabelFor(code, getHtmlLang());

// The heading names the languages in input order, since a filled input hides its placeholder.
const typeNamesHeading = () => `${t('colTypeNames')}: ${LANGUAGES.map((l) => l.label).join(' / ')}`;

// One optional input per interface language for a task type's translated names.
function buildTypeNamesInputs(names) {
  const box = el('div', 'type-names-row');
  const inputs = LANGUAGES.map(({ code, label }) => {
    const input = el('input', 'form-input form-input-sm');
    input.placeholder = label;
    input.setAttribute('aria-label', label);
    input.maxLength = 40;
    input.value = names?.[code] || '';
    box.appendChild(input);
    return [code, input];
  });
  const read = () => {
    const out = {};
    for (const [code, input] of inputs) {
      if (input.value.trim()) out[code] = input.value.trim();
    }
    return out;
  };
  return { box, read };
}
const splitHolidayKeywords = splitKeywordList;
import { MIN_PASSWORD_LENGTH, el, formatBytes, openConfirmModal, pushModal } from './shared.js';
import { openCsvImportModal } from './csv_import_modal.js';
import { renderTemplatesPanel } from './templates_modal.js';
import { renderRecurringPanel } from './recurring_modal.js';

// 4. Admin Management Modal (Users / Task Types / Holidays JSON / Backup)
// ---------------------------------------------------------------------------
export function openAdminModal({
  currentUser,
  board,
  isAdminUser = true,
  canImportTasks = false,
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
            { id: 'sharing', icon: '🔗', label: t('tabSharing') },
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
    } else if (activeTab === 'sharing') {
      await renderSharingTab();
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
    for (const { code, label } of LANGUAGES) {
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
    newInput.minLength = MIN_PASSWORD_LENGTH;
    newInput.autocomplete = 'new-password';
    newField.appendChild(newInput);

    const confField = el('label', 'settings-field');
    confField.appendChild(el('span', 'settings-field-label', t('confirmPassword')));
    const confInput = el('input', 'form-input');
    confInput.type = 'password';
    confInput.required = true;
    confInput.minLength = MIN_PASSWORD_LENGTH;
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
      if (newInput.value.length < MIN_PASSWORD_LENGTH) {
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

  // --- Share links and calendar feeds of the board on screen ---
  // The address of a link exists only in the answer that created it; it is kept here so it
  // stays on screen until the dialog closes.
  let createdShare = null;

  async function renderSharingTab() {
    try {
      const res = await api.listShareLinks();
      const links = res.links || [];
      const users = board?.users || [];
      setPageHeader({ count: links.filter((l) => shareLinkStatus(l) === 'active').length });

      if (!res.enabled) {
        tabContent.appendChild(el('p', 'admin-help share-off-note', t('shareDisabledNote')));
      } else {
        const form = el('form', 'share-add-grid');
        const kindSel = el('select', 'form-select form-select-sm');
        for (const [value, key] of [
          ['view', 'shareKindView'],
          ['ical', 'shareKindIcal'],
        ]) {
          const opt = el('option', '', t(key));
          opt.value = value;
          kindSel.appendChild(opt);
        }
        kindSel.setAttribute('aria-label', t('shareColType'));
        const ownerSel = el('select', 'form-select form-select-sm');
        const allOpt = el('option', '', t('shareOwnerAll'));
        allOpt.value = '';
        ownerSel.appendChild(allOpt);
        for (const u of users) {
          const opt = el('option', '', u.display_name || u.username);
          opt.value = String(u.id);
          ownerSel.appendChild(opt);
        }
        ownerSel.setAttribute('aria-label', t('colOwner'));
        ownerSel.disabled = true;
        kindSel.addEventListener('change', () => {
          ownerSel.disabled = kindSel.value !== 'ical';
          if (ownerSel.disabled) ownerSel.value = '';
        });
        const labelIn = el('input', 'form-input form-input-sm');
        labelIn.maxLength = 60;
        labelIn.placeholder = t('shareLabelPlaceholder');
        labelIn.setAttribute('aria-label', t('shareColLabel'));
        const expirySel = el('select', 'form-select form-select-sm');
        for (const days of SHARE_EXPIRY_CHOICES) {
          const opt = el(
            'option',
            '',
            days ? t('shareExpiryDays', { count: days }) : t('shareExpiryNever')
          );
          opt.value = String(days);
          expirySel.appendChild(opt);
        }
        expirySel.value = '30';
        expirySel.setAttribute('aria-label', t('shareColExpires'));
        const createBtn = el('button', 'btn btn-sm btn-primary', t('shareCreateBtn'));
        createBtn.type = 'submit';
        form.append(kindSel, ownerSel, labelIn, expirySel, createBtn);
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          setErr(null);
          createBtn.disabled = true;
          try {
            const days = Number(expirySel.value);
            const made = await api.createShareLink({
              kind: kindSel.value,
              label: labelIn.value.trim(),
              owner_id: ownerSel.value ? Number(ownerSel.value) : null,
              expires_in_days: days > 0 ? days : null,
            });
            createdShare = {
              id: made.link?.id,
              url: buildShareUrl(window.location.origin, made.path),
            };
            await renderActiveTab();
          } catch (err) {
            createBtn.disabled = false;
            setErr(err);
          }
        });
        tabContent.appendChild(form);
        tabContent.appendChild(el('p', 'admin-help', t('shareHelp')));
      }

      const createdLive =
        createdShare &&
        links.some((l) => l.id === createdShare.id && shareLinkStatus(l) === 'active');
      if (createdLive) {
        const box = el('div', 'share-created');
        box.appendChild(el('p', 'share-created-note', t('shareCreatedNote')));
        const row = el('div', 'share-created-row');
        const urlIn = el('input', 'form-input form-input-sm mono');
        urlIn.readOnly = true;
        urlIn.value = createdShare.url;
        urlIn.setAttribute('aria-label', t('shareColLink'));
        urlIn.addEventListener('focus', () => urlIn.select());
        const copyBtn = el('button', 'btn btn-sm btn-secondary', t('shareCopyBtn'));
        copyBtn.type = 'button';
        copyBtn.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(urlIn.value);
          } catch {
            urlIn.select();
            document.execCommand('copy');
          }
          onToast?.(t('shareCopied'), 'success');
        });
        row.append(urlIn, copyBtn);
        box.appendChild(row);
        tabContent.appendChild(box);
      }

      if (links.length === 0) {
        tabContent.appendChild(el('div', 'empty-state', t('shareEmpty')));
        return;
      }
      const tableWrap = el('div', 'admin-table-wrap');
      const table = el('table', 'admin-table');
      const thead = el('thead');
      const hr = el('tr');
      for (const key of [
        'shareColType',
        'shareColLabel',
        'shareColLink',
        'shareColExpires',
        'shareColLastUsed',
        'shareColStatus',
        'colActions',
      ]) {
        hr.appendChild(el('th', '', t(key)));
      }
      thead.appendChild(hr);
      const tbody = el('tbody');
      for (const link of links) {
        const status = shareLinkStatus(link);
        const tr = el('tr', status === 'active' ? '' : 'share-row-off');
        const owner = users.find((u) => u.id === link.owner_id);
        const kindText = t(link.kind === 'ical' ? 'shareKindIcal' : 'shareKindView');
        tr.appendChild(
          el('td', '', owner ? `${kindText} · ${owner.display_name || owner.username}` : kindText)
        );
        tr.appendChild(el('td', '', link.label || '—'));
        const tdHint = el('td');
        tdHint.appendChild(el('span', 'code-pill', `${link.token_hint}…`));
        tr.appendChild(tdHint);
        tr.appendChild(
          el('td', 'mono', formatLocalDay(link.expires_at) || t('shareExpiryNever'))
        );
        const usedAt = String(link.last_used_at || '').replace('T', ' ').slice(0, 16);
        const used = usedAt
          ? `${usedAt} (${t('shareUseCount', { count: link.use_count })})`
          : '—';
        tr.appendChild(el('td', 'mono', used));
        const statusKey = {
          active: 'shareStatusActive',
          expired: 'shareStatusExpired',
          revoked: 'shareStatusRevoked',
        }[status];
        tr.appendChild(el('td', '', t(statusKey)));
        const tdAct = el('td');
        if (status !== 'revoked') {
          const revokeBtn = el('button', 'btn btn-sm btn-danger-outline', t('shareRevokeBtn'));
          revokeBtn.type = 'button';
          revokeBtn.addEventListener('click', async () => {
            const ok = await openConfirmModal({ message: t('shareRevokeMsg'), danger: true });
            if (!ok) return;
            setErr(null);
            try {
              await api.revokeShareLink(link.id);
              await renderActiveTab();
            } catch (err) {
              setErr(err);
            }
          });
          tdAct.appendChild(revokeBtn);
        }
        tr.appendChild(tdAct);
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      tableWrap.appendChild(table);
      tabContent.appendChild(tableWrap);
    } catch (err) {
      setErr(err);
    }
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

      const mField = el('label', 'settings-field');
      mField.appendChild(el('span', 'settings-field-label', t('colEmail')));
      const mIn = el('input', 'form-input form-input-sm');
      mIn.type = 'email';
      mIn.placeholder = t('emailPlaceholder');
      mField.appendChild(mIn);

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
            email: mIn.value.trim(),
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
      handleIn.setAttribute('aria-label', t('chatHandlePlaceholder'));
      // Chat handle and e-mail share one column: both are only "where reminders reach this person".
      const emailIn = el('input', 'form-input form-input-sm user-email-in');
      emailIn.type = 'email';
      emailIn.value = u.email || '';
      emailIn.placeholder = t('emailPlaceholder');
      emailIn.setAttribute('aria-label', t('colEmail'));
      tdHandle.append(handleIn, emailIn);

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
          email: emailIn.value.trim(),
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

      const nameField = el('label', 'settings-field');
      nameField.appendChild(el('span', 'settings-field-label', t('colTypeName')));
      const nameIn = el('input', 'form-input form-input-sm');
      nameIn.required = true;
      nameIn.maxLength = 40;
      nameField.appendChild(nameIn);

      const namesField = el('div', 'settings-field');
      namesField.appendChild(el('span', 'settings-field-label', typeNamesHeading()));
      const addNames = buildTypeNamesInputs({});
      namesField.appendChild(addNames.box);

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

      grid.append(nameField, namesField, cField, sField);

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
            name: nameIn.value.trim(),
            names: addNames.read(),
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
          <th>${t('colTypeName')}</th>
          <th>${typeNamesHeading()}</th>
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
      const nameIn = el('input', 'form-input form-input-sm');
      nameIn.value = tp.name || '';
      nameIn.maxLength = 40;
      nameIn.setAttribute('aria-label', t('colTypeName'));
      tdJa.appendChild(nameIn);

      const tdZh = el('td');
      const rowNames = buildTypeNamesInputs(tp.names || {});
      tdZh.appendChild(rowNames.box);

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
            name: nameIn.value.trim(),
            names: rowNames.read(),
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

  // --- Tab 3: Structured Holidays (Statutory 2-way Sync + Company Holiday / Special Workday) ---
  async function renderHolidaysTab() {
    let data = null;
    try {
      data = await api.getHolidays();
    } catch (err) {
      setErr(err);
      return;
    }

    const QUICK_OBSERVANCES = ['銀行休業日', '大晦日'];
    let statutory = (data.statutory || []).map((x) => ({ ...x }));
    let company = (data.company || []).map((x) => ({
      date: x.date,
      name: x.name || '',
      type: x.type === 'workday' ? 'workday' : 'holiday',
    }));
    const toSyncConfig = (sc) => ({
      statutory_source: sc?.statutory_source === 'csv' ? 'csv' : 'google',
      ical_preset: sc?.ical_preset || 'JP',
      ical_url: sc?.ical_url || '',
      public_categories: [...(sc?.public_categories || [])],
      google_extra_observances: [...(sc?.google_extra_observances || [])],
      last_synced_at: sc?.last_synced_at || '',
    });
    let syncConfig = toSyncConfig(data.sync_config);
    const feedPresets = Array.isArray(data.feed_presets) && data.feed_presets.length ? data.feed_presets : ['JP'];
    // Feed choice being edited; it is sent with "Sync now" and saved only when that sync succeeds.
    const draftFromConfig = () => ({
      preset: syncConfig.ical_preset,
      url: syncConfig.ical_url,
      categories: syncConfig.public_categories.join(', '),
    });
    let feedDraft = draftFromConfig();
    let activeListKind = 'statutory';
    let rawJsonMode = false;

    const applyHolidayResponse = (res) => {
      statutory = (res.statutory || []).map((x) => ({ ...x }));
      company = (res.company || []).map((x) => ({
        date: x.date,
        name: x.name || '',
        type: x.type === 'workday' ? 'workday' : 'holiday',
      }));
      if (res.sync_config) {
        syncConfig = toSyncConfig(res.sync_config);
      }
      if (res.work_week) {
        workWeek = normalizeWorkWeek(res.work_week);
        syncWeekChecks();
      }
    };

    const formatSyncMeta = () => {
      if (!syncConfig.last_synced_at) return '';
      const src =
        syncConfig.statutory_source === 'csv'
          ? 'CSV'
          : syncConfig.ical_preset === 'custom'
            ? 'iCal'
            : `iCal ${syncConfig.ical_preset}`;
      const ts = String(syncConfig.last_synced_at).replace('T', ' ').slice(0, 16);
      return `${src} · ${ts}`;
    };

    const persistHolidays = async ({ silentToast = false } = {}) => {
      setErr(null);
      try {
        const res = await api.saveHolidaysStructured(statutory, company, syncConfig);
        applyHolidayResponse(res);
        if (!silentToast) onToast?.(t('holidaysSaved'), 'success');
        await onBoardChanged?.();
        renderList();
      } catch (err) {
        setErr(err);
      }
    };

    const wrap = el('div', 'admin-section');

    // Top bar: Statutory / Company-Workday toggle + Sync badge + JSON toggle
    const topBar = el('div', 'holidays-top-bar');
    const subSwitch = el('div', 'scale-switch');
    const btnStat = el('button', 'scale-btn is-active', '');
    btnStat.type = 'button';
    const btnComp = el('button', 'scale-btn', '');
    btnComp.type = 'button';
    subSwitch.append(btnStat, btnComp);

    const actions = el('div', 'holidays-top-actions');
    const syncMetaPill = el('span', 'holiday-source-pill mono', '');
    syncMetaPill.hidden = true;
    const rawToggleBtn = el('button', 'btn btn-sm btn-secondary', t('rawJsonBtn'));
    rawToggleBtn.type = 'button';
    rawToggleBtn.addEventListener('click', () => {
      rawJsonMode = !rawJsonMode;
      rawToggleBtn.classList.toggle('btn-primary-soft', rawJsonMode);
      rawToggleBtn.classList.toggle('btn-secondary', !rawJsonMode);
      renderList();
    });
    actions.append(syncMetaPill, rawToggleBtn);
    topBar.append(subSwitch, actions);

    // Working week: which weekdays count as working days (saved on change).
    let workWeek = normalizeWorkWeek(data.work_week);
    const weekBar = el('div', 'notif-events-bar');
    weekBar.appendChild(el('span', 'form-label', t('workWeekLabel')));
    // 2024-01-01 was a Monday; the short names keep English unambiguous (Tue / Thu, Sat / Sun).
    const weekdayFmt = new Intl.DateTimeFormat(getHtmlLang(), { weekday: 'short', timeZone: 'UTC' });
    const weekChecks = [0, 1, 2, 3, 4, 5, 6].map((day) => {
      const lbl = el('label', 'tb-check');
      const chk = el('input');
      chk.type = 'checkbox';
      chk.checked = workWeek.includes(day);
      lbl.append(chk, el('span', '', weekdayFmt.format(new Date(Date.UTC(2024, 0, 1 + day)))));
      weekBar.appendChild(lbl);
      return chk;
    });
    const syncWeekChecks = (disabled = false) => {
      weekChecks.forEach((chk, day) => {
        chk.checked = workWeek.includes(day);
        chk.disabled = disabled;
      });
    };
    weekBar.addEventListener('change', async () => {
      const next = weekChecks.flatMap((chk, day) => (chk.checked ? [day] : []));
      setErr(null);
      // One save at a time: a second tick while the first is in flight could land out of order.
      weekChecks.forEach((chk) => {
        chk.disabled = true;
      });
      try {
        if (!next.length) throw new Error(t('workWeekEmpty'));
        const res = await api.saveWorkWeek(next);
        workWeek = normalizeWorkWeek(res.work_week);
        onToast?.(t('holidaysSaved'), 'success');
        await onBoardChanged?.();
      } catch (err) {
        setErr(err);
      }
      syncWeekChecks();
    });

    wrap.appendChild(weekBar);
    wrap.appendChild(topBar);

    const listHost = el('div', 'holidays-list-host');
    wrap.appendChild(listHost);

    const renderList = () => {
      btnStat.textContent = `${t('holidaysStatutory')} (${statutory.length})`;
      btnComp.textContent = `${t('holidaysCompany')} (${company.length})`;
      btnStat.classList.toggle('is-active', !rawJsonMode && activeListKind === 'statutory');
      btnComp.classList.toggle('is-active', !rawJsonMode && activeListKind === 'company');
      const metaText = formatSyncMeta();
      syncMetaPill.textContent = metaText;
      syncMetaPill.hidden = !metaText;

      listHost.innerHTML = '';

      if (rawJsonMode) {
        const ta = el('textarea', 'form-textarea mono holidays-editor');
        ta.rows = 13;
        ta.spellcheck = false;
        ta.value = JSON.stringify({ work_week: workWeek, sync_config: syncConfig, statutory, company }, null, 2);
        const bar = el('div', 'holidays-actions');
        const saveRawBtn = el('button', 'btn btn-sm btn-primary', t('saveBtn'));
        saveRawBtn.type = 'button';
        saveRawBtn.addEventListener('click', async () => {
          setErr(null);
          try {
            const parsed = JSON.parse(ta.value);
            if (Array.isArray(parsed)) {
              const res = await api.saveHolidays(parsed);
              applyHolidayResponse(res);
            } else if (parsed && typeof parsed === 'object') {
              const res = await api.saveHolidaysStructured(
                parsed.statutory || [],
                parsed.company || [],
                parsed.sync_config,
                parsed.work_week
              );
              applyHolidayResponse(res);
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

      if (activeListKind === 'statutory') {
        const isGoogle = syncConfig.statutory_source !== 'csv';

        // 2-way Statutory Source Switcher (Google Sync vs CSV Full Replace)
        const srcGrid = el('div', 'holiday-source-grid');

        const makeSourceCard = (key, icon, label, active) => {
          const card = el('button', `holiday-source-card${active ? ' is-active' : ''}`);
          card.type = 'button';
          card.dataset.source = key;
          const titleSpan = el('span', 'holiday-source-label', `${icon} ${label}`);
          const radioDot = el('span', `holiday-source-radio${active ? ' is-active' : ''}`);
          card.append(titleSpan, radioDot);
          card.addEventListener('click', async () => {
            if (syncConfig.statutory_source === key) return;
            syncConfig.statutory_source = key;
            renderList();
            await persistHolidays({ silentToast: true });
          });
          return card;
        };

        srcGrid.append(
          makeSourceCard('google', '🌐', t('syncGoogleBtn'), isGoogle),
          makeSourceCard('csv', '📄', t('importCsvBtn'), !isGoogle)
        );
        listHost.appendChild(srcGrid);

        // Active Source Panel
        if (isGoogle) {
          const panel = el('div', 'holiday-sync-panel');
          const panelHead = el('div', 'holiday-sync-head');
          const syncBtn = el('button', 'btn btn-sm btn-primary', `↻ ${t('holidaySyncNowBtn')}`);
          syncBtn.type = 'button';
          syncBtn.addEventListener('click', async () => {
            setErr(null);
            syncBtn.disabled = true;
            try {
              const res = await api.syncHolidays({
                extra_observances: syncConfig.google_extra_observances,
                ical_preset: feedDraft.preset,
                ical_url: feedDraft.preset === 'custom' ? feedDraft.url.trim() : syncConfig.ical_url,
                public_categories: splitHolidayKeywords(feedDraft.categories),
              });
              applyHolidayResponse(res);
              feedDraft = draftFromConfig();
              onToast?.(t('googleSynced', { count: res.synced_count ?? statutory.length }), 'success');
              await onBoardChanged?.();
              renderList();
            } catch (err) {
              setErr(err);
            } finally {
              syncBtn.disabled = false;
            }
          });
          // Feed: country preset or a custom iCal address, plus which event categories count
          const feedRow = el('div', 'holiday-feed-row');
          const feedSel = el('select', 'form-select form-select-sm holiday-feed-select');
          feedSel.setAttribute('aria-label', t('holidayFeedLabel'));
          for (const code of feedPresets) {
            const opt = el('option', '', regionLabel(code));
            opt.value = code;
            feedSel.appendChild(opt);
          }
          const customOpt = el('option', '', t('holidayFeedCustom'));
          customOpt.value = 'custom';
          feedSel.appendChild(customOpt);
          feedSel.value = feedDraft.preset;
          const urlIn = el('input', 'form-input form-input-sm holiday-feed-url');
          urlIn.type = 'url';
          urlIn.placeholder = 'https://…/holidays.ics';
          urlIn.maxLength = 500;
          urlIn.setAttribute('aria-label', t('holidayFeedCustom'));
          urlIn.value = feedDraft.url;
          urlIn.hidden = feedDraft.preset !== 'custom';
          feedSel.addEventListener('change', () => {
            feedDraft.preset = feedSel.value;
            urlIn.hidden = feedDraft.preset !== 'custom';
            if (!urlIn.hidden) urlIn.focus();
          });
          urlIn.addEventListener('input', () => {
            feedDraft.url = urlIn.value;
          });
          feedRow.append(el('span', 'holiday-sync-title', t('holidayFeedLabel')), feedSel, urlIn);
          panelHead.append(feedRow, syncBtn);

          const catRow = el('div', 'holiday-feed-row');
          const catIn = el('input', 'form-input form-input-sm holiday-feed-cats');
          catIn.type = 'text';
          catIn.value = feedDraft.categories;
          catIn.placeholder = t('holidayCategoriesAll');
          catIn.title = t('holidayCategoriesHint');
          catIn.setAttribute('aria-label', t('holidayCategoriesLabel'));
          catIn.addEventListener('input', () => {
            feedDraft.categories = catIn.value;
          });
          catRow.append(el('span', 'holiday-sync-title', t('holidayCategoriesLabel')), catIn);

          const chipsWrap = el('div', 'holiday-extra-row');
          for (const kw of syncConfig.google_extra_observances) {
            const chip = el('span', 'holiday-extra-chip');
            chip.appendChild(el('span', '', kw));
            const rm = el('button', 'holiday-extra-rm', '×');
            rm.type = 'button';
            rm.setAttribute('aria-label', `${t('deleteBtn')} ${kw}`);
            rm.addEventListener('click', async () => {
              syncConfig.google_extra_observances =
                syncConfig.google_extra_observances.filter((x) => x !== kw);
              await persistHolidays({ silentToast: true });
            });
            chip.appendChild(rm);
            chipsWrap.appendChild(chip);
          }

          const extraIn = el('input', 'form-input form-input-sm holiday-extra-input');
          extraIn.type = 'text';
          extraIn.placeholder = t('holidayExtraPlaceholder');
          const commitExtraInput = async () => {
            const parts = extraIn.value
              .split(/[,、\n]+/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (!parts.length) return;
            let added = false;
            for (const p of parts) {
              if (!syncConfig.google_extra_observances.includes(p)) {
                syncConfig.google_extra_observances.push(p);
                added = true;
              }
            }
            extraIn.value = '';
            if (added) {
              await persistHolidays({ silentToast: true });
            }
          };
          extraIn.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitExtraInput();
            }
          });
          chipsWrap.appendChild(extraIn);
          const extraHead = el('div', 'holiday-sync-title', t('holidayExtraLabel'));
          panel.append(panelHead, catRow, extraHead, chipsWrap);

          // The quick suggestions are Japanese observances, so they only show for the Japan feed.
          const remainingSuggest = (syncConfig.ical_preset === 'JP' ? QUICK_OBSERVANCES : []).filter(
            (s) => !syncConfig.google_extra_observances.includes(s)
          );
          if (remainingSuggest.length > 0) {
            const sugRow = el('div', 'holiday-extra-suggests');
            for (const s of remainingSuggest) {
              const sBtn = el('button', 'holiday-suggest-btn', `+ ${s}`);
              sBtn.type = 'button';
              sBtn.addEventListener('click', async () => {
                if (!syncConfig.google_extra_observances.includes(s)) {
                  syncConfig.google_extra_observances.push(s);
                  await persistHolidays({ silentToast: true });
                }
              });
              sugRow.appendChild(sBtn);
            }
            panel.appendChild(sugRow);
          }

          listHost.appendChild(panel);
        } else {
          const csvPanel = el('div', 'holiday-csv-panel');
          csvPanel.appendChild(el('span', 'mono holiday-csv-hint', 'syukujitsu.csv (UTF-8 / Shift_JIS)'));
          const csvInput = el('input');
          csvInput.type = 'file';
          csvInput.accept = '.csv,text/csv';
          csvInput.hidden = true;
          const csvBtn = el('button', 'btn btn-sm btn-primary', `⬆ ${t('holidayCsvReplaceBtn')}`);
          csvBtn.type = 'button';
          csvBtn.addEventListener('click', () => csvInput.click());
          csvInput.addEventListener('change', async () => {
            const file = csvInput.files?.[0];
            csvInput.value = '';
            if (!file) return;
            setErr(null);
            csvBtn.disabled = true;
            try {
              const res = await api.importHolidaysCsv(file, 'statutory');
              applyHolidayResponse(res);
              onToast?.(t('csvImported', { count: res.imported_count ?? 0 }), 'success');
              await onBoardChanged?.();
              renderList();
            } catch (err) {
              setErr(err);
            } finally {
              csvBtn.disabled = false;
            }
          });
          csvPanel.append(csvInput, csvBtn);
          listHost.appendChild(csvPanel);
        }

        // Read-only Statutory Table (maintained exclusively by Google Sync or CSV Full Replace)
        if (statutory.length === 0) {
          listHost.appendChild(el('p', 'admin-help', t('holidayEmpty')));
          return;
        }
        const tableWrap = el('div', 'admin-table-wrap holiday-table-scroll');
        const table = el('table', 'admin-table');
        const thead = el('thead');
        const hr = el('tr');
        hr.append(
          el('th', 'holiday-date-col', t('holidayColDate')),
          el('th', '', t('holidayColName'))
        );
        thead.appendChild(hr);
        const tbody = el('tbody');
        for (const item of statutory) {
          const tr = el('tr');
          tr.appendChild(el('td', 'mono holiday-date-col', item.date));
          const tdName = el('td');
          const nameWrap = el('div', 'holiday-name-wrap');
          nameWrap.appendChild(el('span', '', item.name || '—'));
          if (item.extra) {
            nameWrap.appendChild(el('span', 'holiday-extra-badge', t('holidayExtraBadge')));
          }
          tdName.appendChild(nameWrap);
          tr.appendChild(tdName);
          tbody.appendChild(tr);
        }
        table.append(thead, tbody);
        tableWrap.appendChild(table);
        listHost.appendChild(tableWrap);
        return;
      }

      // Company Holidays & Special Workdays (manual add/delete concentrated here)
      const addForm = el('form', 'admin-add-card');
      const addGrid = el('div', 'holiday-company-add-grid');
      const dateIn = el('input', 'form-input form-input-sm mono');
      dateIn.type = 'date';
      dateIn.required = true;
      const typeSel = el('select', 'form-select form-select-sm');
      const optHol = el('option', '', t('holidayTypeHoliday'));
      optHol.value = 'holiday';
      const optWork = el('option', '', t('holidayTypeWorkday'));
      optWork.value = 'workday';
      typeSel.append(optHol, optWork);
      const nameIn = el('input', 'form-input form-input-sm');
      nameIn.placeholder = t('holidayNamePlaceholder');
      const addBtn = el('button', 'btn btn-sm btn-primary', t('addBtn'));
      addBtn.type = 'submit';
      addGrid.append(dateIn, typeSel, nameIn, addBtn);
      addForm.appendChild(addGrid);

      addForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const d = dateIn.value;
        if (!d || parseIsoDay(d) === null) return;
        const entryType = typeSel.value === 'workday' ? 'workday' : 'holiday';
        const nm = nameIn.value.trim();
        const existing = company.find((item) => item.date === d);
        if (existing) {
          existing.type = entryType;
          existing.name = nm;
        } else {
          company.push({ date: d, name: nm, type: entryType });
        }
        company.sort((a, b) => a.date.localeCompare(b.date));
        dateIn.value = '';
        nameIn.value = '';
        await persistHolidays();
      });
      listHost.appendChild(addForm);

      if (company.length === 0) {
        listHost.appendChild(el('p', 'admin-help', t('holidayEmpty')));
        return;
      }

      const tableWrap = el('div', 'admin-table-wrap holiday-table-scroll');
      const table = el('table', 'admin-table');
      const thead = el('thead');
      const hr = el('tr');
      hr.append(
        el('th', 'holiday-date-col', t('holidayColDate')),
        el('th', 'holiday-type-col', t('holidayColType')),
        el('th', '', t('holidayColName')),
        el('th', 'holiday-act-col', '')
      );
      thead.appendChild(hr);
      const tbody = el('tbody');
      for (const item of company) {
        const tr = el('tr');
        tr.appendChild(el('td', 'mono holiday-date-col', item.date));
        const tdType = el('td', 'holiday-type-col');
        const isWork = item.type === 'workday';
        tdType.appendChild(
          el(
            'span',
            `holiday-kind-badge ${isWork ? 'is-workday' : 'is-holiday'}`,
            isWork ? t('holidayTypeWorkday') : t('holidayTypeHoliday')
          )
        );
        tr.appendChild(tdType);
        tr.appendChild(el('td', '', item.name || '—'));
        const tdAct = el('td', 'actions-cell holiday-act-col');
        const rmBtn = el('button', 'icon-btn icon-btn-sm', '×');
        rmBtn.type = 'button';
        rmBtn.title = t('deleteBtn');
        rmBtn.setAttribute('aria-label', t('deleteBtn'));
        rmBtn.addEventListener('click', async () => {
          company = company.filter((x) => x.date !== item.date);
          await persistHolidays();
        });
        tdAct.appendChild(rmBtn);
        tr.appendChild(tdAct);
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      tableWrap.appendChild(table);
      listHost.appendChild(tableWrap);
    };

    btnStat.addEventListener('click', () => {
      rawJsonMode = false;
      rawToggleBtn.classList.remove('btn-primary-soft');
      rawToggleBtn.classList.add('btn-secondary');
      activeListKind = 'statutory';
      renderList();
    });
    btnComp.addEventListener('click', () => {
      rawJsonMode = false;
      rawToggleBtn.classList.remove('btn-primary-soft');
      rawToggleBtn.classList.add('btn-secondary');
      activeListKind = 'company';
      renderList();
    });

    renderList();
    tabContent.appendChild(wrap);
  }

  // --- Tab 6: Notifications / Reminders (one channel per destination: chat webhook or e-mail) ---
  let selectedChannelId = null;
  const WEBHOOK_PLACEHOLDERS = {
    mattermost: 'https://mattermost.example.com/hooks/...',
    slack: 'https://hooks.slack.com/services/...',
    teams: 'https://...webhook.office.com/... / https://...logic.azure.com/...',
    webhook: 'https://example.com/hook',
  };
  async function renderNotificationsTab() {
    let channels = [];
    let logs = [];
    let notifBoards = [];
    let chRes;
    let logRes;
    let boardRes;
    let pluginRes = {};
    try {
      [chRes, logRes, boardRes, pluginRes] = await Promise.all([
        api.listNotificationChannels(),
        api.listNotificationLogs(),
        api.listBoards(),
        api.listNotificationPlugins(),
      ]);
      channels = chRes.channels || [];
      logs = logRes.logs || [];
      notifBoards = boardRes.boards || [];
    } catch (err) {
      setErr(err);
      return;
    }

    const plugins = pluginRes.plugins || [];
    const ch = channels.find((c) => c.id === selectedChannelId) || channels[0] || {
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
    const pluginLabel = (type) => plugins.find((p) => p.plugin_type === type)?.display_name || type;
    const isEmail = ch.plugin_type === 'email';
    const isMattermost = ch.plugin_type === 'mattermost';

    // Which channel is being edited, plus add / delete. One channel = one destination.
    const chSel = el('select', 'form-select form-select-sm notif-channel-sel');
    chSel.setAttribute('aria-label', t('notifChannelPick'));
    for (const c of channels) {
      const kind = pluginLabel(c.plugin_type);
      const opt = el('option', null, c.name === kind ? c.name : `${c.name} (${kind})`);
      opt.value = c.id;
      chSel.appendChild(opt);
    }
    chSel.value = ch.id;
    chSel.addEventListener('change', () => {
      selectedChannelId = chSel.value;
      renderActiveTab();
    });
    const addSel = el('select', 'form-select form-select-sm notif-channel-add');
    addSel.setAttribute('aria-label', t('notifChannelAdd'));
    const addHead = el('option', null, t('notifChannelAdd'));
    addHead.value = '';
    addSel.appendChild(addHead);
    for (const p of plugins) {
      const opt = el('option', null, p.display_name);
      opt.value = p.plugin_type;
      addSel.appendChild(opt);
    }
    addSel.addEventListener('change', async () => {
      const type = addSel.value;
      if (!type) return;
      setErr(null);
      try {
        // A new channel writes in the language its creator is reading.
        const res = await api.createNotificationChannel({ plugin_type: type, language: getLang() });
        selectedChannelId = res.channel.id;
        await renderActiveTab();
      } catch (err) {
        addSel.value = '';
        setErr(err);
      }
    });
    leftCtl.append(chSel, addSel);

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
    const delBtn = el('button', 'btn btn-sm btn-danger-outline', t('deleteBtn'));
    delBtn.type = 'button';
    delBtn.hidden = channels.length <= 1;
    delBtn.addEventListener('click', async () => {
      const ok = await openConfirmModal({
        message: t('notifChannelDeleteMsg', { name: ch.name }),
        danger: true,
      });
      if (!ok) return;
      setErr(null);
      try {
        await api.deleteNotificationChannel(ch.id);
        selectedChannelId = null;
        await renderActiveTab();
      } catch (err) {
        setErr(err);
      }
    });
    rightCtl.append(delBtn, testBtn, runBtn, saveBtn);
    topBar.append(leftCtl, rightCtl);
    form.appendChild(topBar);

    // Config Grid
    const cfgGrid = el('div', 'notif-cfg-grid');

    const mkField = (labelText, input, rowClass = '') => {
      const row = el('div', `form-row ${rowClass}`.trim());
      const label = el('label', 'form-label', labelText);
      row.append(label, input);
      input.setAttribute('aria-label', labelText);
      return row;
    };

    const nameIn = el('input', 'form-input form-input-sm');
    nameIn.value = ch.name || '';
    nameIn.maxLength = 60;
    const nameRow = mkField(t('notifChannelName'), nameIn);

    const whIn = el('input', 'form-input form-input-sm mono');
    whIn.type = 'url';
    whIn.placeholder = WEBHOOK_PLACEHOLDERS[ch.plugin_type] || 'https://';
    whIn.value = cfg.webhook_url || '';
    const whRow = mkField(t('notifWebhookUrl'), whIn, 'notif-wh-col');

    // E-mail: the SMTP server that sends, and who the mail is from. Each owner gets their own
    // message at the address set under Users; the stored password never comes back here.
    const hostIn = el('input', 'form-input form-input-sm mono');
    hostIn.value = cfg.smtp_host || '';
    hostIn.placeholder = 'smtp.example.com';
    const portIn = el('input', 'form-input form-input-sm mono');
    portIn.type = 'number';
    portIn.min = '1';
    portIn.max = '65535';
    portIn.value = cfg.smtp_port ? String(cfg.smtp_port) : '';
    const secSel = el('select', 'form-select form-select-sm');
    for (const [value, label] of [
      ['starttls', 'STARTTLS'],
      ['ssl', 'SSL / TLS'],
      ['none', t('notifSmtpSecurityNone')],
    ]) {
      const opt = el('option', null, label);
      opt.value = value;
      secSel.appendChild(opt);
    }
    secSel.value = cfg.smtp_security || 'starttls';
    // The port follows the security mode until someone types one.
    const SMTP_PORTS = { starttls: 587, ssl: 465, none: 25 };
    secSel.addEventListener('change', () => {
      if (Object.values(SMTP_PORTS).includes(Number(portIn.value)) || !portIn.value) {
        portIn.value = String(SMTP_PORTS[secSel.value]);
      }
    });
    const smtpUserIn = el('input', 'form-input form-input-sm mono');
    smtpUserIn.value = cfg.smtp_username || '';
    smtpUserIn.autocomplete = 'off';
    const smtpPwIn = el('input', 'form-input form-input-sm mono');
    smtpPwIn.type = 'password';
    smtpPwIn.autocomplete = 'new-password';
    smtpPwIn.placeholder = cfg.smtp_password_set ? t('notifSmtpPasswordKept') : '';
    const fromIn = el('input', 'form-input form-input-sm');
    fromIn.type = 'email';
    fromIn.value = cfg.from_address || '';
    fromIn.placeholder = 'wbs@example.com';
    const fromNameIn = el('input', 'form-input form-input-sm');
    fromNameIn.value = cfg.from_name || '';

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

    // Message language is per channel: scheduled digests have no "current user" language.
    const langRow = el('div', 'form-row');
    langRow.appendChild(el('label', 'form-label', t('notifLanguage')));
    const langSel = el('select', 'form-select form-select-sm');
    for (const { code, label: name } of LANGUAGES) {
      const opt = el('option', null, name);
      opt.value = code;
      langSel.appendChild(opt);
    }
    langSel.value = LANGUAGES.some((l) => l.code === cfg.language) ? cfg.language : 'ja';
    langRow.appendChild(langSel);

    if (isEmail) {
      cfgGrid.classList.add('notif-cfg-grid-mail');
      cfgGrid.append(
        nameRow,
        timeRow,
        langRow,
        mkField(t('notifSmtpHost'), hostIn),
        mkField(t('notifSmtpSecurity'), secSel),
        mkField(t('notifSmtpPort'), portIn),
        mkField(t('notifSmtpUsername'), smtpUserIn),
        mkField(t('notifSmtpPassword'), smtpPwIn),
        mkField(t('notifFromAddress'), fromIn),
        mkField(t('notifFromName'), fromNameIn)
      );
    } else if (isMattermost) {
      nameRow.classList.add('notif-span-2');
      cfgGrid.append(whRow, timeRow, chanRow, userRow, langRow, nameRow);
    } else {
      cfgGrid.append(whRow, timeRow, langRow, nameRow);
    }
    form.appendChild(cfgGrid);
    if (isEmail) form.appendChild(el('p', 'admin-help', t('notifEmailHelp')));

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

    // Which boards this channel reports on. Nothing ticked = every board, so a single-board
    // instance needs no setting at all and the row only appears once there is a second board.
    const boardChecks = [];
    // An archived board sends nothing; one the channel is still bound to stays listed (ticked),
    // so a channel that went quiet for that reason shows why instead of reading "all boards".
    const wanted = new Set(Array.isArray(cfg.board_ids) ? cfg.board_ids : []);
    const listedBoards = notifBoards.filter((b) => !b.archived || wanted.has(b.id));
    if (listedBoards.length > 1 || listedBoards.some((b) => wanted.has(b.id))) {
      const boardsBar = el('div', 'notif-events-bar');
      boardsBar.appendChild(el('span', 'form-label', t('notifBoardsLabel')));
      for (const b of listedBoards) {
        const lbl = el('label', 'tb-check');
        const chk = el('input');
        chk.type = 'checkbox';
        chk.checked = wanted.has(b.id);
        chk.dataset.boardId = String(b.id);
        const name = b.archived ? `${b.name} (${t('boardArchivedGroup')})` : b.name;
        lbl.append(chk, el('span', '', name));
        boardsBar.appendChild(lbl);
        boardChecks.push(chk);
      }
      const allHint = el('span', 'notif-boards-all', t('notifBoardsAll'));
      const syncAllHint = () => {
        allHint.hidden = boardChecks.some((c) => c.checked);
      };
      boardsBar.addEventListener('change', syncAllHint);
      syncAllHint();
      boardsBar.appendChild(allHint);
      form.appendChild(boardsBar);
    }

    // Template + Placeholder chips + Live preview
    const tplRow = el('div', 'form-row');
    tplRow.appendChild(el('label', 'form-label', t('notifTemplate')));

    const chipsRow = el('div', 'notif-chips-row');
    const placeholders = [
      '{event}',
      '{task_name}',
      '{task_link}',
      '{task_url}',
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
            language: langSel.value,
          });
          previewBox.textContent = res.rendered_text || '';
        } catch {
          previewBox.textContent = '';
        }
      }, 220);
    };
    tplArea.addEventListener('input', triggerPreview);
    langSel.addEventListener('change', triggerPreview);
    triggerPreview();

    const collectPayload = () => {
      const events = [];
      for (const item of [evEndToday, evBeforeEnd, evOverdue, evStartToday]) {
        if (item.chk.checked) events.push(item.chk.dataset.eventKey);
      }
      const pluginConfig = isEmail
        ? {
            smtp_host: hostIn.value.trim(),
            smtp_port: portIn.value.trim() ? Number(portIn.value) : null,
            smtp_security: secSel.value,
            smtp_username: smtpUserIn.value.trim(),
            // Empty = keep the stored password; it is cleared together with the user name.
            smtp_password: smtpPwIn.value,
            smtp_password_clear: !smtpUserIn.value.trim() && !smtpPwIn.value,
            from_address: fromIn.value.trim(),
            from_name: fromNameIn.value.trim(),
          }
        : {
            webhook_url: whIn.value.trim(),
            ...(isMattermost ? { channel: chanIn.value.trim(), username: userIn.value.trim() } : {}),
          };
      return {
        name: nameIn.value.trim() || ch.name,
        enabled: enChk.checked,
        schedule_time: timeIn.value || '09:00',
        days_before_end: Math.max(1, Math.min(30, parseInt(evBeforeEnd.daysIn.value, 10) || 1)),
        events,
        template_text: tplArea.value,
        config: {
          ...cfg,
          ...pluginConfig,
          language: langSel.value,
          board_url: cfg.board_url || window.location.origin,
          board_ids: boardChecks.filter((c) => c.checked).map((c) => Number(c.dataset.boardId)),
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

    // Adds tasks to the board that is open behind this dialog; nothing existing is replaced.
    const importCsvBtn = el('button', 'btn btn-sm btn-secondary', t('csvImportOpen'));
    importCsvBtn.type = 'button';
    importCsvBtn.addEventListener('click', () => {
      openCsvImportModal({
        onImported: () => onBoardChanged?.(),
        onConflict: () => onBoardChanged?.(),
        onToast,
      });
    });

    btnRow.append(dlDb, dlJson, runBtn);
    // Not on a phone, on an archived board or while a snapshot is shown: the board is read-only there.
    if (canImportTasks) btnRow.appendChild(importCsvBtn);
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

