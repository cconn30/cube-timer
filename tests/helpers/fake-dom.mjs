// A small fake DOM for testing the UI modules in Node: enough for js/ui/log-view.js,
// stats-view.js, average-dialog.js, solve-dialog.js, dialog.js, toast.js and icons.js, and
// (with the browser stand-ins their tests add) chart-view.js, histogram.js and
// explore-dialog.js. It models only what they use: elements with attributes, classes,
// dataset, inline style properties and a value; event listeners with bubbling; focus and
// blur (with focusin and focusout); <dialog> showModal() and close(); and simple selectors
// (one compound of a tag, #id, .class, [attr] or [attr="value"], or a comma list of them).
//
// installFakeDom() puts document, Node, Element, HTMLElement, Text, DOMParser,
// MutationObserver and requestAnimationFrame on globalThis and returns a function that puts
// back whatever was there before, so nothing leaks into other tests. Install it before the
// first import of a module that uses the DOM when it loads: js/ui/icons.js creates its
// DOMParser then. Node's own Event and EventTarget are left alone; dispatch FakeEvent.
//
// typeInto(), commit(), leave() and press() act like a user. A field remembers its value
// when it gets focus (and at each commit), and 'change' fires only when the value differs
// from that one, before 'blur', as in browsers (the HTML "focus update steps"). When 'blur'
// fires, document.activeElement has already moved off the field. pick() chooses an option
// of a <select>, pointTo() moves the mouse, and keyDown() presses a key on an element.

export class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
    this.key = init.key;
    this.code = init.code;
    this.detail = init.detail ?? 1;
    this.altKey = !!init.altKey;
    this.ctrlKey = !!init.ctrlKey;
    this.metaKey = !!init.metaKey;
    this.shiftKey = !!init.shiftKey;
    this.pointerType = init.pointerType ?? '';
    this.relatedTarget = init.relatedTarget ?? null;
    this.defaultPrevented = false;
    this._stop = false;
    this.target = null;
    this.currentTarget = null;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stop = true;
  }
}

class Node {
  constructor() {
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get isConnected() {
    let n = this;
    while (n) {
      if (n === globalThis.document) return true;
      n = n.parentNode;
    }
    return false;
  }
  get parentElement() {
    return this.parentNode instanceof Element ? this.parentNode : null;
  }
  addEventListener(type, fn) {
    let list = this._listeners.get(type);
    if (!list) this._listeners.set(type, (list = []));
    list.push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (list) this._listeners.set(type, list.filter((f) => f !== fn));
  }
  dispatchEvent(event) {
    event.target ??= this;
    let node = this;
    while (node) {
      event.currentTarget = node;
      for (const fn of [...(node._listeners.get(event.type) ?? [])]) fn.call(node, event);
      if (!event.bubbles || event._stop) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }
  _detach(child) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode._detach(child);
    if (ref == null) this.childNodes.push(child);
    else {
      const i = this.childNodes.indexOf(ref);
      if (i < 0) throw new Error('insertBefore: ref is not a child');
      this.childNodes.splice(i, 0, child);
    }
    child.parentNode = this;
    return child;
  }
  removeChild(child) {
    this._detach(child);
    return child;
  }
  append(...nodes) {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new Text(n) : n);
  }
  prepend(...nodes) {
    const items = nodes.map((n) => (typeof n === 'string' ? new Text(n) : n));
    const ref = this.childNodes.find((c) => !items.includes(c)) ?? null;
    for (const n of items) this.insertBefore(n, ref);
  }
  replaceChildren(...nodes) {
    for (const c of [...this.childNodes]) this._detach(c);
    this.append(...nodes);
  }
  remove() {
    this.parentNode?._detach(this);
  }
  contains(other) {
    let n = other;
    while (n) {
      if (n === this) return true;
      n = n.parentNode;
    }
    return false;
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(text) {
    for (const c of [...this.childNodes]) this._detach(c);
    if (text !== '' && text != null) this.appendChild(new Text(String(text)));
  }
}

class Text extends Node {
  constructor(data) {
    super();
    this.data = data;
    this.nodeType = 3;
  }
  get textContent() {
    return this.data;
  }
  set textContent(v) {
    this.data = String(v);
  }
  cloneNode() {
    return new Text(this.data);
  }
}

function toDataAttr(prop) {
  return 'data-' + prop.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function parseCompound(sel) {
  const out = { tag: null, id: null, classes: [], attrs: [], pseudo: [] };
  const re = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]|:([\w-]+)/g;
  let m;
  let pos = 0;
  while ((m = re.exec(sel))) {
    if (m.index !== pos) throw new Error(`fake-dom: unsupported selector ${sel}`);
    pos = re.lastIndex;
    if (m[1]) out.tag = m[1].toUpperCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4]) out.attrs.push([m[4], m[5]]);
    else if (m[6]) out.pseudo.push(m[6]);
  }
  if (pos !== sel.length) throw new Error(`fake-dom: unsupported selector ${sel}`);
  return out;
}

