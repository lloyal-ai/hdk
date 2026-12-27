import { describe, expect, it } from 'vitest';
import { run, sleep, spawn } from 'effection';
import { createLatest } from '../src/latest';

describe('createLatest', () => {
  it('replaces unread values per key and yields the newest for each key', async () => {
    const latest = createLatest<string>((value) => value.split(':')[0]!);
    const seen: string[] = [];
    latest.add('screen:1');
    latest.add('screen:2');
    latest.add('camera:1');
    await run(function* () {
      const first = yield* latest.requests.next();
      const second = yield* latest.requests.next();
      expect(first.done).toBe(false);
      expect(second.done).toBe(false);
      if (!first.done) seen.push(first.value);
      if (!second.done) seen.push(second.value);
    });
    expect(seen.sort()).toEqual(['camera:1', 'screen:2']);
  });

  it('waits for a new value after draining, and closes cleanly', async () => {
    const latest = createLatest<number>((value) => String(value));
    await run(function* () {
      const seen: number[] = [];
      const consumer = yield* spawn(function* () {
        const value = yield* latest.requests.next();
        if (!value.done) seen.push(value.value);
      });
      yield* sleep(1);
      latest.add(1);
      yield* consumer;
      expect(seen).toEqual([1]);
      latest.close();
      expect((yield* latest.requests.next()).done).toBe(true);
    });
  });

  it('drops one unread key without affecting other keys', async () => {
    const latest = createLatest<string>((value) => value.split(':')[0]!);
    latest.add('screen:1');
    latest.add('camera:1');
    latest.remove('screen');
    await run(function* () {
      const next = yield* latest.requests.next();
      expect(next).toEqual({ done: false, value: 'camera:1' });
    });
  });

  it('discards unread values on close', async () => {
    const latest = createLatest<number>((value) => String(value));
    latest.add(1);
    latest.close();
    await run(function* () {
      expect((yield* latest.requests.next()).done).toBe(true);
    });
  });

  it('does not retain values added after close', async () => {
    const latest = createLatest<number>((value) => String(value));
    latest.close();
    latest.add(1);
    await run(function* () {
      expect((yield* latest.requests.next()).done).toBe(true);
    });
  });
});
