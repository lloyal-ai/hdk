import type { MediaEvictionSpan, MediaLiveness } from '@lloyal-labs/sdk';
import type { ClosedTurnMedia } from './media-spans';

/** Pool-owned media placements: each caller key records the spans its own input landed. */
export class MediaPlacements {
  private readonly placements = new Map<string, readonly MediaEvictionSpan[]>();

  /** Whether every span recorded for `key` still has live media; stale entries are pruned. */
  hasLive(key: string, liveness: MediaLiveness): boolean {
    const recorded = this.placements.get(key);
    if (!recorded) return false;
    const live = liveness.live(recorded);
    if (!live) this.placements.delete(key);
    return live;
  }

  record(placements: readonly ClosedTurnMedia[]): void {
    for (const placement of placements) {
      const spans = placement.spans.map((span) => ({ p0: span.p0, p1: span.p1 }));
      if (spans.length === 0) this.placements.delete(placement.key);
      else this.placements.set(placement.key, spans);
    }
  }

  prune(liveness: MediaLiveness): void {
    for (const [key, spans] of this.placements) {
      if (!liveness.live(spans)) this.placements.delete(key);
    }
  }
}
