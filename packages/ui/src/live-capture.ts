/**
 * A microphone captured for as long as its scope lives.
 *
 * Sound is handed on as it comes: float samples at the rate whoever hears them
 * hears at, a tenth of a second at a time. The resource ends when the caller's
 * scope ends, including when the device goes away under it.
 *
 * @category UI
 */
import { ensure, resource } from 'effection';
import type { Operation } from 'effection';
import { openMicrophone } from './microphone.js';

/** How much sound is handed on at a time. */
const PIECE_SECONDS = 0.1;

/** A capture under way. Muted, it records silence in place of what the microphone hears, from the moment its
 *  processor is told, and its pieces go on coming; unmuted, it hears again. */
export interface LiveCapture {
  mute(muted: boolean): void;
}

export interface LiveCaptureOpts {
  /** The worklet module, as dictation is given it. */
  workletUrl: string;
  /** The rate whoever hears this sound hears at. */
  sampleRate: number;
  /** A piece of sound, and how loud its loudest sample was, from 0 to 1. */
  onSound(samples: Float32Array, level: number): void;
  /** The device went away under the capture, which has ended. */
  onLost(error: Error): void;
}

/** Capture the microphone for the lifetime of the caller's scope. */
export function liveCapture(opts: LiveCaptureOpts): Operation<LiveCapture> {
  return resource(function* (provide) {
    const microphone = yield* openMicrophone({
      workletUrl: opts.workletUrl,
      sampleRate: opts.sampleRate,
      processor: 'lloyal-pcm-stream',
      processorOptions(sampleRate) {
        if (sampleRate !== opts.sampleRate) throw new Error(`This browser cannot capture at ${opts.sampleRate} samples a second.`);
        return { chunkFrames: Math.round(sampleRate * PIECE_SECONDS) };
      },
      onLost: opts.onLost,
    });
    const onMessage = ({ data }: MessageEvent<{ samples: Float32Array; level: number }>) => opts.onSound(data.samples, data.level);
    microphone.port.onmessage = onMessage;
    yield* ensure(() => { microphone.port.onmessage = null; });
    yield* provide({ mute: (muted) => microphone.port.postMessage({ muted }) });
  });
}
