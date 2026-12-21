import { audioAdmission } from '@lloyal-labs/media';
import type { AudioAdmission } from '@lloyal-labs/media';
import { createQueue, ensure, resource, sleep, spawn, withResolvers } from 'effection';
import type { Operation } from 'effection';
import { openMicrophone } from './microphone.js';
import type { Microphone } from './microphone.js';

export interface AudioCapture {
  /** Resolves after Stop or the recording limit; raises on cancellation or device loss. */
  result: Operation<Uint8Array>;
  stop(): void;
}

export interface CaptureAudioOpts {
  workletUrl: string;
  limits?: Partial<AudioAdmission>;
  onLevel(level: number, elapsed: number): void;
}

export function encodePcmWav(chunks: readonly Int16Array[], sampleRate: number, maxBytes: number): Uint8Array {
  const frames = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (frames < 2) throw new Error('The recording is too short.');
  const size = 44 + frames * 2;
  if (!Number.isSafeInteger(size) || size > maxBytes || size > 0xffffffff) throw new Error('The recording exceeds its byte limit.');
  const bytes = new Uint8Array(size); const view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => bytes.set(new TextEncoder().encode(value), at);
  tag(0, 'RIFF'); view.setUint32(4, size - 8, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, 'data'); view.setUint32(40, frames * 2, true);
  let offset = 44;
  for (const chunk of chunks) for (const sample of chunk) { view.setInt16(offset, sample, true); offset += 2; }
  return bytes;
}

/** Capture once, into one recording. The microphone, timer and processor are owned by the caller's scope. */
export function captureAudio(opts: CaptureAudioOpts): Operation<AudioCapture> {
  return resource(function* (provide) {
    const limits = audioAdmission(opts.limits);
    const result = withResolvers<Uint8Array>();
    let microphone: Microphone | undefined;
    let finished = false;
    let stopping = false;
    const chunks: Int16Array[] = [];
    let received = 0;
    let maxFrames = 0;
    const fail = (error: unknown): void => {
      if (finished) return;
      finished = true;
      chunks.length = 0;
      result.reject(error instanceof Error ? error : new Error(String(error)));
    };
    const finish = (bytes: Uint8Array): void => {
      if (finished) return;
      finished = true;
      chunks.length = 0;
      result.resolve(bytes);
    };
    yield* ensure(() => {
      if (finished) return;
      finished = true;
      chunks.length = 0;
      result.reject(new DOMException('Recording cancelled', 'AbortError'));
    });

    microphone = yield* openMicrophone({
      workletUrl: opts.workletUrl,
      sampleRate: Math.min(48000, limits.maxSampleRate),
      processor: 'lloyal-pcm-capture',
      processorOptions(sampleRate) {
        if (sampleRate > limits.maxSampleRate) throw new Error('The microphone sample rate exceeds the configured limit.');
        maxFrames = Math.floor(Math.min(limits.maxDurationSeconds * sampleRate, (limits.maxBytes - 44) / 2));
        if (maxFrames < 2) throw new Error('The recording limit is too small.');
        return { maxFrames };
      },
      onLost: fail,
    });
    const { port, sampleRate } = microphone;
    const onMessage = ({ data }: MessageEvent<{ samples?: Int16Array; level?: number; elapsed?: number; done?: boolean }>): void => {
      if (finished) return;
      if (data.samples) {
        received += data.samples.length;
        if (received > maxFrames) { fail(new Error('The recording exceeds its sample limit.')); return; }
        chunks.push(data.samples);
        opts.onLevel(data.level ?? 0, data.elapsed ?? 0);
      }
      if (data.done) {
        try {
          finish(encodePcmWav(chunks, sampleRate, limits.maxBytes));
        } catch (error) {
          fail(error);
        }
      }
    };
    port.onmessage = onMessage;
    yield* ensure(() => { port.onmessage = null; });

    const stops = createQueue<void, never>();
    const stop = (): void => {
      if (finished || stopping) return;
      stopping = true;
      microphone?.mute();
      port.postMessage({ stop: true });
      stops.add(undefined);
    };
    yield* spawn(function* () {
      yield* sleep(limits.maxDurationSeconds * 1000);
      if (!finished) stop();
    });
    yield* spawn(function* () {
      const next = yield* stops.next();
      if (next.done) return;
      yield* sleep(1000);
      if (!finished) fail(new Error('The microphone did not finish recording.'));
    });
    yield* provide({ result: result.operation, stop });
  });
}
