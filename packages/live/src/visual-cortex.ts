/**
 * A rolling visual cortex over a live perception observation stream and a pool spine.
 *
 * The cortex owns the generic perception-to-attention lifecycle: admitting each coalesced observation with its
 * model-facing note at a commit-safe point, rolling old media out, and tracking the admitted watermark per track
 * for turns and triggers. The harness supplies the note and reacts to the resulting events.
 *
 * @category Live
 */
import { createQueue, spawn, withResolvers } from 'effection';
import type { Operation, Subscription } from 'effection';
import { EvictionRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import type { AttachmentStore } from '@lloyal-labs/media';
import type { FrameObservation } from './hot-window';
import { liveVisualAttention } from './visual';
import type { VisualAdmission } from './visual';
import { createWatermark } from './watermark';
import type { TrackEnds } from './track-lifecycle';

/** One observation's admission outcome, for harness trace and metrics. */
export interface VisualCortexEvent {
  readonly observation: FrameObservation;
  readonly admission: VisualAdmission;
  readonly note: string;
  readonly ms: number;
}

export interface VisualCortexOptions {
  readonly pool: PoolContext;
  /** Latest unread observation per track, composed by the stream for the join. */
  readonly observations: Subscription<FrameObservation, void>;
  /** Stream-owned track-end lifecycle, so watermarks and pending work are forgotten with the track. */
  readonly trackEnds: TrackEnds;
  readonly store?: AttachmentStore;
  /** Newest live media records kept in the rolling visual region. Defaults to 6. */
  readonly keep?: number;
  /** Build the model-facing note for one observation, including any OCR text. */
  note(observation: FrameObservation): Operation<string>;
  /** Observe each admission outcome for tracing. */
  onEvent?(event: VisualCortexEvent): void;
}

export interface VisualCortex {
  /** Latest admitted observation end time, globally or for one track. */
  admittedThrough(track?: string): number;
  /** Wait until the cortex admits through `atMs` for the track; false when the track ends or the cortex closes first. */
  waitFor(atMs: number, track?: string): Operation<boolean>;
}

export function liveVisualCortex(options: VisualCortexOptions): Operation<VisualCortex> {
  return (function* () {
    const keep = options.keep ?? 6;
    const attention = yield* liveVisualAttention({
      pool: options.pool,
      ...(options.store ? { store: options.store } : {}),
    });
    let closed = false;
    const admitted = createWatermark();
    const ended = (track: string): boolean => options.trackEnds.ended(track);
    const waiters: { atMs: number; track?: string; resolve: (admitted: boolean) => void }[] = [];
    const decide = (waiter: { atMs: number; track?: string }): boolean | undefined => {
      if (waiter.track !== undefined && ended(waiter.track)) return false;
      if (admitted.get(waiter.track) >= waiter.atMs) return true;
      if (closed) return false;
      return undefined;
    };
    const wakeWaiters = (): void => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!;
        const outcome = decide(waiter);
        if (outcome !== undefined) {
          waiters.splice(i, 1);
          waiter.resolve(outcome);
        }
      }
    };
    function* waitFor(atMs: number, track?: string): Operation<boolean> {
      const immediate = decide({ atMs, ...(track !== undefined ? { track } : {}) });
      if (immediate !== undefined) return immediate;
      const waiter = withResolvers<boolean>();
      const entry = { atMs, ...(track !== undefined ? { track } : {}), resolve: waiter.resolve };
      waiters.push(entry);
      try {
        return yield* waiter.operation;
      } finally {
        const i = waiters.indexOf(entry);
        if (i >= 0) waiters.splice(i, 1);
      }
    }

    const pending = new Map<string, FrameObservation>();
    const wake = createQueue<void, void>();
    let woken = false;
    let readerDone = false;
    const requeue = (observation: FrameObservation): void => {
      if (ended(observation.track)) return;
      const current = pending.get(observation.track);
      if (!current || observation.endMs > current.endMs) pending.set(observation.track, observation);
      if (!woken) {
        woken = true;
        wake.add();
      }
    };

    yield* spawn(function* () {
      try {
        yield* spawn(function* () {
          for (let next = yield* options.observations.next(); !next.done; next = yield* options.observations.next()) {
            requeue(next.value);
          }
          readerDone = true;
          if (!woken) {
            woken = true;
            wake.add();
          }
        });
        const offTrackEnds = options.trackEnds.onEnd((track) => {
          admitted.forget(track);
          pending.delete(track);
          wakeWaiters();
        });
        try {
          for (;;) {
            const first = pending.entries().next();
            if (first.done) {
              if (readerDone) return;
              yield* wake.next();
              woken = false;
              continue;
            }
            const [track, observation] = first.value;
            pending.delete(track);
            if (ended(track)) continue;
            const began = Date.now();
            const note = yield* options.note(observation);
            if (ended(track)) continue;
            const newer = pending.get(track);
            if (newer && newer.endMs > observation.endMs) continue;
            const admission = yield* attention.admitObservation(observation, note);
            const ms = Date.now() - began;
            if (admission.kind === 'refused') {
              requeue(observation);
              options.onEvent?.({ observation, admission, note, ms });
              // A held spine refuses instead of queueing stale visual work. Wait for the pool's next commit-safe
              // point and retry only the newest observation; frames coalesce in `pending` while we wait.
              yield* options.pool.whenSpineCommitSafe();
              continue;
            }
            if (!ended(track)) {
              admitted.advance(track, observation.endMs);
              wakeWaiters();
            }
            options.onEvent?.({ observation, admission, note, ms });
            if (!admission.alreadyLive) {
              try {
                yield* options.pool.evictOldMedia(keep);
              } catch (error) {
                if (!(error instanceof EvictionRefused)) throw error;
              }
            }
          }
        } finally {
          offTrackEnds();
        }
      } finally {
        closed = true;
        for (const waiter of waiters.splice(0)) waiter.resolve(false);
      }
    });

    return {
      admittedThrough: (track?: string) => admitted.get(track),
      waitFor,
    };
  })();
}
