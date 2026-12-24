import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { evictableMediaSpans, mediaSpansLive } from '../src/ledger';
import type { BranchLedgerRecord } from '../src/types';

const media = (p0: number, p1: number, runs: BranchLedgerRecord['runs'] = []): BranchLedgerRecord => ({ kind: 'media', p0, p1, runs });
const evicted = (p0: number, p1: number): BranchLedgerRecord => ({ kind: 'evicted', p0, p1, runs: [] });

describe('evictableMediaSpans', () => {
  it('keeps the newest live media records and subtracts already-evicted ranges', () => {
    const ledger = [media(0, 6), media(6, 12), evicted(0, 4), media(12, 18)];
    expect(evictableMediaSpans(ledger, 2, { ownedFrom: 0, tail: 18 })).toEqual([{ p0: 4, p1: 6 }]);
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 6, tail: 18 })).toEqual([{ p0: 6, p1: 12 }]);
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 0, tail: 12 })).toEqual([{ p0: 4, p1: 6 }, { p0: 6, p1: 12 }]);
  });

  it('does not select a fully evicted record again', () => {
    const ledger = [media(0, 6), evicted(0, 6), media(6, 12), evicted(6, 12), media(12, 18)];
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 0, tail: 18 })).toEqual([]);
  });

  it('does not let an M-RoPE residual interval with no live run take a retention slot', () => {
    const ledger = [
      media(0, 6),
      media(6, 12, [{ position: 6, cells: 16 }]),
      media(12, 18),
      evicted(6, 7),
    ];
    // [7,12) has no run position and therefore no live cell; only [0,6) and [12,18) count.
    expect(evictableMediaSpans(ledger, 2, { ownedFrom: 0, tail: 18 })).toEqual([]);
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 0, tail: 18 })).toEqual([{ p0: 0, p1: 6 }]);
  });

  it.each([-1, -100, 1.5, NaN, Infinity])('rejects invalid keep count %s', (keep) => {
    expect(() => evictableMediaSpans([media(0, 6)], keep, { ownedFrom: 0, tail: 6 })).toThrow(RangeError);
  });

  it.each([
    { ownedFrom: -1, tail: 6 },
    { ownedFrom: 0.5, tail: 6 },
    { ownedFrom: 0, tail: NaN },
    { ownedFrom: 0, tail: 6.5 },
  ])('rejects invalid bounds %o', (bounds) => {
    expect(() => evictableMediaSpans([media(0, 6)], 0, bounds)).toThrow(RangeError);
  });

  it('selects only live, nonempty spans inside branch bounds over ordered ledgers with runs', () => {
    const op = fc.oneof(
      fc.record({
        kind: fc.constant('media' as const),
        len: fc.integer({ min: 1, max: 4 }),
        runs: fc.array(fc.record({ offset: fc.integer({ min: 0, max: 3 }), cells: fc.integer({ min: 1, max: 16 }) }), { maxLength: 3 }),
      }),
      fc.record({
        kind: fc.constant('evicted' as const),
        len: fc.integer({ min: 1, max: 4 }),
        runs: fc.constant([] as Array<{ offset: number; cells: number }>),
      }),
    );
    const recordSet = fc.array(op, { maxLength: 30 }).map((ops) => {
      let cursor = 0;
      return ops.map((item) => {
        const p0 = cursor;
        const p1 = cursor + item.len;
        cursor = p1;
        const runs: BranchLedgerRecord['runs'] = item.kind === 'media'
          ? item.runs.map((run) => ({ position: p0 + (run.offset % item.len), cells: run.cells }))
          : [];
        return item.kind === 'media' ? media(p0, p1, runs) : evicted(p0, p1);
      });
    });
    fc.assert(fc.property(
      recordSet,
      fc.integer({ min: 0, max: 40 }),
      fc.integer({ min: 0, max: 40 }),
      fc.integer({ min: 0, max: 4 }),
      (ledger, ownedFrom, tail, keep) => {
        const spans = evictableMediaSpans(ledger, keep, { ownedFrom, tail });
        for (const span of spans) {
          expect(span.p1).toBeGreaterThan(span.p0);
          expect(span.p0).toBeGreaterThanOrEqual(ownedFrom);
          expect(span.p1).toBeLessThanOrEqual(tail);
          // Every selected span has live media cells and is not already evicted.
          expect(mediaSpansLive(ledger, [span])).toBe(true);
        }
        for (let i = 0; i < spans.length; i++) {
          for (let j = i + 1; j < spans.length; j++) {
            expect(spans[i]!.p1 <= spans[j]!.p0 || spans[j]!.p1 <= spans[i]!.p0).toBe(true);
          }
        }
        // Applying the selection as evictions makes the next selection disjoint from it.
        const next = evictableMediaSpans(
          [...ledger, ...spans.map((s) => evicted(s.p0, s.p1))],
          keep,
          { ownedFrom, tail },
        );
        for (const span of next) {
          for (const selected of spans) {
            expect(span.p1 <= selected.p0 || selected.p1 <= span.p0).toBe(true);
          }
        }
      },
    ), { numRuns: 150 });
  });

  it('counts a newest record with only protected-tail live cells before clipping its span', () => {
    const ledger = [media(0, 6), media(6, 12), media(12, 18)];
    // tail 12 protects the cell at position 12; the newest record is still counted for keep=1.
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 0, tail: 12 })).toEqual([{ p0: 0, p1: 6 }, { p0: 6, p1: 12 }]);
    // A record whose only live cell is the protected tail at 12 is counted but yields no evictable span.
    const onlyTail = [media(0, 6), media(12, 13)];
    expect(evictableMediaSpans(onlyTail, 1, { ownedFrom: 0, tail: 12 })).toEqual([{ p0: 0, p1: 6 }]);
  });



});

describe('mediaSpansLive', () => {
  it('requires live media cells and refuses empty or text-only spans', () => {
    const run = [media(0, 4, [{ position: 0, cells: 16 }])];
    expect(mediaSpansLive([], [], 0)).toBe(false);
    expect(mediaSpansLive(run, [{ p0: 0, p1: 1 }], 0)).toBe(true);
    expect(mediaSpansLive([...run, evicted(0, 1)], [{ p0: 0, p1: 1 }], 0)).toBe(false);
    expect(mediaSpansLive(run, [{ p0: 0, p1: 1 }, { p0: 2, p1: 3 }], 0)).toBe(false);
    expect(mediaSpansLive(run, [{ p0: 5, p1: 6 }], 0)).toBe(false);
  });
});
