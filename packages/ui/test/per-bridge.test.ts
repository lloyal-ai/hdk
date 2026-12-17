/** One of something for each bridge, and a value whose readers are told when it changes. */
import { describe, it, expect } from 'vitest';
import { cell, perBridge } from '../src/per-bridge';

describe('one for each bridge', () => {
  it('is made the first time a bridge asks, from what that first asking gave, and is the same one after', () => {
    let made = 0;
    const of = perBridge((bridge: { name: string }, first: number) => ({ id: ++made, bridge, first }));
    const a = { name: 'a' };
    const b = { name: 'b' };
    expect(of(a, 1)).toBe(of(a, 2));
    expect(of(a, 3).first).toBe(1);
    expect(of(b, 9)).not.toBe(of(a, 9));
    expect(made).toBe(2);
  });
});

describe('a value its readers are told about', () => {
  it('tells every reader when it changes, and nobody when it is set to what it already is', () => {
    const value = cell(1);
    const told: number[] = [];
    const stop = value.subscribe(() => told.push(value.get()));
    value.set(1);
    value.set(2);
    stop();
    value.set(3);
    expect(told).toEqual([2]);
    expect(value.get()).toBe(3);
  });
});
