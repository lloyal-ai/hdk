import type { BranchLedgerRecord } from './types';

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
  const evicted = ledger
    .filter((r) => r.kind === 'evicted' && r.p1 > r.p0)
    .map((r) => [r.p0, r.p1] as [number, number])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: Array<[number, number]> = [];
  for (const [a, z] of evicted) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], z);
    else merged.push([a, z]);
  }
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
