// Modal dialogs built on the native <dialog> element (focus trapping, Esc to close).
// Styles live in css/base.css (.dlg, .dlg-inner, .dlg-head, .dlg-body, .dlg-actions).

import { h } from '../util/dom.js';
import { icon } from './icons.js';
import { moveToastsOutOf } from './toast.js';

/** True while any modal dialog is open (the timer ignores keys/touches then). */
export function anyDialogOpen() {
  return document.querySelector('dialog[open]') !== null;
}

/**
 * Open a modal dialog.
 *
 * @param {object} opts
 * @param {string} opts.title
 * @param {Node|Node[]|string} opts.body       content (build it with h(); never innerHTML user data)
 * @param {Array<{label: string, kind?: 'primary'|'danger'|'ghost', value?: any,
 *                onClick?: (close: (value?: any) => void) => void}>} [opts.actions]
 *        footer buttons; without onClick a button closes the dialog with its `value`
 * @param {string} [opts.className]            extra class on the <dialog>
 * @param {'normal'|'wide'|'full'} [opts.size] 'full' fills the screen on phones
 * @param {(value: any) => void} [opts.onClose] called once, after the dialog closes
 * @returns {{ el: HTMLDialogElement, body: HTMLElement, close: (value?: any) => void }}
 */
export function openDialog({ title, body, actions = [], className = '', size = 'normal', onClose } = {}) {
  const titleId = `dlg-title-${Math.random().toString(36).slice(2, 9)}`;
  const content = h('div', { class: 'dlg-body' }, body);
  const footer = actions.length
    ? h(
        'footer',
        { class: 'dlg-actions' },
        actions.map((a) =>
          h(
            'button',
            {
              type: 'button',
              class: `btn${a.kind ? ` btn-${a.kind}` : ''}`,
              onclick: () => (a.onClick ? a.onClick(close) : close(a.value)),
            },
            a.label,
          ),
        ),
      )
    : null;
  const inner = h(
    'div',
    { class: 'dlg-inner' },
    h(
      'header',
      { class: 'dlg-head' },
      h('h2', { class: 'dlg-title', id: titleId }, title),
      h('button', { type: 'button', class: 'icon-btn dlg-close', 'aria-label': 'Close', onclick: () => close() }, icon('x')),
    ),
    content,
    footer,
  );
  const dlg = h('dialog', { class: `dlg dlg-${size} ${className}`.trim(), 'aria-labelledby': titleId }, inner);

  let result;
  let closed = false;
  function close(value) {
    if (closed) return;
    closed = true;
    result = value;
    if (dlg.open) dlg.close();
    else finish();
  }
  function finish() {
    dlg.remove();
    onClose?.(result);
  }
  dlg.addEventListener('close', () => {
    closed = true;
    finish();
  });
  // Toasts shown over this dialog live inside it (js/ui/toast.js). Move them out the moment
  // it closes, however it closes (Esc included): a closed dialog hides them, and removing it
  // would delete them. The 'close' event comes a task later, maybe after a frame is drawn.
  new MutationObserver(() => {
    if (!dlg.open) moveToastsOutOf(dlg);
  }).observe(dlg, { attributeFilter: ['open'] });
  // A click whose target is the <dialog> itself may have landed on the backdrop
  // (.dlg-inner covers the whole visible box). A drag between the box and the backdrop
  // (selecting text) clicks the <dialog> too, so the press must start and end there as
  // well. Repeat clicks never close: the second click of the double-click that opened
  // the dialog would close it again at once.
  let pressOnBackdrop = false;
  dlg.addEventListener('pointerdown', (e) => {
    pressOnBackdrop = e.target === dlg;
  });
  dlg.addEventListener('pointerup', (e) => {
    if (e.target !== dlg) pressOnBackdrop = false;
  });
  dlg.addEventListener('mousedown', (e) => {
    // A repeat click on the backdrop would select the nearest word in the dialog.
    if (e.target === dlg && e.detail > 1) e.preventDefault();
  });
  dlg.addEventListener('click', (e) => {
    const onBackdrop = e.target === dlg && pressOnBackdrop && e.detail <= 1;
    pressOnBackdrop = false;
    if (onBackdrop) close();
  });

  document.body.append(dlg);
  dlg.showModal();
  return { el: dlg, body: content, close };
}

/** Ask a yes/no question. Resolves true only when the confirm button is pressed. */
export function confirmDialog({ title, message, confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    openDialog({
      title,
      body: h('p', { class: 'dlg-message' }, message),
      actions: [
        { label: cancelLabel, kind: 'ghost', value: false },
        { label: confirmLabel, kind: danger ? 'danger' : 'primary', value: true },
      ],
      onClose: (value) => resolve(value === true),
    });
  });
}

/** Show a message with a single OK button. */
export function alertDialog({ title, message, okLabel = 'OK' }) {
  return new Promise((resolve) => {
    openDialog({
      title,
      body: typeof message === 'string' ? h('p', { class: 'dlg-message' }, message) : message,
      actions: [{ label: okLabel, kind: 'primary', value: true }],
      onClose: () => resolve(),
    });
  });
}
