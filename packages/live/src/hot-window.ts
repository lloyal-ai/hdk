/**
 * The bounded live observation window: recent gated frame groups and heard spans. The stream owns
 * source/track lifecycle and fact publication.
 */
import type { LiveFrames, LiveHeard } from '@lloyal-labs/binding';
import { copyDescriptor, frameGroupRefusal, isMs } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';

/** A track-local offset in milliseconds converted to the stream clock. */
export function trackStreamTime(startedAt: number, offsetMs: number): number {
  return startedAt + offsetMs;
}

/** A sample position on a live track, converted to the stream clock in milliseconds. */
export function trackSampleMs(track: { startedAt: number; sampleRate: number }, sample: number): number {
  return trackStreamTime(track.startedAt, (sample / track.sampleRate) * 1000);
}

/** Completed-observation order: end time first, arrival sequence, then start time. */
export function compareFrameObservations(a: FrameObservation, b: FrameObservation): number {
  return a.endMs - b.endMs || a.sequence - b.sequence || a.timeMs - b.timeMs;
}

/** The newest completed observation by the window's observation order. */
export function newestFrame(observations: Iterable<FrameObservation>): FrameObservation | undefined {
  let newest: FrameObservation | undefined;
  for (const observation of observations) {
    if (!newest || compareFrameObservations(observation, newest) >= 0) newest = observation;
  }
  return newest;
}

