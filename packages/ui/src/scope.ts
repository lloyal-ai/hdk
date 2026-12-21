/**
 * One bridge between React/imperative lifetimes and Effection scopes.
 *
 * `beginScope()` is the integration point: it creates an Effection scope whose
 * teardown is observed through `halt()`. React effects and imperative owners
 * call `halt()` on unmount, hang-up or cancel.
 *
 * @category UI
 */
import { createScope } from 'effection';
import type { Operation } from 'effection';

export interface ScopeHandle {
  /** False once `halt()` has begun. */
  readonly active: boolean;
  /** Run an operation in this scope. Rejects with `Error('halted')` after `halt()`. */
  run<T>(operation: () => Operation<T>): Promise<T>;
  /** Halt the scope and observe `destroy()`. Idempotent. */
  halt(): Promise<void>;
}

export function beginScope(): ScopeHandle {
  const [scope, destroy] = createScope();
  let active = true;
  let halting: Promise<void> | undefined;
  return {
    get active() {
      return active;
    },
    run<T>(operation: () => Operation<T>): Promise<T> {
      if (!active) return Promise.reject(new Error('halted'));
      return Promise.resolve(scope.run(operation) as PromiseLike<T>);
    },
    halt(): Promise<void> {
      if (!halting) {
        active = false;
        halting = Promise.resolve(destroy() as PromiseLike<void>).then(() => undefined);
      }
      return halting;
    },
  };
}
