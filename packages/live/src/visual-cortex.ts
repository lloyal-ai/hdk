/**
 * A rolling visual cortex over a live perception observation stream and a pool spine.
 *
 * The cortex owns the generic perception-to-attention lifecycle: admitting each coalesced observation with its
 * model-facing note at a commit-safe point, rolling old media out, publishing committed visual state per track, and
 * tracking the admitted watermark for turns and triggers. The harness supplies the note and reacts to the resulting
 * events.
 *
 * @category Live
 */
import { createChannel, createQueue, ensure, resource, scoped, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import { EvictionRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import type { AttachmentStore } from '@lloyal-labs/media';
import type { FrameObservation } from './hot-window';
import { liveVisualAttention } from './visual';
import type { VisualAdmission } from './visual';
import { createWatermark } from './watermark';
import { createLatest } from './latest';
import type { TrackEnds } from './track-lifecycle';

/** One observation's admission outcome, for harness trace, metrics, and committed visual-state handoff. */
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
  /** Latest committed observation per track: only new visual state that actually landed on the spine. */
  readonly committed: Subscription<VisualCortexEvent, void>;
  /** Latest admitted observation end time, globally or for one track. */
  admittedThrough(track?: string): number;
  /** Wait until the cortex admits through `atMs` for the track; false when the track ends or the cortex closes first. */
  waitFor(atMs: number, track?: string): Operation<boolean>;
}

export function useLiveVisualCortex(options: VisualCortexOptions): Operation<VisualCortex> {
  return resource(function* (provide) {
    const keep = options.keep ?? 6;
    const attention = yield* liveVisualAttention({
      pool: options.pool,
      ...(options.store ? { store: options.store } : {}),
    });
    const admitted = createWatermark();
    const committed = createLatest<VisualCortexEvent>((event) => event.observation.track);
    /** Waiter wakes go through a queue and a channel so callbacks and operations use one broadcast path. */
    const wakeQueue = createQueue<void, void>();
    const wake = createChannel<void, void>();
    const pending = new Map<string, FrameObservation>();
    const loopWake = createQueue<void, void>();
    let woken = false;
    let readerDone = false;
    let closed = false;
    const ended = (track: string): boolean => options.trackEnds.ended(track);
    const requestWake = (): void => { wakeQueue.add(); };
    const requeue = (observation: FrameObservation): void => {
      if (ended(observation.track)) return;
      const current = pending.get(observation.track);
      if (!current || observation.endMs > current.endMs) pending.set(observation.track, observation);
      if (!woken) {
        woken = true;
        loopWake.add();
      }
    };

    let offTrackEnds: (() => void) | undefined;
    // Registered before the spawned children: teardown halts them first, then closes the handoff and wakes waiters.
    yield* ensure(function* () {
      closed = true;
      offTrackEnds?.();
      committed.close();
      wakeQueue.close();
      yield* wake.close();
    });
    offTrackEnds = options.trackEnds.onEnd((track) => {
      admitted.forget(track);
      pending.delete(track);
      committed.remove(track);
      requestWake();
    });

    yield* spawn(function* () {
      for (;;) {
        const next = yield* wakeQueue.next();
        if (next.done) return;
        yield* wake.send();
      }
    });

    yield* spawn(function* () {
      for (let next = yield* options.observations.next(); !next.done; next = yield* options.observations.next()) {
        requeue(next.value);
      }
      readerDone = true;
      if (!woken) {
        woken = true;
        loopWake.add();
      }
    });

    yield* spawn(function* () {
      for (;;) {
        const first = pending.entries().next();
        if (first.done) {
          if (readerDone) return;
          yield* loopWake.next();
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
        const event: VisualCortexEvent = { observation, admission, note, ms };
        if (admission.kind === 'refused') {
          requeue(observation);
          options.onEvent?.(event);
          // A held spine refuses instead of queueing stale visual work. Wait for the pool's next commit-safe
          // point and retry only the newest observation; frames coalesce in `pending` while we wait.
          yield* options.pool.whenSpineCommitSafe();
          continue;
        }
        if (!ended(track)) {
          admitted.advance(track, observation.endMs);
          if (!admission.alreadyLive) committed.add(event);
          requestWake();
        }
        options.onEvent?.(event);
        if (!admission.alreadyLive) {
          try {
            yield* options.pool.evictOldMedia(keep);
          } catch (error) {
            if (!(error instanceof EvictionRefused)) throw error;
          }
        }
      }
    });

    function* waitFor(atMs: number, track?: string): Operation<boolean> {
      const decide = (): boolean | undefined => {
        if (track !== undefined && ended(track)) return false;
        if (admitted.get(track) >= atMs) return true;
        if (closed) return false;
        return undefined;
      };
      const immediate = decide();
      if (immediate !== undefined) return immediate;
      return yield* scoped(function* () {
        const subscription = yield* wake;
        for (;;) {
          const outcome = decide();
          if (outcome !== undefined) return outcome;
          const next = yield* subscription.next();
          if (next.done) return decide() === true;
        }
      });
    }

    yield* provide({
      committed: committed.requests,
      admittedThrough: (track?: string) => admitted.get(track),
      waitFor,
    });
  });
}
