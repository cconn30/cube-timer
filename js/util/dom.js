// Minimal DOM helpers.
// Rule for the whole app: never put user data (comments, scrambles, repo names,
// anything read from storage or GitHub) into innerHTML. Build nodes with h(),
// which only ever creates text nodes for string children.

/**
 * Create an element.
 *   h('button', { class: 'btn', onclick: fn, 'aria-label': 'Close' }, 'Close')
 * Props:
 *   class / className  -> className
 *   style (object)     -> Object.assign(el.style, ...)
 *   dataset (object)   -> Object.assign(el.dataset, ...)
 *   onXxx (function)   -> addEventListener('xxx', fn)
 *   boolean / number / object values for known DOM properties (checked, disabled,
 *   hidden, value, ...) are assigned as properties; everything else becomes an
 *   attribute. null / undefined / false values are skipped.
 * Children: strings and numbers become text nodes; Nodes are appended; arrays are
 * flattened; null / undefined / false are skipped.
 */
export function h(tag, props = null, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class' || key === 'className') el.className = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (key === 'dataset') Object.assign(el.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key in el && typeof value !== 'string') el[key] = value;
      else el.setAttribute(key, value === true ? '' : String(value));
    }
  }
  appendChildren(el, children);
  return el;
}

export function appendChildren(el, children) {
  for (const child of [children].flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** Remove every child of `el`. Returns `el`. */
export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

/** Replace all children of `el` with `children` (same rules as h()). */
export function setChildren(el, ...children) {
  clear(el);
  return appendChildren(el, children);
}

/**
 * True when keyboard input should go to a form control instead of the timer:
 * text-like inputs, textareas and contenteditable elements. A focused <select> (the event
 * and session pickers) does not count: like qqtimer, the space bar always works the timer,
 * and the arrow keys still change the picker.
 */
export function isTextEntryTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag !== 'INPUT') return false;
  const type = (target.getAttribute('type') || 'text').toLowerCase();
  return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image'].includes(type);
}
