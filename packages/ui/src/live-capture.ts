/**
 * A microphone captured for as long as it is wanted.
 *
 * Where dictation makes one bounded recording, this hands sound on as it comes: float samples at the rate whoever
 * hears them hears at, a tenth of a second at a time, until the caller's signal aborts.
 *
 * @category UI
 */
import { openMicrophone } from './microphone.js';

/** How much sound is handed on at a time. */
const PIECE_SECONDS = 0.1;

/** A capture under way. Muted, it records silence in place of what the microphone hears, from the moment its
 *  processor is told, and its pieces go on coming; unmuted, it hears again. */
export interface LiveCapture {
  mute(muted: boolean): void;
}

/** Capture the microphone until `signal` aborts. Resolves once the microphone has opened; rejects, with nothing left
 *  open, when the microphone is refused, the browser will not capture at the rate asked for, or `signal` aborts
 *  before it opens. Whenever `signal` aborts, the microphone is let go, the moment it opens included, and nothing
 *  more is handed on. */
export async function liveCapture(opts: {
  /** The worklet module, as dictation is given it. */
  workletUrl: string;
  /** Aborting it ends the capture and lets the microphone go. */
  signal: AbortSignal;
  /** The rate whoever hears this sound hears at. */
  sampleRate: number;
  /** A piece of sound, and how loud its loudest sample was, from 0 to 1. */
  onSound(samples: Float32Array, level: number): void;
  /** The device went away under the capture, which has ended. */
  onLost(error: Error): void;
}): Promise<LiveCapture> {
  const microphone = await openMicrophone({
    workletUrl: opts.workletUrl,
    signal: opts.signal,
    sampleRate: opts.sampleRate,
    processor: 'lloyal-pcm-stream',
    processorOptions(sampleRate) {
      if (sampleRate !== opts.sampleRate) throw new Error(`This browser cannot capture at ${opts.sampleRate} samples a second.`);
      return { chunkFrames: Math.round(sampleRate * PIECE_SECONDS) };
    },
    onLost: opts.onLost,
  });
  microphone.port.onmessage = ({ data }: MessageEvent<{ samples: Float32Array; level: number }>) => opts.onSound(data.samples, data.level);
  return { mute: (muted) => microphone.port.postMessage({ muted }) };
}
