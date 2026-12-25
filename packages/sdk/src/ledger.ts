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
function liveCellsIn(
  media: readonly BranchLedgerRecord[],
  merged: readonly [number, number][],
  p0: number,
  p1: number,
  floor: number,
): number {
  if (p1 <= p0) return 0;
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
  let lo = 0;
  let hi = merged.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (merged[mid]![1] <= p0) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < merged.length; i++) {
    const [a, z] = merged[i]!;
    if (a >= p1) break;
    const s = Math.max(a, p0);
    const e = Math.min(z, p1);
    if (e <= s) continue;
    total = Math.max(0, total - costWithoutEvictions(s, e));
  }
  return total;
}

export function ledgerLiveCells(
  ledger: readonly BranchLedgerRecord[],
  p0: number,
  p1: number,
  floor = 0,
): number {
  return liveCellsIn(ledger.filter((r) => r.kind === 'media'), mergedEvictedRanges(ledger), p0, p1, floor);
}

/** One live media span still present on a branch and eligible for eviction. */
export interface MediaEvictionSpan {
  p0: number;
  p1: number;
}


/** Whether a media ledger record still has live cells inside a range already clear of evictions. */
function recordLive(record: BranchLedgerRecord, lo: number, hi: number, floor: number): boolean {
  return ledgerLiveCells([record], lo, hi, floor) > 0;
}
/** A liveness query bound to one ledger snapshot, reusable across many span sets. */
export interface MediaLiveness {
  live(spans: readonly MediaEvictionSpan[]): boolean;
}

/**
 * Bind the media-ledger liveness rule to one ledger snapshot so callers checking
 * many placement keys merge and sort the eviction history once.
 */
export function mediaLiveness(ledger: readonly BranchLedgerRecord[], floor = 0): MediaLiveness {
  const media = ledger.filter((r) => r.kind === 'media');
  const merged = mergedEvictedRanges(ledger);
  return {
    live(spans) {
      if (spans.length === 0) return false;
      return spans.every((span) => {
        if (span.p1 <= span.p0) return false;
        return media.some((record) => {
          const lo = Math.max(span.p0, record.p0);
          const hi = Math.min(span.p1, record.p1);
          if (hi <= lo) return false;
          const base = liveCellsIn([record], [], lo, hi, floor);
          return base > 0 && liveCellsIn([record], merged, lo, hi, floor) === base;
        });
      });
    },
  };
}

/**
 * Whether every chosen media span still has live media cells on the branch.
 * Empty span lists are not live; text cells cannot make an evicted media span live.
 */
export function mediaSpansLive(ledger: readonly BranchLedgerRecord[], spans: readonly MediaEvictionSpan[], floor = 0): boolean {
  return mediaLiveness(ledger, floor).live(spans);
}

/** Media ledger spans added at or after a ledger-record index. */
export function mediaSpansFrom(ledger: readonly BranchLedgerRecord[], fromLedgerIndex = 0): MediaEvictionSpan[] {
  return ledger.slice(fromLedgerIndex).flatMap((r) => r.kind === 'media' ? [{ p0: r.p0, p1: r.p1 }] : []);
}

/** Validate a media-eviction retention count; owned here with the selection rule. */
export function assertEvictionKeep(keep: number): void {
  if (!Number.isSafeInteger(keep) || keep < 0) throw new RangeError('evictableMediaSpans: keep must be a nonnegative safe integer');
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
  assertEvictionKeep(keep);
  if (!Number.isSafeInteger(bounds.ownedFrom) || bounds.ownedFrom < 0) throw new RangeError('evictableMediaSpans: ownedFrom must be a nonnegative safe integer');
  if (!Number.isSafeInteger(bounds.tail)) throw new RangeError('evictableMediaSpans: tail must be a safe integer');
  const evicted = mergedEvictedRanges(ledger);
  const subtract = (p0: number, p1: number): Array<[number, number]> => {
    // Merged intervals are sorted and disjoint: find the first that ends after p0 and walk only the
    // intervals intersecting [p0, p1), instead of rescanning all history for every media record.
    let lo = 0;
    let hi = evicted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (evicted[mid]![1] <= p0) lo = mid + 1;
      else hi = mid;
    }
    let ranges: Array<[number, number]> = [[p0, p1]];
    for (let i = lo; i < evicted.length; i++) {
      const [a, z] = evicted[i]!;
      if (a >= p1) break;
      ranges = ranges.flatMap(([s, e]): Array<[number, number]> => {
        if (z <= s || a >= e) return [[s, e]];
        const out: Array<[number, number]> = [];
        if (s < a) out.push([s, a]);
        if (z < e) out.push([z, e]);
        return out;
      });
    }
    return ranges;
  };
  // Count live records through maxPosition inclusive so a newest record whose only live cells are at the
  // protected tail still consumes its retention slot. Emitted spans are clipped to the native limit and
  // rechecked for live cells; a position interval with runs contributes cells only at its charged run
  // positions, so a residual range with no such run must neither consume a retention slot nor be emitted.
  const countTail = bounds.tail + 1;
  const liveRecords = ledger
    .filter((r) => r.kind === 'media' && r.p1 > r.p0)
    .map((r) => {
      const counted = subtract(r.p0, r.p1)
        .map(([lo, hi]) => [Math.max(lo, bounds.ownedFrom), Math.min(hi, countTail)] as [number, number])
        .filter(([lo, hi]) => hi > lo)
        .filter(([lo, hi]) => recordLive(r, lo, hi, bounds.ownedFrom));
      const evictable = counted
        .map(([lo, hi]) => [lo, Math.min(hi, bounds.tail)] as [number, number])
        .filter(([lo, hi]) => hi > lo)
        .filter(([lo, hi]) => recordLive(r, lo, hi, bounds.ownedFrom));
      return { counted, evictable };
    })
    .filter((record) => record.counted.length > 0);
  const selected = liveRecords
    .slice(0, Math.max(0, liveRecords.length - keep))
    .flatMap((record) => record.evictable)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const mergedSelected: Array<[number, number]> = [];
  for (const [p0, p1] of selected) {
    const last = mergedSelected[mergedSelected.length - 1];
    if (last && p0 < last[1]) last[1] = Math.max(last[1], p1);
    else mergedSelected.push([p0, p1]);
  }
  return mergedSelected.map(([p0, p1]) => ({ p0, p1 }));
}
