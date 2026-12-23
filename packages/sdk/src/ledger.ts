import type { BranchLedgerRecord } from './types';

/** Evicted ranges from a ledger, sorted and merged once for every ledger rule. */
function mergedEvictedRanges(ledger: readonly BranchLedgerRecord[]): Array<[number, number]> {
  const merged: Array<[number, number]> = [];
  for (const [a, z] of ledger
    .filter((r) => r.kind === 'evicted' && r.p1 > r.p0)
    .map((r) => [r.p0, r.p1] as [number, number])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], z);
    else merged.push([a, z]);
  }
  return merged;
}

/**
 * Live cells a branch's ledger charges for [p0, p1) above its floor: the same
 * accounting the native BranchStore::release/evict paths use, kept once for
 * callers that need to check or report a branch's cost from its ledger alone.
 */
export function ledgerLiveCells(
  ledger: readonly BranchLedgerRecord[],
  p0: number,
  p1: number,
  floor = 0,
): number {
  if (p1 <= p0) return 0;
  const media = ledger.filter((r) => r.kind === 'media');
  const merged = mergedEvictedRanges(ledger);
  const costWithoutEvictions = (a: number, z: number): number => {
    const lo = Math.max(a, floor);
    const hi = z;
    if (hi <= lo) return 0;
    let cost = hi - lo;
    for (const rec of media) {
      const s = Math.max(lo, rec.p0);
      const e = Math.min(hi, rec.p1);
      if (e <= s || rec.runs.length === 0) continue;
      cost -= e - s;
      for (const run of rec.runs) {
        if (run.position >= s && run.position < e) cost += run.cells;
      }
    }
    return cost;
  };
  let total = costWithoutEvictions(p0, p1);
  for (const [a, z] of merged) {
    const s = Math.max(a, p0);
    const e = Math.min(z, p1);
    if (e <= s) continue;
    total = Math.max(0, total - costWithoutEvictions(s, e));
  }
  return total;
}

/** One live media span still present on a branch and eligible for eviction. */
export interface MediaEvictionSpan {
  p0: number;
  p1: number;
}

/** The branch-owned range eviction may touch: at/above `ownedFrom`, before/at `tail`. */
export interface MediaEvictionBounds {
  ownedFrom: number;
  tail: number;
}

/**
 * The oldest live media spans on a branch ledger to evict, leaving the newest
 * `keep` media records. Spans are clipped to the branch-owned range, and
 * already-evicted ranges are subtracted so a partially evicted record
 * contributes only its remaining live cells.
 */
export function evictableMediaSpans(
  ledger: readonly BranchLedgerRecord[],
  keep: number,
  bounds: MediaEvictionBounds,
): MediaEvictionSpan[] {
  const evicted = mergedEvictedRanges(ledger);
  const subtract = (p0: number, p1: number): Array<[number, number]> => {
    let ranges: Array<[number, number]> = [[p0, p1]];
    for (const [a, z] of evicted) {
      ranges = ranges.flatMap(([lo, hi]): Array<[number, number]> => {
        if (z <= lo || a >= hi) return [[lo, hi]];
        const out: Array<[number, number]> = [];
        if (lo < a) out.push([lo, a]);
        if (z < hi) out.push([z, hi]);
        return out;
      });
    }
    return ranges;
  };
  const live = ledger
    .filter((r) => r.kind === 'media' && r.p1 > r.p0)
    .map((r) => subtract(r.p0, r.p1)
      .map(([lo, hi]) => [Math.max(lo, bounds.ownedFrom), Math.min(hi, bounds.tail)] as [number, number])
      .filter(([lo, hi]) => hi > lo))
    .filter((ranges) => ranges.length > 0);
  return live
    .slice(0, Math.max(0, live.length - keep))
    .flatMap((ranges) => ranges.map(([p0, p1]) => ({ p0, p1 })));
}
