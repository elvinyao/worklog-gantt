// Parent-Child Task Templates Panel & Standalone Modal
import { api } from '../../core/api.js';
import { getTypeName, t, translateError } from '../../core/i18n.js';
import { buildTemplatePayload } from '../../core/template_helpers.js';
import { el, openConfirmModal, pushModal } from './shared.js';

// 5. Shared Templates Panel + Standalone Modal
// ---------------------------------------------------------------------------
export async function renderTemplatesPanel(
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
      if (draft.children.length > 0) {
        // Column names: three of the fields are bare numbers that mean nothing without one.
        const head = el('div', 'tpl-child-row tpl-child-head');
        head.setAttribute('aria-hidden', 'true');
        for (const key of ['fieldName', 'fieldType', 'fieldOwner', 'tplOffset', 'colDays', 'tplLane']) {
          const cell = el('span', 'tpl-child-th', t(key));
          cell.title = t(key);
          head.appendChild(cell);
        }
        // Stand-ins for the milestone box and the remove button, so the columns line up.
        head.append(el('span', 'tpl-child-pad-ms'), el('span', 'tpl-child-pad-btn'));
        childList.appendChild(head);
      }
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

        const cMsWrap = el('label', 'tb-check tpl-ms-check');
        cMsWrap.title = t('milestoneLabel');
        const cMs = el('input');
        cMs.type = 'checkbox';
        cMs.checked = Boolean(c.is_milestone);
        cMs.addEventListener('change', () => {
          c.is_milestone = cMs.checked;
          if (c.is_milestone) {
            c.duration_days = 1;
            cDur.value = '1';
          }
        });
        cMsWrap.append(cMs, el('span', '', '🚩'));

        const rmBtn = el('button', 'icon-btn icon-btn-sm', '×');
        rmBtn.type = 'button';
        rmBtn.addEventListener('click', () => {
          draft.children.splice(idx, 1);
          renderChildrenRows();
        });

        row.append(cName, cType, cOwner, cOff, cDur, cLane, cMsWrap, rmBtn);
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
        is_milestone: false,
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
      const payload = buildTemplatePayload(
        {
          name: nameIn.value,
          groupName: gNameIn.value,
          groupDurationDays: gDurIn.value,
          defaultOwnerId: defOwnerSel.value,
          note: noteIn.value,
        },
        draft.children
      );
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

