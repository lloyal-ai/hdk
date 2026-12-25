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

  it('selects live media over overlapping evictions and protects the newest keep records', () => {
    const mediaSpec = fc.record({
      len: fc.integer({ min: 1, max: 5 }),
      gap: fc.integer({ min: 0, max: 2 }),
      runs: fc.array(fc.record({
        offset: fc.integer({ min: 0, max: 4 }),
        cells: fc.integer({ min: 1, max: 16 }),
      }), { maxLength: 3 }),
    });
    const evictedSpec = fc.record({
      p0: fc.integer({ min: 0, max: 50 }),
      len: fc.integer({ min: 1, max: 8 }),
    });
    const ledgerArb = fc.tuple(
      fc.array(mediaSpec, { maxLength: 12 }),
      fc.array(evictedSpec, { maxLength: 12 }),
    ).map(([mediaSpecs, evictedSpecs]) => {
      let cursor = 0;
      const mediaRecords = mediaSpecs.map((item) => {
        const p0 = cursor;
        const p1 = p0 + item.len;
        cursor = p1 + item.gap;
        const runs: BranchLedgerRecord['runs'] = item.runs.map((run) => ({
          position: p0 + (run.offset % item.len),
          cells: run.cells,
        }));
        return media(p0, p1, runs);
      });
      const evictedRecords = evictedSpecs.map((item) => evicted(item.p0, item.p0 + item.len));
      return [...mediaRecords, ...evictedRecords];
    });

    fc.assert(fc.property(
      ledgerArb,
      fc.integer({ min: 0, max: 60 }),
      fc.integer({ min: 0, max: 80 }),
      fc.integer({ min: 0, max: 4 }),
      (ledger, ownedFrom, tail, keep) => {
        const spans = evictableMediaSpans(ledger, keep, { ownedFrom, tail });
        const evictedRanges = ledger.filter((r) => r.kind === 'evicted').map((r) => [r.p0, r.p1] as const);
        const isEvicted = (p: number): boolean => evictedRanges.some(([a, z]) => p >= a && p < z);
        const hasLiveCell = (record: BranchLedgerRecord, p: number): boolean =>
          record.runs.length === 0 || record.runs.some((run) => run.position === p && run.cells > 0);
        const livePositions = (record: BranchLedgerRecord, upperExclusive: number): number[] => {
          const positions: number[] = [];
          for (let p = Math.max(record.p0, ownedFrom); p < Math.min(record.p1, upperExclusive); p += 1) {
            if (!isEvicted(p) && hasLiveCell(record, p)) positions.push(p);
          }
          return positions;
        };
        const mediaRecords = ledger.filter((r) => r.kind === 'media');
        const counted = mediaRecords.filter((record) => livePositions(record, tail + 1).length > 0);
        const selected = counted.slice(0, Math.max(0, counted.length - keep));
        const expected = new Set<number>();
        for (const record of selected) {
          for (const p of livePositions(record, tail)) expected.add(p);
        }

        const covered = new Set<number>();
        for (const span of spans) {
          expect(span.p1).toBeGreaterThan(span.p0);
          expect(span.p0).toBeGreaterThanOrEqual(ownedFrom);
          expect(span.p1).toBeLessThanOrEqual(tail);
          expect(mediaSpansLive(ledger, [span])).toBe(true);
          for (let p = Math.max(span.p0, ownedFrom); p < Math.min(span.p1, tail); p += 1) {
            if (isEvicted(p)) continue;
            if (mediaRecords.some((record) => p >= record.p0 && p < record.p1 && hasLiveCell(record, p))) {
              covered.add(p);
            }
          }
        }
        expect([...covered].sort((a, b) => a - b)).toEqual([...expected].sort((a, b) => a - b));

        for (let i = 0; i < spans.length; i += 1) {
          for (let j = i + 1; j < spans.length; j += 1) {
            expect(spans[i]!.p1 <= spans[j]!.p0 || spans[j]!.p1 <= spans[i]!.p0).toBe(true);
          }
        }
        const next = evictableMediaSpans(
          [...ledger, ...spans.map((s) => evicted(s.p0, s.p1))],
          keep,
          { ownedFrom, tail },
        );
        for (const span of next) {
          for (const selectedSpan of spans) {
            expect(span.p1 <= selectedSpan.p0 || selectedSpan.p1 <= span.p0).toBe(true);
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
