import { mediaSpansLive } from '@lloyal-labs/sdk';
import type { BranchLedgerRecord, MediaEvictionSpan } from '@lloyal-labs/sdk';

/** Pool-owned map of media keys to the spine spans committed under them. */
export class MediaPlacements {
  private readonly spans = new Map<string, readonly MediaEvictionSpan[]>();

  /** Whether every span recorded under `key` still has live media; stale entries are pruned. */
  hasLive(key: string, ledger: readonly BranchLedgerRecord[], floor: number): boolean {
    const recorded = this.spans.get(key);
    if (!recorded) return false;
    const live = mediaSpansLive(ledger, recorded, floor);
    if (!live) this.spans.delete(key);
    return live;
  }

  record(key: string, placed: readonly MediaEvictionSpan[]): void {
    if (placed.length === 0) this.spans.delete(key);
    else this.spans.set(key, placed.map((span) => ({ p0: span.p0, p1: span.p1 })));
  }

  prune(ledger: readonly BranchLedgerRecord[], floor: number): void {
    for (const [key, recorded] of this.spans) {
      if (!mediaSpansLive(ledger, recorded, floor)) this.spans.delete(key);
    }
  }
}
