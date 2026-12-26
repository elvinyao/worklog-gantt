// Import tasks from a CSV file into the selected board (administrators).
// The file is checked by the server first (dry run); nothing is written until "Import".
import { api } from '../../core/api.js';
import { TASK_CSV_COLUMNS } from '../../core/csv.js';
import { t, translateError } from '../../core/i18n.js';
import { el, pushModal } from './shared.js';

export function openCsvImportModal({ onImported, onConflict, onToast }) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-md');

  const header = el('div', 'modal-header');
  header.appendChild(el('h3', 'modal-title', t('csvImportTitle')));
  const closeX = el('button', 'icon-btn modal-close', '×');
  closeX.type = 'button';
  header.appendChild(closeX);

  const body = el('div', 'modal-body');
  body.appendChild(el('p', 'modal-lead', t('csvImportLead')));
  body.appendChild(el('p', 'admin-help mono', TASK_CSV_COLUMNS.join(', ')));

  const fileIn = el('input', 'form-input csv-import-status');
  fileIn.type = 'file';
  fileIn.accept = '.csv,text/csv';
  fileIn.setAttribute('aria-label', t('csvImportTitle'));
  body.appendChild(fileIn);

  const status = el('p', 'admin-help csv-import-status');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const errBox = el('div', 'form-error csv-import-status');
  errBox.hidden = true;
  const errList = el('ul', 'csv-import-errors');
  errList.hidden = true;
  body.append(status, errBox, errList);

  const footer = el('div', 'modal-footer');
  const cancelBtn = el('button', 'btn btn-secondary', t('cancelBtn'));
  cancelBtn.type = 'button';
  const importBtn = el('button', 'btn btn-primary', t('csvImportBtn'));
  importBtn.type = 'button';
  importBtn.disabled = true;
  footer.append(cancelBtn, importBtn);

  dialog.append(header, body, footer);
  overlay.appendChild(dialog);
  const close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => close());

  const showReport = (report) => {
    const lines = [t('csvImportSummary', { rows: report.rows, groups: report.groups })];
    if (report.adjusted > 0) lines.push(t('csvImportAdjusted', { count: report.adjusted }));
    status.textContent = lines.join(' ');
    status.hidden = Boolean(report.error_count);

    errList.innerHTML = '';
    for (const e of report.errors || []) {
      const where = e.row ? `${t('csvImportRow', { row: e.row })}: ` : '';
      errList.appendChild(el('li', '', `${where}${e.message}`));
    }
    errList.hidden = !report.error_count;
    errBox.textContent = report.error_count ? t('csvImportErrors', { count: report.error_count }) : '';
    errBox.hidden = !report.error_count;
    importBtn.disabled = Boolean(report.error_count) || report.rows === 0;
  };

  const showFailure = (err) => {
    status.hidden = true;
    importBtn.disabled = true;
    if (Array.isArray(err?.data?.errors) && err.data.errors.length) {
      showReport(err.data);
      return;
    }
    errList.hidden = true;
    errBox.textContent = translateError(err);
    errBox.hidden = false;
  };

  // The newest check wins: picking a second file while the first is being checked must not
  // let the first answer enable the button.
  let checkSeq = 0;
  let chosen = null;
  const runCheck = async () => {
    const seq = ++checkSeq;
    importBtn.disabled = true;
    errBox.hidden = true;
    errList.hidden = true;
    status.hidden = true;
    if (!chosen) return;
    try {
      const report = await api.importTasksCsv(chosen, { dryRun: true });
      if (seq === checkSeq) showReport(report);
    } catch (err) {
      if (seq === checkSeq) showFailure(err);
    }
  };
  // A browser does not report picking the same file again, and "fix the file, pick it again"
  // is the normal way through this dialog: forget the selection whenever the picker opens.
  fileIn.addEventListener('click', () => {
    fileIn.value = '';
    // Closing the picker without a file leaves nothing chosen, so nothing can be imported.
    chosen = null;
    runCheck();
  });
  fileIn.addEventListener('change', () => {
    chosen = fileIn.files?.[0] || null;
    runCheck();
  });

  importBtn.addEventListener('click', async () => {
    if (!chosen) return;
    importBtn.disabled = true;
    try {
      const res = await api.importTasksCsv(chosen, { dryRun: false });
      onToast?.(t('csvTasksImported', { count: res.rows }), 'success');
      close();
      await onImported?.(res);
    } catch (err) {
      if (err?.error_code === 'BOARD_CONFLICT') {
        // Someone changed the board meanwhile: load it, then check the file against the new state.
        await onConflict?.(err);
        await runCheck();
        return;
      }
      showFailure(err);
    }
  });
}
