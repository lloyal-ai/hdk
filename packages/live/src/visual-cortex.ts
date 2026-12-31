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
import type { MediaEvictionOutcome, PoolContext } from '@lloyal-labs/lloyal-agents';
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

/** One live media record still held by the cortex: its key and remaining ledger spans. */
export interface CortexLiveMedia {
  readonly key: string;
  readonly spans: readonly { readonly p0: number; readonly p1: number }[];
}

/** The complete cortex state at one decision boundary. Descriptors only; media bytes stay in the content store. */
export interface CortexStateSnapshot {
  /** Latest unread observation per track, in map iteration order. */
  readonly pending: readonly FrameObservation[];
  /** Admitted watermark per active track. */
  readonly admittedThrough: Readonly<Record<string, number>>;
  /** Latest committed observation id per active track. */
  readonly committed: Readonly<Record<string, string>>;
  /** Newest live media records kept in the rolling region. */
  readonly keep: number;
  /** Live media placements still held by the cortex. */
  readonly liveMedia: readonly CortexLiveMedia[];
}

export type CortexTraceAction =
  | 'observation'
  | 'coalesce'
  | 'select'
  | 'note'
  | 'admission'
  | 'wait'
  | 'eviction'
  | 'trackEnd'
  | 'waitFor'
  | 'readerDone'
  | 'close';

/** One deterministic replay fact at the cortex boundary. Every event carries the full resulting state. */
export interface CortexTraceEvent {
  readonly type: 'cortex:state';
  readonly action: CortexTraceAction;
  readonly state: CortexStateSnapshot;
  readonly observation?: FrameObservation;
  readonly dropped?: FrameObservation;
  readonly kept?: FrameObservation;
  readonly admission?: VisualAdmission;
  readonly note?: string;
  readonly ms?: number;
  readonly eviction?: MediaEvictionOutcome;
  readonly error?: string;
  readonly reason?: string;
  readonly atMs?: number;
  readonly track?: string;
  readonly outcome?: string;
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
  /** Receive deterministic cortex state/decision facts. */
  trace?(event: CortexTraceEvent): void;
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
    const seenTracks = new Set<string>();
    const committedByTrack = new Map<string, string>();
    const liveMedia = new Map<string, { p0: number; p1: number }[]>();
    const loopWake = createQueue<void, void>();
    let woken = false;
    let readerDone = false;
    let closed = false;
    const ended = (track: string): boolean => options.trackEnds.ended(track);
    const requestWake = (): void => { wakeQueue.add(); };

    const snapshot = (): CortexStateSnapshot => {
      const admittedThrough: Record<string, number> = {};
      for (const track of seenTracks) {
        const value = admitted.get(track);
        if (Number.isFinite(value)) admittedThrough[track] = value;
      }
      const committedIds: Record<string, string> = {};
      for (const [track, id] of committedByTrack) committedIds[track] = id;
      return {
        pending: [...pending.values()],
        admittedThrough,
        committed: committedIds,
        keep,
        liveMedia: [...liveMedia].map(([key, spans]) => ({ key, spans: spans.map((span) => ({ ...span })) })),
      };
    };
    const emit = (action: CortexTraceAction, fields: Omit<CortexTraceEvent, 'type' | 'action' | 'state'> = {}): void => {
      options.trace?.({ type: 'cortex:state', action, state: snapshot(), ...fields });
    };
    const requeue = (observation: FrameObservation, reason?: string): void => {
      if (ended(observation.track)) {
        emit('coalesce', { dropped: observation, reason: 'trackEnded' });
        return;
      }
      const current = pending.get(observation.track);
      if (!current || observation.endMs > current.endMs) {
        pending.set(observation.track, observation);
        emit('observation', { observation, ...(reason !== undefined ? { reason } : {}) });
        if (current) emit('coalesce', { dropped: current, kept: observation, reason: 'newer' });
        if (!woken) {
          woken = true;
          loopWake.add();
        }
      } else {
        emit('observation', { observation, ...(reason !== undefined ? { reason } : {}) });
        emit('coalesce', { dropped: observation, kept: current, reason: 'stale' });
      }
    };
    const recordMedia = (admission: VisualAdmission): void => {
      if (admission.kind !== 'admitted' || admission.alreadyLive) return;
      for (const placement of admission.media) {
        const spans = liveMedia.get(placement.key) ?? [];
        for (const span of placement.spans) spans.push({ p0: span.p0, p1: span.p1 });
        if (spans.length > 0) liveMedia.set(placement.key, spans);
      }
    };
    const removeEvicted = (eviction: MediaEvictionOutcome): void => {
      for (const evicted of eviction.evicted) {
        for (const [key, spans] of liveMedia) {
          const left = spans.filter((span) => span.p0 !== evicted.p0 || span.p1 !== evicted.p1);
          if (left.length === 0) liveMedia.delete(key);
          else if (left.length !== spans.length) liveMedia.set(key, left);
        }
      }
    };

