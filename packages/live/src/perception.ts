/**
 * A live stream's observation window: recent gated frame groups and heard spans, the utterance-window
 * snapshot, and the stream-owned video-track view. The stream owns track lifecycle and fact publication;
 * this only keeps the ephemeral window and projects snapshots.
 *
 * @category Live
 */
import { each, spawn } from 'effection';
import type { Operation, Subscription } from 'effection';
import type { LiveHeard } from '@lloyal-labs/binding';
import type { LiveFact, LiveStream } from './stream';
import { HotWindow, compareFrameObservations, newestFrame, trackSampleMs } from './hot-window';
import type { FrameGroupInput, FrameObservation, HeardInput, HotWindowOptions, PerceptionSnapshot, TranscriptObservation } from './hot-window';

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
}

/** A stream's observation window, bound to that stream's own fact and video-track boundary. */
export class LivePerception extends HotWindow {
  private readonly stream: LivePerceptionStream;

  private constructor(stream: LivePerceptionStream, opts: LivePerceptionOptions) {
    super(opts);
    this.stream = stream;
  }

  static create(stream: LivePerceptionStream, opts: LivePerceptionOptions = {}): LivePerception {
    return new LivePerception(stream, opts);
  }

  /** Observe every frame/heard fact from a subscription to the stream's record. */
  static *open(stream: LivePerceptionStream, facts: Subscription<LiveFact, void>, opts: LivePerceptionOptions = {}): Operation<LivePerception> {
    const perception = LivePerception.create(stream, opts);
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
      this.observeFrames(source, group, track?.startedAt ?? 0, fact.track);
    } else if (fact.type === 'end') {
      this.forgetTrack(fact.track);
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