function matchesCompound(el, c) {
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.getAttribute('id') !== c.id) return false;
  for (const cls of c.classes) if (!el.classList.contains(cls)) return false;
  for (const [name, value] of c.attrs) {
    if (!el.hasAttribute(name)) return false;
    if (value !== undefined && el.getAttribute(name) !== value) return false;
  }
  for (const p of c.pseudo) {
    if (p === 'modal') {
      if (!(el.tagName === 'DIALOG' && el.open && el._modal)) return false;
    } else if (p === 'popover-open') {
      return false; // no Popover API here
    } else {
      throw new Error(`fake-dom: unsupported pseudo-class :${p}`);
    }
  }
  return true;
}

function matches(el, selector) {
  return selector.split(',').some((s) => matchesCompound(el, parseCompound(s.trim())));
}

class ClassList {
  constructor(el) {
    this.el = el;
  }
  _get() {
    return (this.el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
  }
  _set(list) {
    this.el.setAttribute('class', list.join(' '));
  }
  contains(c) {
    return this._get().includes(c);
  }
  add(...cs) {
    const l = this._get();
    for (const c of cs) if (!l.includes(c)) l.push(c);
    this._set(l);
  }
  remove(...cs) {
    this._set(this._get().filter((c) => !cs.includes(c)));
  }
  toggle(c, force) {
    const has = this.contains(c);
    const want = force === undefined ? !has : !!force;
    if (want && !has) this.add(c);
    if (!want && has) this.remove(c);
    return want;
  }
}

function liveChildren(el) {
  const elems = () => el.childNodes.filter((n) => n instanceof Element);
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (prop === 'length') return elems().length;
        if (prop === Symbol.iterator) return () => elems()[Symbol.iterator]();
        if (typeof prop === 'string' && /^\d+$/.test(prop)) return elems()[Number(prop)];
        if (prop === 'item') return (i) => elems()[i] ?? null;
        return undefined;
      },
    },
  );
}

