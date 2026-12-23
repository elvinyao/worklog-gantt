// Recurring (Cron) Task Rules Panel & Standalone Modal
import { api } from '../../core/api.js';
import { getTypeName, t, translateError } from '../../core/i18n.js';
import { el, pushModal } from './shared.js';

// 6. Shared Recurring (Cron) Panel + Standalone Modal
// ---------------------------------------------------------------------------
export async function renderRecurringPanel(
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

