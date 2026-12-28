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
import type { FrameGroupInput, FrameObservation, HeardInput, HotWindowOptions, PerceptionSnapshot, SnapshotOptions, TranscriptObservation } from './hot-window';
import { VisualEvidence } from './evidence';
import type { ResolvedEvaluation } from './evidence';
import { copyAdmission, copySuppressed, createAdmissionPolicy, DEFAULT_ADMISSION_POLICY } from './admission';
import type {
  AdmissionDecision,
  AdmissionEvent,
  AdmissionPolicy,
  AdmissionPolicyState,
  DeferredAdmission,
  PerceptionAdmission,
  SnapshotAdmission,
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
  snapshotForUtterance(opts: SnapshotOptions): PerceptionSnapshot | undefined;
  utteranceWindow(
    heard: Pick<LiveHeard, 'track' | 'startSample' | 'endSample'>,
    span?: { startSample: number; endSample: number },
  ): { startMs: number; endMs: number; offsetMs: number } | undefined;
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
  };
}

export interface LivePerceptionOptions extends HotWindowOptions {
  /** Every admitted frame group, including ones shifted out of the hot ring: recall/index handoff. */
  onObservation?(observation: FrameObservation): void;
  /** Every complete heard span, for scribe/index consumers. */
  onTranscript?(transcript: TranscriptObservation): void;
  /** Stream/session admission policy; defaults to change-triggered admission with a 2s cooldown. */
  admissionPolicy?: AdmissionPolicy;
  /** Every selected or suppressed admission, including automatic change requests. */
  onAdmission?(event: AdmissionEvent): void | Promise<void>;
  /** Every resolved change evaluation, with its selection provenance. */
  onEvaluation?(evaluation: ResolvedEvaluation): void | Promise<void>;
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
  private readonly onEvaluation?: (evaluation: ResolvedEvaluation) => void;
  readonly evidence: VisualEvidence;
  private readonly timerWake = createQueue<void, void>();
  private readonly timers = new Map<string, DeferredTimer>();
  private started = false;

  private constructor(stream: LivePerceptionStream, opts: LivePerceptionOptions) {
    super(opts);
    this.stream = stream;
    this.onAdmission = opts.onAdmission;
    this.onEvaluation = opts.onEvaluation;
    this.evidence = new VisualEvidence(this, {
      onEvaluation: (evaluation) => { this.handoff(this.onEvaluation, evaluation); },
    });
    this.admission = createAdmissionPolicy(opts.admissionPolicy ?? DEFAULT_ADMISSION_POLICY, (options) => this.snapshotForUtterance(options));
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
        ...(fact.changedAt !== undefined ? { changedAt: fact.changedAt } : {}),
      };
      const observation = this.observeFrames(source, group, track?.startedAt ?? 0, fact.track);
      this.emitDecision(this.admission.observeObservation(observation));
    } else if (fact.type === 'end') {
      this.forgetTrack(fact.track);
      const hadTimer = this.timers.delete(fact.track);
      this.admission.onTrackEnd(fact.track);
      if (this.started && hadTimer) this.timerWake.add();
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

  override forgetTrack(track: string): void {
    this.evidence.forgetTrack(track);
    super.forgetTrack(track);
  }

  private activeVideoFrame(endMs: number, source?: string): FrameObservation | undefined {
    const active = this.stream.videoTracks().filter((track) => source === undefined || track.source === source);
    const activeTracks = new Set(active.map((track) => track.track));
    return newestFrame(this.eligibleFrames(endMs, (observation) => activeTracks.has(observation.track)));
  }

  private explicitTarget(endMs: number, input: { source?: string; track?: string }): { source?: string; track?: string } {
    if (input.track !== undefined) {
      const trackSource = this.stream.tracks.get(input.track)?.source;
      if (trackSource !== undefined && (input.source === undefined || input.source === trackSource)) {
        return { source: trackSource, track: input.track };
      }
      return { ...(input.source !== undefined ? { source: input.source } : {}), track: input.track };
    }
    const source = input.source ?? this.activeVideoFrame(endMs)?.source;
    return source !== undefined ? { source } : {};
  }

  /** Harness-formed utterance boundary: select a causal snapshot through the admission policy. */
  requestUtterance(input: UtteranceAdmissionInput): SnapshotAdmission | undefined {
    const decision = this.admission.requestUtterance({ ...input, ...this.explicitTarget(input.endMs, input) });
    this.emitDecision(decision);
    return decision.kind === 'request' && decision.request.kind === 'snapshot' ? copyAdmission(decision.request) : undefined;
  }

  /** Explicit named/manual trigger at a caller-supplied causal stream timestamp. */
  requestWatch(input: WatchAdmissionInput): SnapshotAdmission | undefined {
    const decision = this.admission.requestWatch({ ...input, ...this.explicitTarget(input.atMs, input) });
    this.emitDecision(decision);
    return decision.kind === 'request' && decision.request.kind === 'snapshot' ? copyAdmission(decision.request) : undefined;
  }

  private emitDecision(decision: AdmissionDecision): void {
    if (decision.kind === 'none') return;
    if (decision.kind === 'deferred') {
      // Debounce measures arrival quiet; the trigger's atMs stays the pending observation's stream end.
      this.timers.set(decision.track, { token: decision.token, dueAt: Date.now() + decision.delayMs });
      if (this.started) this.timerWake.add();
      return;
    }
    if (decision.kind === 'suppressed') {
      this.handoff(this.onAdmission, { type: 'suppressed', decision: copySuppressed(decision.decision) });
      return;
    }
    this.handoff(this.onAdmission, { type: 'request', request: copyAdmission(decision.request), automatic: decision.automatic });
  }

  /** Select the active video observation for an utterance/check when no source/track is named. */
  snapshotForUtterance(opts: SnapshotOptions): PerceptionSnapshot | undefined {
    if (opts.track !== undefined) return super.snapshotForUtterance(opts);
    this.validateSnapshotOptions(opts);
    const current = this.activeVideoFrame(opts.endMs, opts.source);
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
