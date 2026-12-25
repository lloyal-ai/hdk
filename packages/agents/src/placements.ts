import { mediaSpansLive } from '@lloyal-labs/sdk';
import type { BranchLedgerRecord, MediaEvictionSpan } from '@lloyal-labs/sdk';

/** Pool-owned media placements: each landed media append records the caller keys it serves. */
export class MediaPlacements {
  private placements: Array<{ keys: readonly string[]; spans: readonly MediaEvictionSpan[] }> = [];
  /** Bumped whenever liveness may change: a placement is recorded or stale placements are pruned. */
  revision = 0;

  /** Whether any live placement serves `key`; stale placements are pruned. */
  hasLive(key: string, ledger: readonly BranchLedgerRecord[], floor: number): boolean {
    let live = false;
    const before = this.placements.length;
    this.placements = this.placements.filter((placement) => {
      if (!mediaSpansLive(ledger, placement.spans, floor)) return false;
      if (placement.keys.includes(key)) live = true;
      return true;
    });
    if (this.placements.length !== before) this.revision += 1;
    return live;
  }

  record(keys: readonly string[], placed: readonly MediaEvictionSpan[]): void {
    const unique = [...new Set(keys)];
    if (placed.length === 0 || unique.length === 0) return;
    this.placements.push({
      keys: unique,
      spans: placed.map((span) => ({ p0: span.p0, p1: span.p1 })),
    });
    this.revision += 1;
  }

  prune(ledger: readonly BranchLedgerRecord[], floor: number): void {
    const before = this.placements.length;
    this.placements = this.placements.filter((placement) => mediaSpansLive(ledger, placement.spans, floor));
    if (this.placements.length !== before) this.revision += 1;
  }
}
