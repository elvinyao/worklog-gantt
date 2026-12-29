// Modal dialog barrel re-exports (decomposed under frontend/js/ui/modals/)

export {
  closeAllModals,
  hasOpenModal,
  openConfirmModal,
  openPasswordModal,
  openPromptModal,
} from './modals/shared.js';
export { openTaskModal } from './modals/task_modal.js';
export { openKanbanModal } from './modals/kanban_modal.js';
export { openAdminModal } from './modals/admin_modal.js';
export { openTemplatesModal } from './modals/templates_modal.js';
export { openRecurringModal } from './modals/recurring_modal.js';
export { openReportModal } from './modals/report_modal.js';
export { openCsvImportModal } from './modals/csv_import_modal.js';
