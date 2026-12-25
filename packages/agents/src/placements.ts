import { mediaSpansLive } from '@lloyal-labs/sdk';
import type { BranchLedgerRecord, MediaEvictionSpan } from '@lloyal-labs/sdk';
import type { ClosedTurnMedia } from './media-spans';

/** Pool-owned media placements: each caller key records the spans its own input landed. */
export class MediaPlacements {
  private readonly placements = new Map<string, readonly MediaEvictionSpan[]>();
  /** Bumped whenever liveness may change: a placement is recorded or stale placements are pruned. */
  revision = 0;

  /** Whether every span recorded for `key` still has live media; stale entries are pruned. */
  hasLive(key: string, ledger: readonly BranchLedgerRecord[], floor: number): boolean {
    const recorded = this.placements.get(key);
    if (!recorded) return false;
    const live = mediaSpansLive(ledger, recorded, floor);
    if (!live) {
      this.placements.delete(key);
      this.revision += 1;
    }
    return live;
  }

  record(placements: readonly ClosedTurnMedia[]): void {
    let changed = false;
    for (const placement of placements) {
      const spans = placement.spans.map((span) => ({ p0: span.p0, p1: span.p1 }));
      if (spans.length === 0) {
        if (this.placements.delete(placement.key)) changed = true;
      } else {
        this.placements.set(placement.key, spans);
        changed = true;
      }
    }
    if (changed) this.revision += 1;
  }

  prune(ledger: readonly BranchLedgerRecord[], floor: number): void {
    let changed = false;
    for (const [key, spans] of this.placements) {
      if (!mediaSpansLive(ledger, spans, floor)) {
        this.placements.delete(key);
        changed = true;
      }
    }
    if (changed) this.revision += 1;
  }
}
