/**
 * Playing a live track as it arrives.
 *
 * A track's samples reach a view in chunks, faster than they sound. Each chunk is scheduled to start exactly where
 * the one before ends, so the track sounds whole, and the position that has sounded so far is known at any moment
 * as a count of samples on the track. Silence between chunks that arrived late is no part of the track.
 *
 * Framework-free. The audio device is handed in, so a page gives it an `AudioContext` and a test a clock.
 *
 * @category UI
 */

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

export interface LivePlayback {
  /** Queue samples to sound directly after what is already queued. */
  play(samples: TrackSamples, sampleRate: number): void;
  /** The position on the track that has sounded so far, as a count of samples. */
  played(): number;
  /** Told each time the queue runs out: the last chunk has ended and nothing follows. Returns the detach. */
  onIdle(listener: () => void): () => void;
  /** Stop sounding at once and drop what is queued. The position stays where it had reached. */
  stop(): void;
  /** Stop, and let go of the audio device. */
  close(): void;
}

/** How far ahead of the clock a chunk is scheduled when nothing is sounding, so its start is never in the past. */
const LEAD_SECONDS = 0.03;

/** A chunk on the device's clock and on the track. */
interface Scheduled {
  source: PlaybackSource;
  at: number;
  seconds: number;
  startSample: number;
  rate: number;
}

/** Start playing on `context`. A page calls this from the gesture that asked for sound, where a browser lets an
 *  audio device start. */
export function livePlayback(context: PlaybackContext = new AudioContext() as unknown as PlaybackContext): LivePlayback {
  const queued = new Set<Scheduled>();
  const idle = new Set<() => void>();
  let next = 0;
  let reached = 0;
  void context.resume().catch(() => {});

  /** Where on the track a chunk has sounded up to, at `now`. */
  const soundedOf = (chunk: Scheduled, now: number): number =>
    chunk.startSample + Math.round(Math.min(Math.max(now - chunk.at, 0), chunk.seconds) * chunk.rate);

  const played = (): number => {
    const now = context.currentTime;
    for (const chunk of queued) if (chunk.at <= now) reached = soundedOf(chunk, now);
    return reached;
  };

  const drop = (): void => {
    played();
    const dropped = [...queued];
    queued.clear();
    next = 0;
    for (const chunk of dropped) {
      chunk.source.onended = null;
      chunk.source.stop();
    }
  };

  return {
    play({ startSample, pcm }, sampleRate) {
      const buffer = context.createBuffer(1, pcm.length, sampleRate);
      buffer.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);
      const source = context.createBufferSource();
      const chunk: Scheduled = {
        source,
        at: Math.max(next, context.currentTime + LEAD_SECONDS),
        seconds: pcm.length / sampleRate,
        startSample,
        rate: sampleRate,
      };
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        reached = chunk.startSample + pcm.length;
        queued.delete(chunk);
        if (queued.size === 0) for (const listener of [...idle]) listener();
      };
      next = chunk.at + chunk.seconds;
      queued.add(chunk);
      source.start(chunk.at);
    },
    played,
    onIdle(listener) {
      idle.add(listener);
      return () => idle.delete(listener);
    },
    stop: drop,
    close() {
      drop();
      void context.close().catch(() => {});
    },
  };
}
