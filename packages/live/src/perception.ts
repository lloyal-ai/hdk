/**
 * A live stream's observation window: recent gated frame groups and heard spans, the utterance-window
 * snapshot, and the stream-owned video-track view. The stream owns track lifecycle and fact publication;
 * this only keeps the ephemeral window and projects snapshots.
 *
 * Admission policy is composed here because it is a lifecycle over the stream's observations: the window
 * feeds it admitted observations and track ends, selects snapshots through its own selector, and owns the
 * scoped debounce timer. The harness receives selected admissions; the pool owns their spine admission.
 *
 * @category Live
 */
import { createQueue, each, race, sleep, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { LiveHeard } from '@lloyal-labs/binding';
import type { LiveFact, LiveStream } from './stream';
import { HotWindow, compareFrameObservations, newestFrame, trackSampleMs } from './hot-window';
import type { FrameGroupInput, FrameObservation, HeardInput, HotWindowOptions, PerceptionSnapshot, TranscriptObservation } from './hot-window';
import { createAdmissionPolicy } from './admission';
import type {
  AdmissionDecision,
  AdmissionEvent,
  AdmissionPolicy,
  AdmissionPolicyState,
  PerceptionAdmission,
  UtteranceAdmissionInput,
  WatchAdmissionInput,
} from './admission';

export type LivePerceptionStream = Pick<LiveStream, 'tracks' | 'videoTracks'>;

/** Read-only view of a stream's perception window for join handlers. */
export interface LivePerceptionView {
  recentObservations(): readonly FrameObservation[];
  recentTranscripts(): readonly TranscriptObservation[];
  current(source: string, track?: string): FrameObservation | undefined;
  observedThrough(source: string, track?: string): number;
  snapshotForUtterance(opts: {
    source?: string;
    track?: string;
    startMs: number;
    endMs: number;
    lookbackMs?: number;
    slots?: number;
  }): PerceptionSnapshot | undefined;
  utteranceWindow(
    heard: Pick<LiveHeard, 'track' | 'startSample' | 'endSample'>,
    span?: { startSample: number; endSample: number },
  ): { startMs: number; endMs: number; offsetMs: number } | undefined;
  requestUtterance(input: UtteranceAdmissionInput): PerceptionAdmission | undefined;
  requestWatch(input: WatchAdmissionInput): PerceptionAdmission | undefined;
}

/** A read-only view over a perception window: mutators stay with the stream. */
export function perceptionView(perception: LivePerception): LivePerceptionView {
  return {
    recentObservations: () => perception.recentObservations(),
    recentTranscripts: () => perception.recentTranscripts(),
    current: (source, track) => perception.current(source, track),
    observedThrough: (source, track) => perception.observedThrough(source, track),
    snapshotForUtterance: (opts) => perception.snapshotForUtterance(opts),
    utteranceWindow: (heard, span) => perception.utteranceWindow(heard, span),
    requestUtterance: (input) => perception.requestUtterance(input),
    requestWatch: (input) => perception.requestWatch(input),
  };
}

export interface LivePerceptionOptions extends HotWindowOptions {
  /** Every admitted frame group, including ones shifted out of the hot ring: recall/index handoff. */
  onObservation?(observation: FrameObservation): void;
  /** Every complete heard span, for scribe/index consumers. */
  onTranscript?(transcript: TranscriptObservation): void;
  /** Stream/session admission policy; defaults to the existing utterance-triggered behavior. */
  admissionPolicy?: AdmissionPolicy;
  /** Every selected or suppressed admission, including automatic change requests. */
  onAdmission?(event: AdmissionEvent): void;
}

interface DeferredTimer {
  readonly token: number;
  readonly dueAt: number;
}

/** A stream's observation window, bound to that stream's own fact and video-track boundary. */
export class LivePerception extends HotWindow {
  private readonly stream: LivePerceptionStream;
  private readonly admission: AdmissionPolicyState;
  private readonly onAdmission?: (event: AdmissionEvent) => void;
  private readonly timerWake = createQueue<void, void>();
  private readonly timers = new Map<string, DeferredTimer>();
  private started = false;

  private constructor(stream: LivePerceptionStream, opts: LivePerceptionOptions) {
    super(opts);
    this.stream = stream;
    this.onAdmission = opts.onAdmission;
    this.admission = createAdmissionPolicy(opts.admissionPolicy ?? { kind: 'utterance' }, (options) => this.snapshotForUtterance(options));
  }

  static create(stream: LivePerceptionStream, opts: LivePerceptionOptions = {}): LivePerception {
    return new LivePerception(stream, opts);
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
          self.emitDecision(self.admission.flushDeferred(due[0], due[1].token));
        }
      });
    })();
  }

  /** Observe every frame/heard fact from a subscription to the stream's record. */
  static *open(stream: LivePerceptionStream, facts: Subscription<LiveFact, void>, opts: LivePerceptionOptions = {}): Operation<LivePerception> {
    const perception = LivePerception.create(stream, opts);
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
      };
      const observation = this.observeFrames(source, group, track?.startedAt ?? 0, fact.track);
      this.emitDecision(this.admission.observeObservation(observation));
    } else if (fact.type === 'end') {
      this.forgetTrack(fact.track);
      this.timers.delete(fact.track);
      this.admission.onTrackEnd(fact.track);
      this.timerWake.add();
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

  /** Harness-formed utterance boundary: select a causal snapshot through the admission policy. */
  requestUtterance(input: UtteranceAdmissionInput): PerceptionAdmission | undefined {
    const decision = this.admission.requestUtterance(input);
    this.emitDecision(decision);
    return decision.kind === 'request' ? decision.request : undefined;
  }

  /** Explicit named/manual trigger at a caller-supplied causal stream timestamp. */
  requestWatch(input: WatchAdmissionInput): PerceptionAdmission | undefined {
    const decision = this.admission.requestWatch(input);
    this.emitDecision(decision);
    return decision.kind === 'request' ? decision.request : undefined;
  }

  private emitDecision(decision: AdmissionDecision): void {
    if (decision.kind === 'none') return;
    if (decision.kind === 'deferred') {
      this.timers.set(decision.track, { token: decision.token, dueAt: Date.now() + decision.delayMs });
      this.timerWake.add();
      return;
    }
    if (decision.kind === 'suppressed') {
      this.onAdmission?.({ type: 'suppressed', decision: decision.decision });
      return;
    }
    this.onAdmission?.({ type: 'request', request: decision.request, automatic: decision.automatic });
  }

  /** Select the active video observation for an utterance/check when no source/track is named. */
  snapshotForUtterance(opts: {
    source?: string;
    track?: string;
    startMs: number;
    endMs: number;
    lookbackMs?: number;
    slots?: number;
  }): PerceptionSnapshot | undefined {
    if (opts.track !== undefined) return super.snapshotForUtterance(opts);
    this.validateSnapshotOptions(opts);
    const active = this.stream.videoTracks().filter((t) => opts.source === undefined || t.source === opts.source);
    const activeTracks = new Set(active.map((t) => t.track));
    const current = newestFrame(this.eligibleFrames(opts.endMs, (o) => activeTracks.has(o.track)));
    if (!current) return undefined;
    return super.snapshotForUtterance({ ...opts, source: current.source, track: current.track });
  }

  /** Convert a heard span to stream ms and its call-relative start offset. */
  utteranceWindow(
    heard: Pick<LiveHeard, 'track' | 'startSample' | 'endSample'>,
    span?: { startSample: number; endSample: number },
  ): { startMs: number; endMs: number; offsetMs: number } | undefined {
    const track = this.stream.tracks.get(heard.track);
    if (!track) return undefined;
    const startSample = span?.startSample ?? heard.startSample;
    const endSample = span?.endSample ?? heard.endSample;
    return {
      startMs: trackSampleMs(track, startSample),
      endMs: trackSampleMs(track, endSample),
      offsetMs: (startSample / track.sampleRate) * 1000,
    };
  }
}


/** Open a stream's observation window from an existing subscription to its fact record. */
export function* openLivePerception(
  stream: LivePerceptionStream,
  facts: Subscription<LiveFact, void>,
  opts: LivePerceptionOptions = {},
): Operation<LivePerception> {
  return yield* LivePerception.open(stream, facts, opts);
}
