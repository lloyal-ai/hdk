/**
 * A rolling visual cortex over a live perception observation stream and a pool spine.
 *
 * The cortex owns the generic perception-to-attention lifecycle: admitting each coalesced observation with its
 * model-facing note at a safe point, rolling old media out, and tracking the admitted watermark for turns and
 * triggers. The harness supplies the note and reacts to the resulting events.
 *
 * @category Live
 */
import { createSignal, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import type { AttachmentStore } from '@lloyal-labs/media';
import type { FrameObservation } from './hot-window';
import { liveVisualAttention } from './visual';
import type { VisualAdmission } from './visual';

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
  readonly store?: AttachmentStore;
  /** Newest live media records kept in the rolling visual region. Defaults to 6. */
  readonly keep?: number;
  /** Build the model-facing note for one observation, including any OCR text. */
  note(observation: FrameObservation): Operation<string>;
  /** Observe each admission outcome for tracing. */
  onEvent?(event: VisualCortexEvent): void;
}

export interface VisualCortex {
  /** Latest observation end time admitted into the spine. */
  admittedThrough(): number;
  /** Wait until the cortex admits through `atMs`; false when the cortex ends first. */
  waitFor(atMs: number): Operation<boolean>;
}

export function liveVisualCortex(options: VisualCortexOptions): Operation<VisualCortex> {
  return (function* () {
    const keep = options.keep ?? 6;
    if (!Number.isSafeInteger(keep) || keep < 0) {
      throw new RangeError('liveVisualCortex: keep must be a nonnegative safe integer');
    }
    const attention = yield* liveVisualAttention({
      pool: options.pool,
      ...(options.store ? { store: options.store } : {}),
    });
    let admittedMs = -Infinity;
    let closed = false;
    const advanced = createSignal<void, void>();

    const mark = (endMs: number): void => {
      if (endMs > admittedMs) {
        admittedMs = endMs;
        advanced.send();
      }
    };

    function* waitFor(atMs: number): Operation<boolean> {
      while (admittedMs < atMs) {
        if (closed) return false;
        const signal = yield* advanced;
        const next = yield* signal.next();
        if (next.done) return false;
      }
      return true;
    }

    yield* spawn(function* () {
      try {
        for (let next = yield* options.observations.next(); !next.done; next = yield* options.observations.next()) {
          const observation = next.value;
          const began = Date.now();
          const note = yield* options.note(observation);
          const admission = yield* attention.admitObservation(observation, note);
          if (admission.kind === 'admitted') {
            if (!admission.alreadyLive) yield* options.pool.evictOldMedia(keep);
            mark(observation.endMs);
          }
          options.onEvent?.({ observation, admission, note, ms: Date.now() - began });
        }
      } finally {
        closed = true;
        advanced.close();
      }
    });

    return {
      admittedThrough: () => admittedMs,
      waitFor,
    };
  })();
}