class Element extends Node {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this._attrs = new Map();
    this.classList = new ClassList(this);
    this._value = '';
    this._committedValue = '';
    const styleProps = new Map();
    this.style = new Proxy(
      {
        setProperty: (k, v) => styleProps.set(k, String(v)),
        getPropertyValue: (k) => styleProps.get(k) ?? '',
        removeProperty: (k) => styleProps.delete(k),
      },
      {
        get(t, k) {
          if (k in t) return t[k];
          return styleProps.get(k) ?? '';
        },
        set(t, k, v) {
          styleProps.set(k, String(v));
          return true;
        },
      },
    );
    const self = this;
    this.dataset = new Proxy(
      {},
      {
        get(_, k) {
          return typeof k === 'string' ? self.getAttribute(toDataAttr(k)) ?? undefined : undefined;
        },
        set(_, k, v) {
          self.setAttribute(toDataAttr(k), String(v));
          return true;
        },
      },
    );
  }
  get children() {
    return liveChildren(this);
  }
  get childElementCount() {
    return this.childNodes.filter((n) => n instanceof Element).length;
  }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes.filter((n) => n instanceof Element);
    return sibs[sibs.indexOf(this) + 1] ?? null;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes.filter((n) => n instanceof Element);
    return sibs[sibs.indexOf(this) - 1] ?? null;
  }
  setAttribute(k, v) {
    this._attrs.set(k, String(v));
  }
  getAttribute(k) {
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(k);
  }
  removeAttribute(k) {
    this._attrs.delete(k);
  }
  get className() {
    return this.getAttribute('class') ?? '';
  }
  set className(v) {
    this.setAttribute('class', v);
  }
  get id() {
    return this.getAttribute('id') ?? '';
  }
  set id(v) {
    this.setAttribute('id', v);
  }
  get title() {
    return this.getAttribute('title') ?? '';
  }
  set title(v) {
    this.setAttribute('title', v);
  }
  get hidden() {
    return this.hasAttribute('hidden');
  }
  set hidden(v) {
    if (v) this.setAttribute('hidden', '');
    else this.removeAttribute('hidden');
  }
  get disabled() {
    return this.hasAttribute('disabled');
  }
  set disabled(v) {
    if (v) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }
  get open() {
    return this.hasAttribute('open');
  }
  set open(v) {
    if (v) this.setAttribute('open', '');
    else this.removeAttribute('open');
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = String(v);
  }
  matches(sel) {
    return matches(this, sel);
  }
  closest(sel) {
    let n = this;
    while (n instanceof Element) {
      if (matches(n, sel)) return n;
      n = n.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (!(c instanceof Element)) continue;
        if (matches(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  cloneNode(deep) {
    const el = globalThis.document.createElement(this.tagName.toLowerCase());
    for (const [k, v] of this._attrs) el.setAttribute(k, v);
    if (deep) for (const c of this.childNodes) el.appendChild(c.cloneNode(true));
    return el;
  }
  focus() {
    if (!this.isConnected || this.disabled) return;
    const doc = globalThis.document;
    const prev = doc._active;
    if (prev === this) return;
    // Focus moves first: when the old element gets 'blur', it is no longer active. As in
    // browsers: blur, focusout (bubbles), focus, focusin (bubbles); focusout and focusin
    // name the other element as relatedTarget.
    doc._active = this;
    this._committedValue = this._value;
    prev?.dispatchEvent(new FakeEvent('blur'));
    prev?.dispatchEvent(new FakeEvent('focusout', { bubbles: true, relatedTarget: this }));
    this.dispatchEvent(new FakeEvent('focus'));
    this.dispatchEvent(new FakeEvent('focusin', { bubbles: true, relatedTarget: prev }));
  }
  blur() {
    const doc = globalThis.document;
    if (doc._active === this) {
      doc._active = null;
      this.dispatchEvent(new FakeEvent('blur'));
      this.dispatchEvent(new FakeEvent('focusout', { bubbles: true }));
    }
  }
  click() {
    if (this.disabled) return; // a disabled button ignores clicks, as in browsers
    this.dispatchEvent(new FakeEvent('click', { bubbles: true }));
  }
  showModal() {
    this._modal = true;
    this.open = true;
  }
  close() {
    if (!this.open) return;
    this._modal = false;
    this.open = false;
    this.dispatchEvent(new FakeEvent('close'));
  }
}

class HTMLElement extends Element {}

class Document extends Node {
  constructor() {
    super();
    this._active = null;
    this._hovered = null; // under the mouse pointer (pointTo)
    this.documentElement = new HTMLElement('html');
    this.appendChild(this.documentElement);
    this.body = new HTMLElement('body');
    this.documentElement.appendChild(this.body);
  }
  get activeElement() {
    return this._active && this._active.isConnected ? this._active : this.body;
  }
  createElement(tag) {
    return new HTMLElement(tag);
  }
  createTextNode(t) {
    return new Text(t);
  }
  importNode(n) {
    return n.cloneNode(true);
  }
  getElementById(id) {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(sel) {
    return this.documentElement.matches(sel) ? this.documentElement : this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel) {
    return this.documentElement.querySelectorAll(sel);
  }
}

/** js/ui/icons.js parses constant SVG markup: an empty <svg> element stands in for it. */
class DOMParser {
  parseFromString() {
    return { documentElement: new HTMLElement('svg') };
  }
}

/** js/ui/dialog.js watches its <dialog> with one; nothing here needs the callback. */
class MutationObserver {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

/**
 * Put a fresh fake document and the DOM classes on globalThis.
 * @returns {() => void} puts back the globals that were there before (or removes them)
 */
export function installFakeDom() {
  const globals = {
    Node,
    Element,
    HTMLElement,
    Text,
    DOMParser,
    MutationObserver,
    document: new Document(),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
  };
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true, enumerable: false });
  }
  return function restore() {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
}

// ---- the user -----------------------------------------------------------------------------

const isField = (el) => el instanceof Element && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');

/** The user goes into `field` (if not there yet) and types `value` over its text: 'input'. */
export function typeInto(field, value) {
  field.focus();
  field.value = String(value);
  field.dispatchEvent(new FakeEvent('input', { bubbles: true }));
}

/**
 * The user presses Enter in `field`: 'change' when the value differs from the one it had when
 * the user went in or at the last commit. The user stays in the field.
 */
export function commit(field) {
  if (field.value !== field._committedValue) field.dispatchEvent(new FakeEvent('change', { bubbles: true }));
  field._committedValue = field.value;
}

/**
 * The user leaves `field` for `next` (which gets focus), or for nothing. As in browsers,
 * 'change' comes first, and only when the value changed; then 'blur', with
 * document.activeElement already off the field.
 */
export function leave(field, next = null) {
  commit(field);
  if (next) next.focus();
  else field.blur();
}

/** The user clicks `button`: it takes focus (the field the user was in is left), then the click. */
export function press(button) {
  const from = globalThis.document.activeElement;
  if (isField(from) && from !== button) leave(from, button);
  else button.focus();
  button.click();
}

/**
 * The user chooses `value` in the <select> `select`: it takes focus, then 'change' (only when
 * the value differs, as in browsers). The fake <select> does not check that an option with
 * that value exists: the caller does.
 */
export function pick(select, value) {
  select.focus();
  if (select.value === String(value)) return;
  select.value = String(value);
  select.dispatchEvent(new FakeEvent('change', { bubbles: true }));
}

/**
 * The mouse moves onto `el` (null: off the page). As in browsers, the element it leaves gets
 * 'pointerout' and the new one 'pointerover', both bubbling, each naming the other as
 * relatedTarget. A pointer over an element that was removed from the page leaves it without
 * any event, as in browsers.
 * @param {Element|null} el
 * @param {string} [pointerType='mouse']
 */
export function pointTo(el, pointerType = 'mouse') {
  const doc = globalThis.document;
  const from = doc._hovered?.isConnected ? doc._hovered : null;
  doc._hovered = el;
  if (from === el) return;
  from?.dispatchEvent(new FakeEvent('pointerout', { bubbles: true, pointerType, relatedTarget: el }));
  el?.dispatchEvent(new FakeEvent('pointerover', { bubbles: true, pointerType, relatedTarget: from }));
}

/**
 * The user presses `key` while `el` has focus: 'keydown' on it (bubbling).
 * @returns {FakeEvent} the event, to check defaultPrevented
 */
export function keyDown(el, key, init = {}) {
  const event = new FakeEvent('keydown', { bubbles: true, key, ...init });
  el.dispatchEvent(event);
  return event;
}
