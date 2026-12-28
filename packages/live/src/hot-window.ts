/**
 * The bounded live observation window: recent gated frame groups and heard spans, plus utterance-window
 * snapshot projection. The stream owns source/track lifecycle and fact publication.
 */
import type { LiveFrames, LiveHeard } from '@lloyal-labs/binding';
import { attachmentId, copyDescriptor, frameGroupRefusal, isMs } from '@lloyal-labs/media';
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
export function compareFrameObservations(
  a: Pick<FrameObservation, 'endMs' | 'sequence' | 'timeMs'>,
  b: Pick<FrameObservation, 'endMs' | 'sequence' | 'timeMs'>,
): number {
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

export function assertLookback(lookbackMs: number, label: string): void {
  assertNonNegative(lookbackMs, label, 'lookbackMs');
}

export function assertSlots(slots: number, label: string): void {
  if (!Number.isSafeInteger(slots) || slots < 1) throw new RangeError(`${label}: slots must be a positive safe integer`);
}

export function assertBoundMs(value: number, label: string): void {
  assertNonNegative(value, label, 'stream time');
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

export interface MomentView {
  id: string;
  source: string;
  t0: number;
  t1: number;
  frameIds: readonly string[];
  /** Model-facing 12-hex detail ids; the full descriptor stays on the observation. */
  detailIds: readonly string[];
  transcripts: readonly TranscriptObservation[];
}

export interface PerceptionSnapshot {
  source: string;
  window: { startMs: number; endMs: number };
  observations: readonly FrameObservation[];
  transcripts: readonly TranscriptObservation[];
  moments: readonly MomentView[];
  current?: FrameObservation;
}

export interface SnapshotOptions {
  source?: string;
  track?: string;
  startMs: number;
  endMs: number;
  lookbackMs?: number;
  slots?: number;
}

export interface HotWindowOptions {
  /** Hot recent-observation ring capacity. */
  maxObservations?: number;
  maxTranscripts?: number;
  lookbackMs?: number;
  slots?: number;
  /** Called when an observation/transcript handoff callback throws or rejects; the window stays isolated either way. */
  onHandoffError?(error: unknown): void;
}

/** Inclusive overlap of two time spans. */
export function spansOverlap(a0: number, a1: number, b0: number, b1: number): boolean {
  return a0 <= b1 && a1 >= b0;
}

const copyObservation = (o: FrameObservation): FrameObservation => ({
  ...o,
  timesMs: [...o.timesMs],
  roots: o.roots.map(copyDescriptor),
  detail: copyDescriptor(o.detail),
});

/** Copy a snapshot window at an exposure boundary. */
export function copySnapshotWindow(window: PerceptionSnapshot['window']): PerceptionSnapshot['window'] {
  return { ...window };
}

/** Copy a snapshot at an exposure boundary so one consumer cannot mutate another's view. */
export function copySnapshot(snapshot: PerceptionSnapshot): PerceptionSnapshot {
  return {
    source: snapshot.source,
    window: copySnapshotWindow(snapshot.window),
    observations: snapshot.observations.map(copyObservation),
    transcripts: snapshot.transcripts.map((transcript) => ({ ...transcript })),
    moments: snapshot.moments.map((moment) => ({
      id: moment.id,
      source: moment.source,
      t0: moment.t0,
      t1: moment.t1,
      frameIds: [...moment.frameIds],
      detailIds: [...moment.detailIds],
      transcripts: moment.transcripts.map((transcript) => ({ ...transcript })),
    })),
    ...(snapshot.current ? { current: copyObservation(snapshot.current) } : {}),
  };
}

/** Transcripts wholly inside one stream-time window. */
export function transcriptsIn(transcripts: readonly TranscriptObservation[], window: PerceptionSnapshot['window']): TranscriptObservation[] {
  return transcripts
    .filter((t) => t.endMs <= window.endMs && spansOverlap(t.startMs, t.endMs, window.startMs, window.endMs))
    .map((t) => ({ ...t }));
}

/** Build one snapshot from selected observations with one moment/snapshot assembly rule. */
export function snapshotFromObservations(
  source: string | undefined,
  selected: readonly FrameObservation[],
  current: FrameObservation | undefined,
  transcripts: readonly TranscriptObservation[],
  window: PerceptionSnapshot['window'],
): PerceptionSnapshot {
  const moments: MomentView[] = selected.map((o) => ({
    id: `moment-${o.id}`,
    source: o.source,
    t0: o.timeMs,
    t1: o.endMs,
    frameIds: [o.id],
    detailIds: [attachmentId(o.detail)],
    transcripts: transcripts.filter((t) => spansOverlap(t.startMs, t.endMs, o.timeMs, o.endMs)),
  }));
  return {
    source: source ?? current?.source ?? selected[0]?.source ?? '',
    window,
    observations: selected,
    transcripts,
    moments,
    ...(current ? { current: copyObservation(current) } : {}),
  };
}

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
  readonly defaultLookbackMs: number;
  readonly defaultSlots: number;
  protected readonly onObservation?: (observation: FrameObservation) => void;
  protected readonly onTranscript?: (transcript: TranscriptObservation) => void;
  private readonly onHandoffError?: (error: unknown) => void;

  constructor(opts: HotWindowOptions & { onObservation?: (observation: FrameObservation) => void; onTranscript?: (transcript: TranscriptObservation) => void } = {}) {
    const maxObservations = opts.maxObservations ?? 24;
    const maxTranscripts = opts.maxTranscripts ?? 64;
    const defaultLookbackMs = opts.lookbackMs ?? 2_000;
    const defaultSlots = opts.slots ?? 6;
    if (!Number.isSafeInteger(maxObservations) || maxObservations < 0) throw new RangeError('HotWindow: maxObservations must be a nonnegative safe integer');
    if (!Number.isSafeInteger(maxTranscripts) || maxTranscripts < 0) throw new RangeError('HotWindow: maxTranscripts must be a nonnegative safe integer');
    assertLookback(defaultLookbackMs, 'HotWindow');
    assertSlots(defaultSlots, 'HotWindow');
    this.maxObservations = maxObservations;
    this.maxTranscripts = maxTranscripts;
    this.defaultLookbackMs = defaultLookbackMs;
    this.defaultSlots = defaultSlots;
    this.onObservation = opts.onObservation;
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
    if (!prevTrack || compareFrameObservations(observation, prevTrack) >= 0) this.lastByTrack.set(track, observation);
    this.observedThroughBySource.set(source, Math.max(this.observedThroughBySource.get(source) ?? -Infinity, observation.endMs));
    this.observedThroughByTrack.set(track, Math.max(this.observedThroughByTrack.get(track) ?? -Infinity, observation.endMs));
    this.handoff(this.onObservation, copyObservation(observation));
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

  /** Bounded recent observations, oldest first (for the hot snapshot/coverage path). */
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

  /** Newest eligible frames at or before a cutoff, competing ring entries with retained fallbacks. */
  protected eligibleFrames(endMs: number, accept?: (observation: FrameObservation) => boolean): FrameObservation[] {
    const eligible = new Map<string, FrameObservation>();
    for (const o of [...this.observations, ...this.lastByTrack.values(), ...this.lastBySource.values()]) {
      if (o.endMs <= endMs && (!accept || accept(o))) eligible.set(o.id, o);
    }
    return [...eligible.values()];
  }

  /** Last known frame for a source, or for one track generation when named. */
  current(source: string, track?: string): FrameObservation | undefined {
    const last = track === undefined ? this.lastBySource.get(source) : this.lastByTrack.get(track);
    return last ? copyObservation(last) : undefined;
  }

  observedThrough(source: string, track?: string): number {
    return (track === undefined ? this.observedThroughBySource.get(source) : this.observedThroughByTrack.get(track)) ?? -Infinity;
  }

  /** Retained eligible observations for one source/track at or before a cutoff, including fallbacks. */
  observationsThrough(endMs: number, source?: string, track?: string): FrameObservation[] {
    return this.eligibleFrames(endMs, (o) =>
      (source === undefined || o.source === source) && (track === undefined || o.track === track))
      .map(copyObservation);
  }

  protected validateSnapshotOptions(opts: {
    startMs: number;
    endMs: number;
    lookbackMs?: number;
    slots?: number;
  }): void {
    const lookbackMs = opts.lookbackMs ?? this.defaultLookbackMs;
    const slots = opts.slots ?? this.defaultSlots;
    assertLookback(lookbackMs, 'HotWindow.snapshotForUtterance');
    assertBoundMs(opts.startMs, 'HotWindow.snapshotForUtterance');
    assertBoundMs(opts.endMs, 'HotWindow.snapshotForUtterance');
    if (opts.startMs > opts.endMs) {
      throw new RangeError('HotWindow.snapshotForUtterance: need finite startMs <= endMs');
    }
    assertSlots(slots, 'HotWindow.snapshotForUtterance');
  }

  /** Select a bounded turn snapshot from the utterance window. The utterance span and lookback use stream ms;
   *  still screens fall back to the last known frame at or before `endMs`. Never waits for a fresh frame. */
  snapshotForUtterance(opts: SnapshotOptions): PerceptionSnapshot | undefined {
    this.validateSnapshotOptions(opts);
    const lookbackMs = opts.lookbackMs ?? this.defaultLookbackMs;
    const slots = opts.slots ?? this.defaultSlots;
    const window = { startMs: opts.startMs - lookbackMs, endMs: opts.endMs };
    const source = opts.source;
    const track = opts.track;
    const belongs = (o: FrameObservation): boolean =>
      (source === undefined || o.source === source)
      && (track === undefined || o.track === track);
    const inWindow = this.observations.filter((o) => belongs(o)
      && o.endMs <= window.endMs && o.endMs >= window.startMs);
    const current = newestFrame(this.eligibleFrames(window.endMs, belongs));
    const chosen = [...inWindow];
    if (current && !chosen.some((o) => o.id === current.id)) chosen.push(current);
    chosen.sort(compareFrameObservations);
    const selected = chosen.slice(-slots).map(copyObservation);
    const transcripts = transcriptsIn(this.transcripts, window);
    return snapshotFromObservations(source, selected, current, transcripts, window);
  }
}
