/**
 * A bounded latest-value handoff: at most one unread value per key. A newer value for the same key replaces the
 * older one, so a slow or absent consumer cannot accumulate a backlog; a wake queue only tells a waiting consumer
 * that something is ready.
 *
 * @category Live
 */
import { createQueue } from 'effection';
import type { Operation, Queue, Subscription } from 'effection';

export interface Latest<T> {
  /** The consumer's subscription; each `next` yields one currently-pending value. */
  readonly requests: Subscription<T, void>;
  /** Add a value, replacing any unread value with the same key. */
  add(value: T): void;
  /** Drop any unread value for `key`, without affecting a delivered value. */
  remove(key: string): void;
  /** Close the handoff, discarding unread values; waiting and future consumers receive done. */
  close(): void;
}

export function createLatest<T>(keyOf: (value: T) => string): Latest<T> {
  const pending = new Map<string, T>();
  const wake: Queue<void, void> = createQueue<void, void>();
  let woken = false;
  let closed = false;

  const add = (value: T): void => {
    if (closed) return;
    pending.set(keyOf(value), value);
    if (!woken) {
      woken = true;
      wake.add();
    }
  };

  const next = function* (): Operation<IteratorResult<T, void>> {
    for (;;) {
      const first = pending.entries().next();
      if (!first.done) {
        pending.delete(first.value[0]);
        return { done: false, value: first.value[1] };
      }
      if (closed) return { done: true, value: undefined };
      const ready = yield* wake.next();
      if (ready.done) {
        closed = true;
        return { done: true, value: undefined };
      }
      woken = false;
    }
  };

  const remove = (key: string): void => { pending.delete(key); };

  const close = (): void => {
    if (closed) return;
    closed = true;
    pending.clear();
    wake.close();
  };

  return { requests: { next }, add, remove, close };
}
