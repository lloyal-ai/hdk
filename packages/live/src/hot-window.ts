/**
 * The bounded live observation window: recent gated frame groups and heard spans, plus utterance-window
 * snapshot projection. The stream owns source/track lifecycle and fact publication.
 */
import type { LiveFrames, LiveHeard } from '@lloyal-labs/binding';
import { attachmentId, timelineRefusal } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';

/** A track-local offset in milliseconds converted to the stream clock. */
export function trackStreamTime(startedAt: number, offsetMs: number): number {
  return startedAt + offsetMs;
}

/** A sample position on a live track, converted to the stream clock in milliseconds. */
export function trackSampleMs(track: { startedAt: number; sampleRate: number }, sample: number): number {
  return trackStreamTime(track.startedAt, (sample / track.sampleRate) * 1000);
}

export type FrameGroupInput = Omit<LiveFrames, 'type' | 'track'>;
export type HeardInput = Pick<LiveHeard, 'id' | 'text' | 'startSample' | 'endSample' | 'language'> & {
  sampleRate: number;
  /** Track clock origin in stream milliseconds. */
  startedAt: number;
};

export interface FrameObservation {
  id: string;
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
  changedPixels?: number;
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

export interface HotWindowOptions {
  /** Hot recent-observation ring capacity. */
  maxObservations?: number;
  maxTranscripts?: number;
  lookbackMs?: number;
  slots?: number;
}

const copyObservation = (o: FrameObservation): FrameObservation => ({
  ...o,
  timesMs: [...o.timesMs],
  roots: [...o.roots],
});

/** Bounded recent-observation/transcript window over gated live frame groups and heard spans. */
export class HotWindow {
  private readonly observations: FrameObservation[] = [];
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

  constructor(opts: HotWindowOptions & { onObservation?: (observation: FrameObservation) => void; onTranscript?: (transcript: TranscriptObservation) => void } = {}) {
    this.maxObservations = opts.maxObservations ?? 24;
    this.maxTranscripts = opts.maxTranscripts ?? 64;
    this.defaultLookbackMs = opts.lookbackMs ?? 2_000;
    this.defaultSlots = opts.slots ?? 6;
    this.onObservation = opts.onObservation;
    this.onTranscript = opts.onTranscript;
  }

  /** Record one gated video frame group (already validated/admitted at live ingress). */
  observeFrames(source: string, group: FrameGroupInput, startedAtMs = 0, track = source): FrameObservation {
    if (group.roots.length === 0 || group.times.length !== group.roots.length) {
      throw new Error('HotWindow.observeFrames: one time per root (and at least one)');
    }
    const refused = timelineRefusal([...group.times]);
    if (refused) throw new Error(`HotWindow.observeFrames: ${refused}`);
    const timesMs = group.times.map((t) => trackStreamTime(startedAtMs, t));
    const observation: FrameObservation = {
      id: `obs-${this.nextObservation++}`,
      source,
      track,
      timeMs: timesMs[0],
      endMs: timesMs[timesMs.length - 1],
      timesMs,
      roots: [...group.roots],
      detail: group.detail,
      ...(group.changedPixels !== undefined ? { changedPixels: group.changedPixels } : {}),
    };
    this.observations.push(observation);
    while (this.observations.length > this.maxObservations) this.observations.shift();
    this.lastBySource.set(source, observation);
    this.lastByTrack.set(track, observation);
    this.observedThroughBySource.set(source, Math.max(this.observedThroughBySource.get(source) ?? -Infinity, observation.endMs));
    this.observedThroughByTrack.set(track, Math.max(this.observedThroughByTrack.get(track) ?? -Infinity, observation.endMs));
    const copy = copyObservation(observation);
    this.onObservation?.(copy);
    return copy;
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
    this.onTranscript?.(copy);
    return copy;
  }

  /** Bounded recent observations, oldest first (for the hot snapshot/coverage path). */
  recentObservations(): readonly FrameObservation[] {
    return this.observations.map(copyObservation);
  }

  recentTranscripts(): readonly TranscriptObservation[] {
    return this.transcripts.map((t) => ({ ...t }));
  }

  /** Last known frame for a source, or for one track generation when named. */
  current(source: string, track?: string): FrameObservation | undefined {
    const last = track === undefined ? this.lastBySource.get(source) : this.lastByTrack.get(track);
    return last ? copyObservation(last) : undefined;
  }

  observedThrough(source: string, track?: string): number {
    return (track === undefined ? this.observedThroughBySource.get(source) : this.observedThroughByTrack.get(track)) ?? -Infinity;
  }

  /**
   * Select a bounded turn snapshot from the utterance window. The utterance span and lookback use stream ms;
   * still screens fall back to the last known frame at or before `endMs`. Never waits for a fresh frame.
   */
  snapshotForUtterance(opts: {
    source?: string;
    track?: string;
    startMs: number;
    endMs: number;
    lookbackMs?: number;
    slots?: number;
  }): PerceptionSnapshot | undefined {
    const lookbackMs = opts.lookbackMs ?? this.defaultLookbackMs;
    const slots = opts.slots ?? this.defaultSlots;
    if (!Number.isInteger(slots) || slots < 1) throw new Error('HotWindow.snapshotForUtterance: slots must be a positive integer');
    const window = { startMs: opts.startMs - lookbackMs, endMs: opts.endMs };
    const source = opts.source;
    const track = opts.track;
    const belongs = (o: FrameObservation): boolean =>
      (source === undefined || o.source === source)
      && (track === undefined || o.track === track);
    const inWindow = this.observations.filter((o) => belongs(o)
      && o.timeMs <= window.endMs && o.endMs >= window.startMs);
    const inRing = this.observations.filter((o) => belongs(o) && o.timeMs <= window.endMs).at(-1);
    const retained = track !== undefined ? this.lastByTrack.get(track)
      : source !== undefined ? this.lastBySource.get(source)
      : undefined;
    const current = inRing ?? (retained && retained.timeMs <= window.endMs && belongs(retained) ? retained : undefined);
    const chosen = [...inWindow];
    if (current && !chosen.some((o) => o.id === current.id)) chosen.push(current);
    chosen.sort((a, b) => a.timeMs - b.timeMs);
    const selected = chosen.slice(-slots).map(copyObservation);
    const transcripts = this.transcripts
      .filter((t) => t.startMs <= window.endMs && t.endMs >= window.startMs)
      .map((t) => ({ ...t }));
    const moments: MomentView[] = selected.map((o) => ({
      id: `moment-${o.id}`,
      source: o.source,
      t0: o.timeMs,
      t1: o.endMs,
      frameIds: [o.id],
      detailIds: [attachmentId(o.detail)],
      transcripts: transcripts.filter((t) => t.startMs <= Math.max(window.endMs, o.endMs) && t.endMs >= window.startMs),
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
}
