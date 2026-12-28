/**
 * A live stream's observation window: recent gated frame groups and heard spans, plus change-trigger policy.
 * The stream owns track lifecycle and fact publication; this only keeps the ephemeral window and emits triggers.
 *
 * Change-trigger policy is composed here because it is a lifecycle over the stream's observations: the window feeds
 * it observations and track ends, and owns the scoped debounce timer. The harness receives change triggers; the
 * visual admission layer owns the spine append.
 *
 * @category Live
 */
import { createQueue, each, race, sleep, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { LiveFact, LiveStream } from './stream';
import { HotWindow } from './hot-window';
import type { FrameGroupInput, FrameObservation, HeardInput, HotWindowOptions, TranscriptObservation } from './hot-window';
import { copyTriggerRequest, copyTriggerSuppressed, createChangeTriggerPolicy, DEFAULT_CHANGE_TRIGGER_POLICY } from './change-trigger';
import type { TrackEnds, TrackLifecycle } from './track-lifecycle';
import type {
  ChangeTriggerDecision,
  ChangeTriggerEvent,
  ChangeTriggerPolicy,
  ChangeTriggerState,
} from './change-trigger';

export type LivePerceptionStream = Pick<LiveStream, 'tracks' | 'videoTracks'>;

/** Read-only view of a stream's perception window for join handlers. */
export interface LivePerceptionView {
  recentObservations(): readonly FrameObservation[];
  recentTranscripts(): readonly TranscriptObservation[];
  current(source: string, track?: string): FrameObservation | undefined;
  observedThrough(source: string, track?: string): number;
  /** Latest observation at or before a cutoff, optionally filtered; newest by window order. */
  latestThrough(endMs: number, source?: string, track?: string): FrameObservation | undefined;
  /** Stream-owned track-end lifecycle, for consumers that hold per-track state. */
  readonly trackEnds: TrackEnds;
}

/** A read-only view over a perception window: mutators stay with the stream. */
export function perceptionView(perception: LivePerception): LivePerceptionView {
  return {
    recentObservations: () => perception.recentObservations(),
    recentTranscripts: () => perception.recentTranscripts(),
    current: (source, track) => perception.current(source, track),
    observedThrough: (source, track) => perception.observedThrough(source, track),
    latestThrough: (endMs, source, track) => perception.latestThrough(endMs, source, track),
    trackEnds: { onEnd: (listener) => perception.trackEnds.onEnd(listener) },
  };
}

export interface LivePerceptionOptions extends HotWindowOptions {
  /** Every admitted frame group, including ones shifted out of the hot ring: recall/index handoff. */
  onObservation?(observation: FrameObservation): void | Promise<void>;
  /** Every complete heard span, for scribe/index consumers. */
  onTranscript?(transcript: TranscriptObservation): void;
  /** Stream/session trigger policy; defaults to change triggers with a 2s cooldown. */
  triggerPolicy?: ChangeTriggerPolicy;
  /** Every emitted or suppressed change trigger. */
  onTrigger?(event: ChangeTriggerEvent): void | Promise<void>;
}

interface DeferredTimer {
  readonly token: number;
  readonly dueAt: number;
}

/** A stream's observation window, bound to that stream's own fact and video-track boundary. */
export class LivePerception extends HotWindow {
  private readonly stream: LivePerceptionStream;
  private readonly triggers: ChangeTriggerState;
  private readonly onTrigger?: (event: ChangeTriggerEvent) => void;
  private readonly trackLifecycle: TrackLifecycle;
  private readonly timerWake = createQueue<void, void>();
  private readonly timers = new Map<string, DeferredTimer>();
  private started = false;

  private constructor(stream: LivePerceptionStream, opts: LivePerceptionOptions, trackLifecycle: TrackLifecycle) {
    super(opts);
    this.stream = stream;
    this.onTrigger = opts.onTrigger;
    this.triggers = createChangeTriggerPolicy(opts.triggerPolicy ?? DEFAULT_CHANGE_TRIGGER_POLICY);
    this.trackLifecycle = trackLifecycle;
    this.trackLifecycle.onEnd((track) => this.endTrack(track));
  }

  get trackEnds(): TrackLifecycle {
    return this.trackLifecycle;
  }

  private endTrack(track: string): void {
    this.forgetTrack(track);
    const hadTimer = this.timers.delete(track);
    this.triggers.onTrackEnd(track);
    if (this.started && hadTimer) this.timerWake.add();
  }

  static create(stream: LivePerceptionStream, opts: LivePerceptionOptions, trackLifecycle: TrackLifecycle): LivePerception {
    return new LivePerception(stream, opts, trackLifecycle);
  }

  /** Start the scoped debounce timer owned by this perception. Call under the stream's structured scope. */
  start(): Operation<void> {
    const self = this;
    return (function* () {
      if (self.started) return;
      self.started = true;
      yield* spawn(function* () {
        for (;;) {
          if (self.timers.size === 0) {
            const next = yield* self.timerWake.next();
            if (next.done) return;
            continue;
          }
          const due = [...self.timers.entries()].sort((a, b) => a[1].dueAt - b[1].dueAt)[0]!;
          const wait = due[1].dueAt - Date.now();
          if (wait > 0) {
            yield* race([sleep(wait), self.timerWake.next()]);
            continue;
          }
          self.timers.delete(due[0]);
          self.emitDecision(self.triggers.flushDeferred(due[0], due[1].token));
        }
      });
    })();
  }

  /** Observe every frame/heard fact from a subscription to the stream's record. */
  static *open(stream: LivePerceptionStream, facts: Subscription<LiveFact, void>, opts: LivePerceptionOptions, trackLifecycle: TrackLifecycle): Operation<LivePerception> {
    const perception = LivePerception.create(stream, opts, trackLifecycle);
    yield* perception.start();
    yield* spawn(function* () {
      for (const fact of yield* each(facts)) {
        perception.observeFact(fact);
        yield* each.next();
      }
    });
    return perception;
  }

  /** Apply one recorded stream fact to the window. */
  observeFact(fact: LiveFact): void {
    if (fact.type === 'frames') {
      const track = this.stream.tracks.get(fact.track);
      const source = track?.source ?? fact.track;
      const group: FrameGroupInput = {
        roots: fact.roots, times: fact.times, detail: fact.detail,
        ...(fact.changedPixels !== undefined ? { changedPixels: fact.changedPixels } : {}),
        ...(fact.changedAt !== undefined ? { changedAt: fact.changedAt } : {}),
      };
      const observation = this.observeFrames(source, group, track?.startedAt ?? 0, fact.track);
      this.emitDecision(this.triggers.observeObservation(observation));
    } else if (fact.type === 'heard') {
      if (!fact.text.trim()) return;
      const track = this.stream.tracks.get(fact.track);
      if (!track) return;
      const input: HeardInput = {
        id: fact.id, text: fact.text, startSample: fact.startSample,
        endSample: fact.endSample, sampleRate: track.sampleRate, startedAt: track.startedAt,
        ...(fact.language ? { language: fact.language } : {}),
      };
      this.observeHeard(input);
    }
  }

  private emitDecision(decision: ChangeTriggerDecision): void {
    if (decision.kind === 'none') return;
    if (decision.kind === 'deferred') {
      // Debounce measures arrival quiet; the trigger's atMs stays the pending observation's stream end.
      this.timers.set(decision.track, { token: decision.token, dueAt: Date.now() + decision.delayMs });
      if (this.started) this.timerWake.add();
      return;
    }
    if (decision.kind === 'suppressed') {
      this.handoff(this.onTrigger, { type: 'suppressed', decision: copyTriggerSuppressed(decision.decision) });
      return;
    }
    this.handoff(this.onTrigger, { type: 'request', request: copyTriggerRequest(decision.request) });
  }
}

/** Open a stream's observation window from an existing subscription to its fact record. */
export function* openLivePerception(
  stream: LivePerceptionStream,
  facts: Subscription<LiveFact, void>,
  opts: LivePerceptionOptions,
  trackLifecycle: TrackLifecycle,
): Operation<LivePerception> {
  return yield* LivePerception.open(stream, facts, opts, trackLifecycle);
}
