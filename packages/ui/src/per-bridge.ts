/**
 * What a page keeps one of for each bridge.
 *
 * A bridge is told something once, and everything on the page that reads it shares the one answer: the fold, the
 * wire's status, what the harness offers live. `perBridge` is that keeping, `cell` is a value such a keeper holds
 * and tells its readers about, and `whileUsed` is the lifetime such a keeper runs on: begun for its first user and
 * ended with its last.
 *
 * Framework-free.
 *
 * @category UI
 */

/**
 * One of something for each bridge: made the first time a bridge asks, from what that first asking gave, and the
 * same one every time after, for as long as the bridge lives.
 */
export function perBridge<B extends object, T, First extends unknown[] = []>(
  make: (bridge: B, ...first: First) => T,
): (bridge: B, ...first: First) => T {
  const made = new WeakMap<object, { it: T }>();
  return (bridge, ...first) => {
    let held = made.get(bridge);
    if (!held) {
      held = { it: make(bridge, ...first) };
      made.set(bridge, held);
    }
    return held.it;
  };
}

/** A value its readers are told about. The shape `useSyncExternalStore` reads: `subscribe` and `get`. */
export interface Cell<T> {
  get(): T;
  /** Change the value. Readers are told only when it is not what it already was. */
  set(next: T): void;
  /** Be told of each change. Returns the detach. */
  subscribe(notify: () => void): () => void;
}

export function cell<T>(initial: T): Cell<T> {
  let value = initial;
  const readers = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      for (const notify of [...readers]) notify();
    },
    subscribe(notify) {
      readers.add(notify);
      return () => { readers.delete(notify); };
    },
  };
}

/**
 * Something that runs while anyone is using it. The first to arrive begins it, and what beginning it answers is
 * how it is ended, which happens when the last one leaves. `use` answers each user's way of leaving.
 */
export function whileUsed(begin: () => () => void): () => () => void {
  let users = 0;
  let end: (() => void) | undefined;
  return () => {
    users += 1;
    if (users === 1) end = begin();
    let here = true;
    return () => {
      if (!here) return;
      here = false;
      users -= 1;
      if (users > 0) return;
      const ending = end;
      end = undefined;
      ending?.();
    };
  };
}
