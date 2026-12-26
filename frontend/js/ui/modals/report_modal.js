// Confluence Wiki / Plain-Text Progress Report Export Modal
import { buildTasksCsv } from '../../core/csv.js';
import { t } from '../../core/i18n.js';
import { buildReportText } from '../../core/report.js';
import { el, pushModal } from './shared.js';

// 7. Confluence / Text Report Export Modal (Accessible to ALL Logged-In Users)
// ---------------------------------------------------------------------------
export function openReportModal({ board, activeFilter, onToast }) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-lg');
  let close = () => {};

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
  const optCsv = el('option', '', t('reportFormatCsv'));
  optCsv.value = 'csv';
  fmtSel.append(optText, optWiki, optCsv);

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
    const isCsv = fmtSel.value === 'csv';
    cfChk.inp.disabled = isCsv; // the CSV has a fixed column set
    if (isCsv) {
      previewArea.value = buildTasksCsv(board, {
        includeDone: doneChk.inp.checked,
        filteredOnly: filtChk.inp.checked,
        filter: activeFilter,
      });
      return;
    }
    previewArea.value = buildReportText(board, {
      format: fmtSel.value,
      includeDone: doneChk.inp.checked,
      includeCustom: cfChk.inp.checked,
      filteredOnly: filtChk.inp.checked,
      filter: activeFilter,
      t,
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
    const isCsv = fmtSel.value === 'csv';
    // The byte-order mark makes spreadsheet programs read the CSV as UTF-8.
    const blob = isCsv
      ? new Blob(['\ufeff', previewArea.value], { type: 'text/csv;charset=utf-8' })
      : new Blob([previewArea.value], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = isCsv ? `wbs-tasks-${today}.csv` : `wbs-report-${today}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
  // Prints the chart as it is on screen (scale, filters, collapsed groups); "Save as PDF" in the
  // browser's print dialog gives a PDF.
  const printBtn = el('button', 'btn btn-sm btn-secondary', t('reportPrintBtn'));
  printBtn.type = 'button';
  printBtn.addEventListener('click', () => {
    close();
    window.print();
  });
  leftBtns.append(copyBtn, dlBtn, printBtn);

  const closeBtn = el('button', 'btn btn-secondary', t('closeBtn'));
  closeBtn.type = 'button';
  footer.append(leftBtns, closeBtn);

  dialog.append(header, body, footer);
  overlay.appendChild(dialog);
  close = pushModal(overlay);
  closeX.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());
}

