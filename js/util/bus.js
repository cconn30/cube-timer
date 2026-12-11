// Tiny event emitter shared by every module.
// Handlers run synchronously in subscription order; a throwing handler is
// logged and does not stop the others.
export class Emitter {
  #handlers = new Map();

  /** Subscribe to `type`. Returns an unsubscribe function. */
  on(type, fn) {
    let set = this.#handlers.get(type);
    if (!set) this.#handlers.set(type, (set = new Set()));
    set.add(fn);
    return () => this.off(type, fn);
  }

  /** Subscribe for a single call. Returns an unsubscribe function. */
  once(type, fn) {
    const off = this.on(type, (detail) => {
      off();
      fn(detail);
    });
    return off;
  }

  off(type, fn) {
    this.#handlers.get(type)?.delete(fn);
  }

  emit(type, detail) {
    const set = this.#handlers.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(detail);
      } catch (err) {
        console.error(`[emit ${type}] handler failed`, err);
      }
    }
  }
}
