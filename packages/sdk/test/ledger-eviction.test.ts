import { describe, expect, it } from 'vitest';
import { evictableMediaSpans } from '../src/ledger';
import type { BranchLedgerRecord } from '../src/types';

const media = (p0: number, p1: number): BranchLedgerRecord => ({ kind: 'media', p0, p1, runs: [] });
const evicted = (p0: number, p1: number): BranchLedgerRecord => ({ kind: 'evicted', p0, p1, runs: [] });

describe('evictableMediaSpans', () => {
  it('keeps the newest live media records and subtracts already-evicted ranges', () => {
    const ledger = [media(0, 6), media(6, 12), evicted(0, 4), media(12, 18)];
    expect(evictableMediaSpans(ledger, 2, { ownedFrom: 0, tail: 18 })).toEqual([{ p0: 4, p1: 6 }]);
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 6, tail: 18 })).toEqual([{ p0: 6, p1: 12 }]);
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 0, tail: 12 })).toEqual([{ p0: 4, p1: 6 }]);
  });

  it('does not select a fully evicted record again', () => {
    const ledger = [media(0, 6), evicted(0, 6), media(6, 12), evicted(6, 12), media(12, 18)];
    expect(evictableMediaSpans(ledger, 1, { ownedFrom: 0, tail: 18 })).toEqual([]);
  });
});
