/**
 * Playing a live stream's tracks as they arrive.
 *
 * A track's samples reach a view in chunks, faster than they sound. Each chunk is scheduled to start exactly where
 * the one before it on the same track ends, so the track sounds whole, and the position that has sounded so far is
 * known at any moment as a count of samples on that track. Each track keeps its own place on the one audio device,
 * so two tracks sound together. Silence between chunks that arrived late is no part of the track.
 *
 * Framework-free. The audio device is handed in, so a page gives it an `AudioContext` and a test a clock.
 *
 * @category UI
 */
import type { LiveViewEvent } from '@lloyal-labs/binding';

/** One scheduled sound, as far as playback uses one. */
interface PlaybackSource {
  buffer: unknown;
  onended: (() => void) | null;
  connect(destination: unknown): void;
  start(when: number): void;
  stop(): void;
}

/** The part of an `AudioContext` playback uses. */
export interface PlaybackContext {
  readonly currentTime: number;
  readonly destination: unknown;
  readonly sampleRate?: number;
  readonly baseLatency?: number;
  readonly outputLatency?: number;
  createBuffer(channels: number, length: number, sampleRate: number): { copyToChannel(source: Float32Array<ArrayBuffer>, channel: number): void };
  createBufferSource(): PlaybackSource;
  resume(): Promise<unknown>;
  close(): Promise<unknown>;
}

/** A run of a track's samples: where it sits on the track, as a count of samples, and the samples. */
export interface TrackSamples {
  startSample: number;
  pcm: Float32Array;
}

/** A chunk given to the audio device, as the view reports it. */
export type ScheduledChunk = Extract<LiveViewEvent, { kind: 'scheduled' }> & { audioTime: number };

/** What a hush dropped on a track, as the view reports it. */
export type DroppedChunk = Extract<LiveViewEvent, { kind: 'dropped' }> & { audioTime: number };

export interface LivePlayback {
  /** Queue samples of a track to sound directly after what is already queued on that track. */
  play(track: string, samples: TrackSamples, sampleRate: number): void;
  /** The position on a track that has sounded so far, as a count of its samples. */
  played(track: string): number;
  /** Whether anything it was given has yet to sound, on any track. */
  sounding(): boolean;
  /** How loud a track is sounding at this moment, from 0 to 1: the loudest of its samples sounding then, as a
   *  microphone's level is the loudest of what it heard. A track with nothing sounding is 0. */
  level(track: string): number;
  /** Told as each chunk of a track ends, with how far that track has sounded. Returns the detach. */
  onPlayed(listener: (track: string, sample: number) => void): () => void;
  /** Told each time nothing is left queued on any track: the last chunk has ended and nothing follows. Returns the
   *  detach. */
  onIdle(listener: () => void): () => void;
  /** Told each chunk given to the device. Returns the detach. */
  onScheduled(listener: (chunk: ScheduledChunk) => void): () => void;
  /** Told when a stop drops queued chunks on a track. Returns the detach. */
  onDropped(listener: (chunk: DroppedChunk) => void): () => void;
  /** The audio device's rate and latencies, as the browser states them. */
  readonly device: { sampleRate?: number; baseLatency?: number; outputLatency?: number };
  /** Stop sounding at once and drop what is queued: on one track, or on every track. Each position stays where it
   *  had reached. */
  stop(track?: string): void;
  /** Stop, and let go of the audio device. */
  close(): void;
}

/** How far ahead of the clock a chunk is scheduled when its track has gone quiet, so its start is never in the past. */
const LEAD_SECONDS = 0.03;

/** How finely a chunk's loudness is kept, in seconds: fine enough to follow a voice from one syllable to the next. */
const SLICE_SECONDS = 0.02;

/** A chunk on the device's clock and on its track, with the loudest of its samples in each slice of it. */
interface Scheduled {
  source: PlaybackSource;
  at: number;
  seconds: number;
  samples: number;
  startSample: number;
  rate: number;
  peaks: Float32Array;
}

/** How many samples a slice holds at `rate`. */
const sliceOf = (rate: number): number => Math.max(1, Math.round(SLICE_SECONDS * rate));

/** The loudest sample in each slice of `pcm`, below zero or above it. */
function peaksOf(pcm: Float32Array, rate: number): Float32Array {
  const width = sliceOf(rate);
  const peaks = new Float32Array(Math.ceil(pcm.length / width));
  pcm.forEach((sample, i) => {
    const slice = Math.floor(i / width);
    peaks[slice] = Math.max(peaks[slice]!, Math.abs(sample));
  });
  return peaks;
}

/** One track's place on the device: what is queued on it, where the next chunk starts, and how far it has sounded. */
interface Lane {
  readonly queued: Set<Scheduled>;
  next: number;
  reached: number;
}

/** Start playing on `context`. A page calls this from the gesture that asked for sound, where a browser lets an
 *  audio device start. */
