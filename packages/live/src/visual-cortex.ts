/**
 * A rolling visual cortex over a live perception observation stream and a pool spine.
 *
 * The cortex owns the generic perception-to-attention lifecycle: admitting each coalesced observation with its
 * model-facing note at a safe point, rolling old media out, and tracking the admitted watermark for turns and
 * triggers. The harness supplies the note and reacts to the resulting events.
 *
 * @category Live
 */
import { createSignal, ensure, scoped, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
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
  /** Stream-owned track-end lifecycle, so watermarks are forgotten with the track. */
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
  /** Wait until the cortex admits through `atMs` for the track; false when refused or the cortex ends first. */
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
    const refused = createWatermark();
    const advanced = createSignal<void, void>();

    const ended = (track: string): boolean => options.trackEnds.ended(track);

    const decide = (atMs: number, track?: string): boolean | undefined => {
      if (track !== undefined && ended(track)) return false;
      if (admitted.get(track) >= atMs) return true;
      if (refused.get(track) >= atMs) return false;
      if (closed) return false;
      return undefined;
    };

    function* waitFor(atMs: number, track?: string): Operation<boolean> {
      return yield* scoped(function* () {
        const subscription = yield* advanced;
        for (;;) {
          const outcome = decide(atMs, track);
          if (outcome !== undefined) return outcome;
          const next = yield* subscription.next();
          if (next.done) return false;
        }
      });
    }

    const settle = function* (observation: FrameObservation, admission: VisualAdmission, note: string, began: number): Operation<void> {
      if (!ended(observation.track)) {
        if (admission.kind === 'admitted') admitted.advance(observation.track, observation.endMs);
        else refused.advance(observation.track, observation.endMs);
        advanced.send();
      }
      options.onEvent?.({ observation, admission, note, ms: Date.now() - began });
    };

    const admitObservation = function* (observation: FrameObservation, note: string, began: number): Operation<void> {
      if (ended(observation.track)) return;
      const admission = yield* attention.admitObservation(observation, note);
      yield* settle(observation, admission, note, began);
      if (admission.kind === 'admitted' && !admission.alreadyLive) {
        yield* options.pool.evictOldMedia(keep);
      }
    };

    yield* spawn(function* () {
      yield* scoped(function* () {
        yield* ensure(function* () {
          closed = true;
          advanced.close();
        });
        const offTrackEnds = options.trackEnds.onEnd((track) => {
          admitted.forget(track);
          refused.forget(track);
          advanced.send();
        });
        yield* ensure(() => offTrackEnds());
        for (let next = yield* options.observations.next(); !next.done; next = yield* options.observations.next()) {
          const observation = next.value;
          const began = Date.now();
          const note = yield* options.note(observation);
          yield* admitObservation(observation, note, began);
        }
      });
    });

    return {
      admittedThrough: (track?: string) => admitted.get(track),
      waitFor,
    };
  })();
}