    let offTrackEnds: (() => void) | undefined;
    // Registered before the spawned children: teardown halts them first, then closes the handoff and wakes waiters.
    yield* ensure(function* () {
      closed = true;
      emit('close');
      offTrackEnds?.();
      committed.close();
      wakeQueue.close();
      yield* wake.close();
    });
    offTrackEnds = options.trackEnds.onEnd((track) => {
      const dropped = pending.get(track);
      admitted.forget(track);
      seenTracks.delete(track);
      pending.delete(track);
      committed.remove(track);
      committedByTrack.delete(track);
      emit('trackEnd', { track, ...(dropped ? { dropped } : {}) });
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
        requeue(next.value, 'observed');
      }
      readerDone = true;
      emit('readerDone');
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
        emit('select', { observation, track });
        if (ended(track)) {
          emit('coalesce', { dropped: observation, reason: 'trackEnded' });
          continue;
        }
        const began = Date.now();
        const note = yield* options.note(observation);
        const noteMs = Date.now() - began;
        emit('note', { observation, note, ms: noteMs });
        if (ended(track)) {
          emit('coalesce', { dropped: observation, reason: 'trackEnded' });
          continue;
        }
        const newer = pending.get(track);
        if (newer && newer.endMs > observation.endMs) {
          emit('coalesce', { dropped: observation, kept: newer, reason: 'noteSuperseded' });
          continue;
        }
        const admission = yield* attention.admitObservation(observation, note);
        const ms = Date.now() - began;
        const event: VisualCortexEvent = { observation, admission, note, ms };
        if (admission.kind === 'refused') {
          emit('admission', { observation, admission, note, ms });
          requeue(observation, 'refused');
          options.onEvent?.(event);
          emit('wait', { observation, reason: 'begin' });
          // A held spine refuses instead of queueing stale visual work. Wait for the pool's next commit-safe
          // point and retry only the newest observation; frames coalesce in `pending` while we wait.
          yield* options.pool.whenSpineCommitSafe();
          emit('wait', { observation, reason: 'end' });
          continue;
        }
        if (!ended(track)) {
          admitted.advance(track, observation.endMs);
          seenTracks.add(track);
          if (!admission.alreadyLive) {
            committed.add(event);
            committedByTrack.set(track, observation.id);
          }
          requestWake();
        }
        recordMedia(admission);
        emit('admission', { observation, admission, note, ms });
        options.onEvent?.(event);
        if (!admission.alreadyLive) {
          try {
            const eviction = yield* options.pool.evictOldMedia(keep);
            removeEvicted(eviction);
            emit('eviction', { observation, eviction });
          } catch (error) {
            if (!(error instanceof EvictionRefused)) throw error;
            emit('eviction', { observation, error: error.message, reason: error.reason });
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
      if (immediate !== undefined) {
        emit('waitFor', { atMs, ...(track !== undefined ? { track } : {}), outcome: immediate ? 'immediate' : track !== undefined && ended(track) ? 'ended' : 'closed' });
        return immediate;
      }
      return yield* scoped(function* () {
        const subscription = yield* wake;
        for (;;) {
          const outcome = decide();
          if (outcome !== undefined) {
            emit('waitFor', { atMs, ...(track !== undefined ? { track } : {}), outcome: outcome ? 'wake' : track !== undefined && ended(track) ? 'ended' : 'closed' });
            return outcome;
          }
          const next = yield* subscription.next();
          if (next.done) {
            const done = decide() === true;
            emit('waitFor', { atMs, ...(track !== undefined ? { track } : {}), outcome: done ? 'wake' : 'closed' });
            return done;
          }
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