export function assertNonNegative(value: number, label: string, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${label}: ${name} must be a nonnegative finite number`);
}

export type FrameGroupInput = Omit<LiveFrames, 'type' | 'track'>;
export type HeardInput = Pick<LiveHeard, 'id' | 'text' | 'startSample' | 'endSample' | 'language'> & {
  sampleRate: number;
  /** Track clock origin in stream milliseconds. */
  startedAt: number;
};

export interface FrameObservation {
  id: string;
  /** Monotonic arrival order within the window. */
  sequence: number;
  source: string;
  /** Stream track generation that produced this observation (e.g. screen, screen-2). */
  track: string;
  /** First frame time on the stream clock, ms. */
  timeMs: number;
  /** Last frame time on the stream clock, ms. */
  endMs: number;
  timesMs: readonly number[];
  roots: readonly Attachment[];
  detail: Attachment;
  /** Changed pixels for the sent group; absent when the gate had no comparable baseline (first group or after a resize). */
  changedPixels?: number;
  /** Stream-clock time of the first frame in the group that passed the gate. */
  changedAtMs?: number;
}

export interface TranscriptObservation {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  language?: string;
}

export interface HotWindowOptions {
  /** Hot recent-observation ring capacity. */
  maxObservations?: number;
  maxTranscripts?: number;
  /** Every admitted frame group, including ones shifted out of the hot ring: recall/index handoff. */
  onObservation?(observation: FrameObservation): void | Promise<void>;
  /** Each admitted frame group that advanced its track's current observation. */
  onCurrentObservation?(observation: FrameObservation): void | Promise<void>;
  /** Every complete heard span, for scribe/index consumers. */
  onTranscript?(transcript: TranscriptObservation): void | Promise<void>;
  /** Called when an observation/transcript handoff callback throws or rejects; the window stays isolated either way. */
  onHandoffError?(error: unknown): void;
}

const copyObservation = (o: FrameObservation): FrameObservation => ({
  ...o,
  timesMs: [...o.timesMs],
  roots: o.roots.map(copyDescriptor),
  detail: copyDescriptor(o.detail),
});

/** Bounded recent-observation/transcript window over gated live frame groups and heard spans. */
export class HotWindow {
  private observations: FrameObservation[] = [];
  private readonly transcripts: TranscriptObservation[] = [];
  private readonly lastBySource = new Map<string, FrameObservation>();
  private readonly lastByTrack = new Map<string, FrameObservation>();
  private readonly observedThroughBySource = new Map<string, number>();
  private readonly observedThroughByTrack = new Map<string, number>();
  private nextObservation = 1;
  private nextTranscript = 1;
  readonly maxObservations: number;
  readonly maxTranscripts: number;
  protected readonly onObservation?: (observation: FrameObservation) => void | Promise<void>;
  protected readonly onCurrentObservation?: (observation: FrameObservation) => void | Promise<void>;
  protected readonly onTranscript?: (transcript: TranscriptObservation) => void | Promise<void>;
  private readonly onHandoffError?: (error: unknown) => void;

  constructor(opts: HotWindowOptions = {}) {
    const maxObservations = opts.maxObservations ?? 24;
    const maxTranscripts = opts.maxTranscripts ?? 64;
    if (!Number.isSafeInteger(maxObservations) || maxObservations < 0) throw new RangeError('HotWindow: maxObservations must be a nonnegative safe integer');
    if (!Number.isSafeInteger(maxTranscripts) || maxTranscripts < 0) throw new RangeError('HotWindow: maxTranscripts must be a nonnegative safe integer');
    this.maxObservations = maxObservations;
    this.maxTranscripts = maxTranscripts;
    this.onObservation = opts.onObservation;
    this.onCurrentObservation = opts.onCurrentObservation;
    this.onTranscript = opts.onTranscript;
    this.onHandoffError = opts.onHandoffError;
  }

  private static promiseLike(value: unknown): value is PromiseLike<unknown> {
    return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
  }

  private reportHandoffError(error: unknown): void {
    try {
      const reported = (this.onHandoffError as ((error: unknown) => unknown) | undefined)?.(error);
      if (HotWindow.promiseLike(reported)) void Promise.resolve(reported).catch(() => undefined);
    } catch { /* a broken error reporter cannot unwind the window either */ }
  }

  /** One guarded handoff boundary: a broken observer cannot unwind the stream or hide its failure. */
  protected handoff<T>(callback: ((value: T) => void) | undefined, value: T): void {
    try {
      const result = (callback as ((value: T) => unknown) | undefined)?.(value);
      if (HotWindow.promiseLike(result)) void Promise.resolve(result).catch((error) => this.reportHandoffError(error));
    } catch (error) {
      this.reportHandoffError(error);
    }
  }

  /** Record one gated video frame group (already validated/admitted at live ingress). */
  observeFrames(source: string, group: FrameGroupInput, startedAtMs = 0, track = source): FrameObservation {
    const refused = frameGroupRefusal(group.roots.length, group.times, group.changedAt);
    if (refused) throw new Error(`HotWindow.observeFrames: ${refused}`);
    const timesMs = group.times.map((t) => trackStreamTime(startedAtMs, t));
    if (!timesMs.every(isMs)) {
      throw new RangeError('HotWindow.observeFrames: translated frame times must be nonnegative safe integers');
    }
    const changedAtMs = group.changedAt !== undefined ? trackStreamTime(startedAtMs, group.changedAt) : undefined;
    if (changedAtMs !== undefined && !isMs(changedAtMs)) {
      throw new RangeError('HotWindow.observeFrames: translated changedAt must be a nonnegative safe integer');
    }
    const sequence = this.nextObservation++;
    const observation: FrameObservation = {
      id: `obs-${sequence}`,
      sequence,
      source,
      track,
      timeMs: timesMs[0],
      endMs: timesMs[timesMs.length - 1],
      timesMs,
      roots: group.roots.map(copyDescriptor),
      detail: copyDescriptor(group.detail),
      ...(group.changedPixels !== undefined ? { changedPixels: group.changedPixels } : {}),
      ...(changedAtMs !== undefined ? { changedAtMs } : {}),
    };
    this.observations.push(observation);
    while (this.observations.length > this.maxObservations) this.observations.shift();
    const prevSource = this.lastBySource.get(source);
    if (!prevSource || compareFrameObservations(observation, prevSource) >= 0) this.lastBySource.set(source, observation);
    const prevTrack = this.lastByTrack.get(track);
    const current = !prevTrack || compareFrameObservations(observation, prevTrack) >= 0;
    if (current) this.lastByTrack.set(track, observation);
    this.observedThroughBySource.set(source, Math.max(this.observedThroughBySource.get(source) ?? -Infinity, observation.endMs));
    this.observedThroughByTrack.set(track, Math.max(this.observedThroughByTrack.get(track) ?? -Infinity, observation.endMs));
    this.handoff(this.onObservation, copyObservation(observation));
    if (current) this.handoff(this.onCurrentObservation, copyObservation(observation));
    return copyObservation(observation);
  }

  /** Record one heard span on the reader track; samples convert to stream milliseconds. */
  observeHeard(input: HeardInput): TranscriptObservation {
    if (!Number.isFinite(input.sampleRate) || input.sampleRate <= 0
        || !Number.isFinite(input.startSample) || !Number.isFinite(input.endSample)
        || input.startSample < 0 || input.endSample < input.startSample) {
      throw new Error('HotWindow.observeHeard: need a finite positive sampleRate and startSample <= endSample');
    }
    const track = { startedAt: input.startedAt, sampleRate: input.sampleRate };
    const startMs = trackSampleMs(track, input.startSample);
    const endMs = trackSampleMs(track, input.endSample);
    const transcript: TranscriptObservation = {
      id: input.id || `heard-${this.nextTranscript++}`,
      text: input.text,
      startMs,
      endMs,
      ...(input.language ? { language: input.language } : {}),
    };
    this.transcripts.push(transcript);
    while (this.transcripts.length > this.maxTranscripts) this.transcripts.shift();
    const copy = { ...transcript };
    this.handoff(this.onTranscript, copy);
    return copy;
  }

  /** Bounded recent observations, oldest first. */
  recentObservations(): readonly FrameObservation[] {
    return this.observations.map(copyObservation);
  }

  recentTranscripts(): readonly TranscriptObservation[] {
    return this.transcripts.map((t) => ({ ...t }));
  }

  /** Remove an ended track's ring observations, fallback, and watermark state. */
  forgetTrack(track: string): void {
    const ended = this.lastByTrack.get(track);
    this.observations = this.observations.filter((o) => o.track !== track);
    this.lastByTrack.delete(track);
    this.observedThroughByTrack.delete(track);
    const sources = new Set<string>();
    if (ended) sources.add(ended.source);
    for (const last of this.lastBySource.values()) if (last.track === track) sources.add(last.source);
    for (const source of sources) {
      const remaining = [...this.lastByTrack.values()].filter((o) => o.source === source);
      const newest = newestFrame(remaining);
      if (newest) this.lastBySource.set(source, newest);
      else this.lastBySource.delete(source);
      const watermark = remaining.length > 0
        ? Math.max(...remaining.map((o) => this.observedThroughByTrack.get(o.track) ?? o.endMs))
        : -Infinity;
      if (Number.isFinite(watermark)) this.observedThroughBySource.set(source, watermark);
      else this.observedThroughBySource.delete(source);
    }
  }

  /** Last known frame for a source, or for one track generation when named. */
  current(source: string, track?: string): FrameObservation | undefined {
    const last = track === undefined ? this.lastBySource.get(source) : this.lastByTrack.get(track);
    return last ? copyObservation(last) : undefined;
  }

  observedThrough(source: string, track?: string): number {
    return (track === undefined ? this.observedThroughBySource.get(source) : this.observedThroughByTrack.get(track)) ?? -Infinity;
  }

}
