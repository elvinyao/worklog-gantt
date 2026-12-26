// Pure Tab-key focus-trap decision for modal dialogs (no DOM access; unit-tested in Node).

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export const TRAP_NATIVE = null;
export const TRAP_BLOCK = -1;

/**
 * Decide where Tab / Shift+Tab should land while a modal is open.
 *
 * @param {object} args
 * @param {number} args.count        Number of focusable elements inside the top modal.
 * @param {number} args.activeIndex  Index of the focused element among them, or -1 when focus is outside the modal.
 * @param {boolean} args.shiftKey    True for Shift+Tab.
 * @returns {number|null} Index to focus, TRAP_BLOCK (-1) to swallow the key, or TRAP_NATIVE (null) to let the browser move focus.
 */
export function resolveTrapFocusIndex({ count, activeIndex, shiftKey = false }) {
  const total = Number.isInteger(count) ? count : 0;
  if (total <= 0) return TRAP_BLOCK;
  const last = total - 1;
  if (!Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex > last) {
    return shiftKey ? last : 0;
  }
  if (shiftKey && activeIndex === 0) return last;
  if (!shiftKey && activeIndex === last) return 0;
  return TRAP_NATIVE;
}
