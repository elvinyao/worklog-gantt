// Kanban of one parent task: its tasks as cards in three status columns.
import { getTodayInTz, makeCalendarSet } from '../../core/calendar.js';
import { getStatusInfo, t } from '../../core/i18n.js';
import { buildKanban, kanbanCardDates, neighbourStatus, settleKanbanMove } from '../../core/kanban.js';
import { el, pushModal } from './shared.js';

const CARD_MIME = 'application/x-wbs-kanban-card';

// `getBoard()` returns the board on screen; `canMove(task)` says whether the signed-in user may
// change that task's status; `onMove(task, status)` saves it and resolves once the board was
// updated (the caller then calls `refresh()`); `getEditState()` is `{ editing, canToggle }` for
// the page's edit switch and `onToggleEdit()` flips it. Returns
// `{ refresh, close, isOpen, focusCard, groupId }`; `onMove` resolves to whether the card moved.
export function openKanbanModal({
  groupId,
  getBoard,
  canMove,
  getEditState,
  onToggleEdit,
  onMove,
  onOpenTask,
  onClose,
  onToast,
}) {
  const overlay = el('div', 'modal-overlay');
  const dialog = el('div', 'modal-dialog modal-kanban');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');

  const header = el('div', 'modal-header');
  const titleWrap = el('div', 'modal-title-wrap kb-title-wrap');
  const title = el('h3', 'modal-title kb-title');
  const summary = el('span', 'badge badge-neutral mono');
  // The page's edit switch, repeated here: cards move only while it is on.
  const editBtn = el('button', 'btn btn-xxs kb-edit-toggle');
  editBtn.type = 'button';
  editBtn.title = t('editMode');
  editBtn.addEventListener('click', () => onToggleEdit?.());
  // Where the switch does not apply (an earlier snapshot, an archived board).
  const readOnly = el('span', 'badge badge-neutral', t('kanbanReadOnly'));
  titleWrap.append(title, summary, editBtn, readOnly);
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
  closeX.setAttribute('aria-label', t('closeBtn'));
  headerActs.append(copyLinkBtn, closeX);
  header.append(titleWrap, headerActs);

  const track = el('div', 'kb-track');
  const trackFill = el('div', 'kb-track-fill');
  track.appendChild(trackFill);

  // Phone widths show one column at a time; these pick it.
  const tabs = el('div', 'kb-tabs');
  tabs.setAttribute('role', 'tablist');
  const boardEl = el('div', 'kb-board');
  const empty = el('div', 'kb-empty', t('kanbanEmpty'));
  const body = el('div', 'modal-body kb-body');
  body.append(tabs, boardEl, empty);
  dialog.append(header, track, body);
  overlay.appendChild(dialog);

  let activeStatus = 'in_progress';
  let pickedTab = false;
  const busy = new Set();
  let open = true;

  const close = pushModal(overlay, () => {
    open = false;
    onClose?.();
  });
  closeX.addEventListener('click', () => close());

  const isOneColumn = () => window.matchMedia('(max-width: 671.98px)').matches;

  const focusIsLost = () => !document.activeElement || document.activeElement === document.body;

  // Focus goes to the card; where its column is not on screen (phone), to the tabs.
  // Never takes focus out of a dialog stacked above the kanban.
  function focusCard(taskId, dir = 'name') {
    if (!isOpen() || !(focusIsLost() || overlay.contains(document.activeElement))) return;
    const card = boardEl.querySelector(`.kb-card[data-task-id="${CSS.escape(taskId)}"]`);
    const onCard = card?.querySelector(`.kb-move[data-dir="${dir}"]`) || card?.querySelector('.kb-card-name');
    const target = onCard?.getClientRects().length ? onCard : tabs.querySelector('.kb-tab.is-active');
    target?.focus({ preventScroll: true });
  }

  // One move at a time: each request carries the board revision the previous one returns.
  async function move(task, toStatus, focusKey) {
    if (!toStatus || busy.size > 0 || !canMove(task)) return;
    busy.add(task.id);
    render();
    const moved = await settleKanbanMove(onMove, task, toStatus);
    busy.delete(task.id);
    if (!isOpen()) return;
    render();
    focusCard(task.id, focusKey);
    // The card left the only column on screen: say where it went.
    if (moved && isOneColumn()) {
      onToast?.(t('kanbanMoved', { status: getStatusInfo(toStatus).label }), 'success');
    }
  }

  function buildCard(task, status, ctx) {
    const movable = canMove(task) && busy.size === 0;
    const card = el('div', 'kb-card');
    card.dataset.taskId = task.id;
    if (busy.has(task.id)) card.classList.add('is-busy');
    if (movable) card.classList.add('is-movable');
    const type = ctx.types.get(task.type_id);
    if (type?.color) card.style.borderLeftColor = type.color;

    const name = el('button', 'kb-card-name');
    name.type = 'button';
    if (task.is_milestone) name.appendChild(el('span', 'kb-card-flag', '🚩'));
    name.appendChild(document.createTextNode(task.name));
    name.title = task.name;
    name.addEventListener('click', () => onOpenTask?.(task.id));
    card.appendChild(name);

    const meta = el('div', 'kb-card-meta');
    const owner = ctx.users.get(task.owner_id);
    const ownerEl = el('span', 'kb-card-owner');
    const dot = el('span', 'owner-dot');
    if (owner?.color) dot.style.backgroundColor = owner.color;
    ownerEl.append(dot, el('span', 'kb-card-owner-name', owner?.display_name || '?'));
    const dates = kanbanCardDates(task, ctx.holidaySet, ctx.today);
    const datesEl = el('span', 'kb-card-dates mono', dates.range);
    if (dates.overdue) datesEl.classList.add('is-overdue');
    meta.append(ownerEl, datesEl);
    card.appendChild(meta);

    const progress = Math.max(0, Math.min(100, Math.round(Number(task.progress) || 0)));
    const foot = el('div', 'kb-card-foot');
    const prev = neighbourStatus(status, -1);
    const next = neighbourStatus(status, 1);
    const moveBtn = (to, dir, glyph) => {
      const btn = el('button', 'kb-move', glyph);
      btn.type = 'button';
      btn.dataset.dir = dir;
      const label = t('kanbanMoveTo', { status: getStatusInfo(to).label });
      btn.title = label;
      btn.setAttribute('aria-label', `${task.name}: ${label}`);
      btn.addEventListener('click', () => move(task, to, dir));
      return btn;
    };
    const bar = el('div', 'kb-card-progress');
    const fill = el('div', 'kb-card-progress-fill');
    fill.style.width = `${progress}%`;
    bar.appendChild(fill);
    // Editing is on, yet this card stays put: it is someone else's task.
    if (ctx.editing && !canMove(task)) {
      const lock = el('span', 'kb-card-lock', '🔒');
      lock.title = t('kanbanLocked');
      lock.setAttribute('role', 'img');
      lock.setAttribute('aria-label', t('kanbanLocked'));
      foot.appendChild(lock);
    }
    if (movable && prev) foot.appendChild(moveBtn(prev, 'prev', '‹'));
    foot.append(bar, el('span', 'kb-card-pct mono', `${progress}%`));
    if (movable && next) foot.appendChild(moveBtn(next, 'next', '›'));
    card.appendChild(foot);

    if (movable) {
      card.draggable = true;
      card.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData(CARD_MIME, task.id);
        e.dataTransfer.setData('text/plain', task.name);
        e.dataTransfer.effectAllowed = 'move';
        card.classList.add('is-dragging');
        boardEl.dataset.dragFrom = status;
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('is-dragging');
        delete boardEl.dataset.dragFrom;
        for (const col of boardEl.querySelectorAll('.is-drop')) col.classList.remove('is-drop');
      });
    }
    return card;
  }

  function render() {
    if (!isOpen()) return;
    const board = getBoard();
    const model = buildKanban(board.tasks, groupId);
    if (!model) {
      close();
      return;
    }
    const edit = getEditState?.() || { editing: false, canToggle: false };
    const ctx = {
      users: new Map((board.users || []).map((u) => [u.id, u])),
      types: new Map((board.task_types || []).map((tp) => [tp.id, tp])),
      holidaySet: makeCalendarSet(board.holidays, board.special_workdays, board.work_week),
      today: getTodayInTz(board.timezone),
      // A lock means "not yours"; a snapshot or an archived board is read-only for everyone.
      editing: Boolean(edit.editing && edit.canToggle),
    };
    // The nodes are rebuilt below: remember which control had focus.
    const active = overlay.contains(document.activeElement) ? document.activeElement : null;
    const focusedTab = active?.closest('.kb-tab')?.dataset.status;
    const focusedCard = active?.closest('.kb-card')?.dataset.taskId;
    const focusedDir = active?.dataset.dir || 'name';
    const all = model.columns.flatMap((column) => column.tasks);

    title.textContent = model.group.name;
    title.title = model.group.name;
    dialog.setAttribute('aria-label', model.group.name);
    summary.textContent = `${model.progress}% · ${model.done}/${model.total}`;
    editBtn.hidden = !edit.canToggle;
    editBtn.textContent = edit.editing ? t('editModeOn') : t('editModeOff');
    editBtn.setAttribute('aria-pressed', String(edit.editing));
    editBtn.className = `btn btn-xxs kb-edit-toggle ${edit.editing ? 'btn-primary-soft' : 'btn-secondary'}`;
    readOnly.hidden = edit.canToggle;
    trackFill.style.width = `${model.progress}%`;
    empty.hidden = model.total > 0;
    boardEl.hidden = model.total === 0;
    tabs.hidden = model.total === 0;

    // Open on the first column that has cards, until the user picks one.
    if (!pickedTab && model.total > 0 && model.columns.find((c) => c.status === activeStatus).tasks.length === 0) {
      activeStatus = model.columns.find((c) => c.tasks.length > 0).status;
    }

    const scroll = new Map([...boardEl.querySelectorAll('.kb-col-list')].map((list) => [list.dataset.status, list.scrollTop]));
    tabs.replaceChildren();
    boardEl.replaceChildren();
    for (const column of model.columns) {
      const info = getStatusInfo(column.status);

      const tab = el('button', 'kb-tab');
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.dataset.status = column.status;
      tab.setAttribute('aria-selected', String(column.status === activeStatus));
      if (column.status === activeStatus) tab.classList.add('is-active');
      tab.append(el('span', null, info.label), el('span', 'kb-count mono', String(column.tasks.length)));
      tab.addEventListener('click', () => {
        activeStatus = column.status;
        pickedTab = true;
        render();
      });
      tabs.appendChild(tab);

      const col = el('section', 'kb-col');
      col.dataset.status = column.status;
      if (column.status === activeStatus) col.classList.add('is-active');
      const head = el('div', 'kb-col-head');
      head.append(
        el('span', `status-icon status-${info.key}`, info.icon),
        el('span', 'kb-col-label', info.label),
        el('span', 'kb-count mono', String(column.tasks.length))
      );
      const list = el('div', 'kb-col-list');
      list.dataset.status = column.status;
      for (const task of column.tasks) list.appendChild(buildCard(task, column.status, ctx));
      col.append(head, list);

      col.addEventListener('dragover', (e) => {
        if (!e.dataTransfer.types.includes(CARD_MIME) || boardEl.dataset.dragFrom === column.status) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        col.classList.add('is-drop');
      });
      col.addEventListener('dragleave', (e) => {
        if (!col.contains(e.relatedTarget)) col.classList.remove('is-drop');
      });
      col.addEventListener('drop', (e) => {
        const taskId = e.dataTransfer.getData(CARD_MIME);
        col.classList.remove('is-drop');
        if (!taskId) return;
        e.preventDefault();
        const task = buildKanban(getBoard().tasks, groupId)
          ?.columns.flatMap((c) => c.tasks)
          .find((item) => item.id === taskId);
        if (task) move(task, column.status, 'name');
      });
      boardEl.appendChild(col);
      list.scrollTop = scroll.get(column.status) || 0;
    }
    if (focusedTab) tabs.querySelector(`.kb-tab[data-status="${focusedTab}"]`)?.focus({ preventScroll: true });
    else if (focusedCard) focusCard(focusedCard, focusedDir);
  }

  function isOpen() {
    return open && overlay.isConnected;
  }

  render();
  if (isOpen()) (boardEl.querySelector('.kb-card-name') || closeX).focus({ preventScroll: true });

  return { refresh: render, close: () => isOpen() && close(), isOpen, focusCard, groupId };
}
