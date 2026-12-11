// Small non-blocking notifications ("Copied", "New PB!", sync errors).
// Styles live in css/base.css (.toasts, .toast, .toast-<kind>).

import { h } from '../util/dom.js';

function container() {
  let el = document.getElementById('toasts');
  if (!el) {
    el = h('div', { id: 'toasts', class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  return el;
}

/**
 * Where the stack belongs while it is shown. An open modal dialog makes the rest of the page
 * inert, a popover drawn above it included: a tap on a toast would reach whatever is under
 * it. Inside the topmost modal dialog the toasts stay usable. js/ui/dialog.js appends each
 * dialog to <body> as it opens it, so the last one is the topmost.
 */
function home() {
  return [...document.querySelectorAll('dialog:modal')].at(-1) ?? document.body;
}

/**
 * Open modal dialogs sit in the browser's top layer, above everything else, so a toast
 * shown while Settings (or any dialog) is open would be hidden behind it. Where the Popover
 * API exists, the toast stack is a manual popover; re-opening it makes it the newest
 * top-layer element, above any dialog opened since. Elsewhere the normal stacking applies.
 * The top layer is also above #timer-overlay, so css/base.css hides the stack and lets
 * touches through while an attempt is underway.
 */
function bringToFront(el) {
  if (typeof el.showPopover !== 'function') return;
  try {
    if (!el.hasAttribute('popover')) el.setAttribute('popover', 'manual');
    const parent = home();
    // Moving the stack closes its popover; it opens again below.
    if (el.parentElement !== parent) parent.append(el);
    if (el.matches(':popover-open')) el.hidePopover();
    el.showPopover();
  } catch {
    // Refused (e.g. not connected): keep the normal stacking.
  }
}

/**
 * js/ui/dialog.js calls this as soon as a dialog closes. If the stack is inside it, it moves
 * to the next modal dialog down, or back to <body>, so its toasts stay on screen and are not
 * removed with the dialog.
 */
export function moveToastsOutOf(dialog) {
  const el = document.getElementById('toasts');
  if (!el || !dialog.contains(el)) return;
  if (el.childElementCount > 0) bringToFront(el);
  else home().append(el);
}

function sendToBack(el) {
  if (el.childElementCount > 0 || typeof el.hidePopover !== 'function') return;
  try {
    if (el.matches(':popover-open')) el.hidePopover();
  } catch {
    // Nothing to do.
  }
}

/**
 * Show a toast.
 * @param {string} message
 * @param {object} [opts]
 * @param {'info'|'success'|'error'|'pb'} [opts.kind]
 * @param {number} [opts.timeout]  ms before it disappears (0 keeps it until dismissed)
 * @param {{label: string, onClick: () => void}} [opts.action]  optional button (e.g. "Undo")
 * @returns {() => void} dismiss function
 */
export function toast(message, { kind = 'info', timeout = 3000, action } = {}) {
  const el = h(
    'div',
    { class: `toast toast-${kind}` },
    h('span', { class: 'toast-msg' }, message),
    action &&
      h(
        'button',
        {
          type: 'button',
          class: 'toast-action',
          onclick: () => {
            dismiss();
            action.onClick();
          },
        },
        action.label,
      ),
  );
  const stack = container();
  stack.append(el);
  bringToFront(stack);
  requestAnimationFrame(() => el.classList.add('toast-in'));
  let timer = timeout ? setTimeout(dismiss, timeout) : null;
  let dismissed = false;
  function dismiss() {
    if (dismissed) return;
    dismissed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    el.classList.remove('toast-in');
    setTimeout(() => {
      el.remove();
      sendToBack(stack);
    }, 250);
  }
  return dismiss;
}
