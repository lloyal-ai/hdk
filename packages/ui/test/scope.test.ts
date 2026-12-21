import { describe, expect, it } from 'vitest';
import { ensure, sleep, suspend } from 'effection';
import { beginScope } from '../src/scope';

describe('beginScope', () => {
  it('runs operations and reports active until halted', async () => {
    const scope = beginScope();
    expect(scope.active).toBe(true);
    expect(await scope.run(function* () { yield* sleep(1); return 7; })).toBe(7);
    expect(scope.active).toBe(true);
    await scope.halt();
    expect(scope.active).toBe(false);
  });

  it('halts teardown once, observes it, and returns the same promise on repeated halts', async () => {
    const scope = beginScope();
    let cleaned = 0;
    const task = scope.run(function* () {
      yield* ensure(() => { cleaned += 1; });
      yield* suspend();
    });
    const first = scope.halt();
    expect(scope.active).toBe(false);
    const second = scope.halt();
    expect(second).toBe(first);
    await first;
    await expect(task).rejects.toThrow(/halted/);
    expect(cleaned).toBe(1);
  });

  it('rejects run after halt with the same halted error', async () => {
    const scope = beginScope();
    await scope.halt();
    await expect(scope.run(function* () { return 1; })).rejects.toThrow(/halted/);
  });
});