export function livePlayback(context: PlaybackContext = new AudioContext() as unknown as PlaybackContext): LivePlayback {
  const lanes = new Map<string, Lane>();
  const idle = new Set<() => void>();
  const heard = new Set<(track: string, sample: number) => void>();
  const scheduled = new Set<(chunk: ScheduledChunk) => void>();
  const droppedListeners = new Set<(chunk: DroppedChunk) => void>();
  void context.resume().catch(() => {});

  const laneOf = (track: string): Lane => lanes.get(track) ?? lanes.set(track, { queued: new Set(), next: 0, reached: 0 }).get(track)!;
  const queuedSeconds = (lane: Lane): number => [...lane.queued].reduce((sum, chunk) => sum + chunk.samples / chunk.rate, 0);

  /** Where on its track a chunk has sounded up to, at `now`. */
  const soundedOf = (chunk: Scheduled, now: number): number =>
    chunk.startSample + Math.round(Math.min(Math.max(now - chunk.at, 0), chunk.seconds) * chunk.rate);

  const played = (lane: Lane): number => {
    const now = context.currentTime;
    for (const chunk of lane.queued) if (chunk.at <= now) lane.reached = soundedOf(chunk, now);
    return lane.reached;
  };

  const drop = (track: string, lane: Lane, notify: boolean): void => {
    const playedTo = played(lane);
    const dropped = [...lane.queued];
    const audioTime = context.currentTime;
    const ahead = queuedSeconds(lane);
    lane.queued.clear();
    lane.next = 0;
    for (const chunk of dropped) {
      chunk.source.onended = null;
      chunk.source.stop();
    }
    if (notify && dropped.length > 0) {
      const samples = dropped.reduce((sum, chunk) => sum + chunk.samples, 0);
      for (const listener of [...droppedListeners]) listener({ kind: 'dropped', track, playedTo, samples, queuedAhead: ahead, audioTime });
    }
  };

  const quiet = (): boolean => [...lanes.values()].every((lane) => lane.queued.size === 0);

  return {
    play(track, { startSample, pcm }, sampleRate) {
      const lane = laneOf(track);
      const buffer = context.createBuffer(1, pcm.length, sampleRate);
      buffer.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);
      const source = context.createBufferSource();
      const chunk: Scheduled = {
        source,
        // Directly after what is queued while that is still ahead of the clock; the lead only for a track that has
        // gone quiet, so a chunk that arrives just in time is never pushed back by it.
        at: lane.next > context.currentTime ? lane.next : context.currentTime + LEAD_SECONDS,
        seconds: pcm.length / sampleRate,
        samples: pcm.length,
        startSample,
        rate: sampleRate,
        peaks: peaksOf(pcm, sampleRate),
      };
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        lane.reached = chunk.startSample + pcm.length;
        lane.queued.delete(chunk);
        for (const listener of [...heard]) listener(track, lane.reached);
        if (quiet()) for (const listener of [...idle]) listener();
      };
      lane.next = chunk.at + chunk.seconds;
      lane.queued.add(chunk);
      source.start(chunk.at);
      const audioTime = context.currentTime;
      const ahead = queuedSeconds(lane);
      for (const listener of [...scheduled]) listener({ kind: 'scheduled', track, startSample, samples: pcm.length, startsIn: Math.max(0, chunk.at - audioTime), queuedAhead: ahead, audioTime });
    },
    played: (track) => {
      const lane = lanes.get(track);
      return lane ? played(lane) : 0;
    },
    sounding: () => !quiet(),
    level(track) {
      const lane = lanes.get(track);
      if (!lane) return 0;
      const now = context.currentTime;
      for (const chunk of lane.queued) {
        if (chunk.at <= now && now < chunk.at + chunk.seconds) {
          return Math.min(1, chunk.peaks[Math.floor(((now - chunk.at) * chunk.rate) / sliceOf(chunk.rate))] ?? 0);
        }
      }
      return 0;
    },
    onPlayed(listener) {
      heard.add(listener);
      return () => heard.delete(listener);
    },
    onIdle(listener) {
      idle.add(listener);
      return () => idle.delete(listener);
    },
    onScheduled(listener) {
      scheduled.add(listener);
      return () => scheduled.delete(listener);
    },
    onDropped(listener) {
      droppedListeners.add(listener);
      return () => droppedListeners.delete(listener);
    },
    device: {
      ...(context.sampleRate !== undefined ? { sampleRate: context.sampleRate } : {}),
      ...(context.baseLatency !== undefined ? { baseLatency: context.baseLatency } : {}),
      ...(context.outputLatency !== undefined ? { outputLatency: context.outputLatency } : {}),
    },
    stop(track) {
      for (const [name, lane] of lanes) if (track === undefined || name === track) drop(name, lane, true);
    },
    close() {
      for (const [name, lane] of lanes) drop(name, lane, false);
      void context.close().catch(() => {});
    },
  };
}
