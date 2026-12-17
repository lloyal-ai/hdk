import { audioAdmission } from '@lloyal-labs/media';
import type { AudioAdmission } from '@lloyal-labs/media';
import { openMicrophone } from './microphone.js';
import type { Microphone } from './microphone.js';

export interface AudioCapture {
  /** Resolves after Stop or the recording limit; rejects on cancellation or device loss. */
  result: Promise<Uint8Array>;
  stop(): void;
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

/** Capture once, into one recording. The microphone, the timer and the worklet are let go when it finishes, fails
 *  or is cancelled by the caller's signal. */
export async function startAudioCapture(opts: {
  workletUrl: string;
  signal: AbortSignal;
  limits?: Partial<AudioAdmission>;
  onLevel(level: number, elapsed: number): void;
}): Promise<AudioCapture> {
  const limits = audioAdmission(opts.limits);
  let microphone: Microphone | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let resolve!: (bytes: Uint8Array) => void;
  let reject!: (reason: unknown) => void;
  const result = new Promise<Uint8Array>((yes, no) => { resolve = yes; reject = no; });
  // Setup may fail before the caller receives result; the setup rejection still reaches that caller.
  void result.catch(() => {});
  const chunks: Int16Array[] = [];
  let received = 0;
  let maxFrames = 0;
  const cleanup = (): void => {
    clearTimeout(timer);
    opts.signal.removeEventListener('abort', abort);
    microphone?.close();
  };
  const fail = (error: unknown): void => { if (finished) return; finished = true; cleanup(); chunks.length = 0; reject(error); };
  const abort = (): void => fail(opts.signal.reason ?? new DOMException('Recording cancelled', 'AbortError'));
  opts.signal.addEventListener('abort', abort, { once: true });
  try {
    microphone = await openMicrophone({
      workletUrl: opts.workletUrl,
      signal: opts.signal,
      sampleRate: Math.min(48000, limits.maxSampleRate),
      processor: 'lloyal-pcm-capture',
      // The audio thread is told the ceiling, so it holds even if the page is busy.
      processorOptions(sampleRate) {
        if (sampleRate > limits.maxSampleRate) throw new Error('The microphone sample rate exceeds the configured limit.');
        maxFrames = Math.floor(Math.min(limits.maxDurationSeconds * sampleRate, (limits.maxBytes - 44) / 2));
        if (maxFrames < 2) throw new Error('The recording limit is too small.');
        return { maxFrames };
      },
      onLost: fail,
    });
    const { port, sampleRate } = microphone;
    port.onmessage = ({ data }: MessageEvent<{ samples?: Int16Array; level?: number; elapsed?: number; done?: boolean }>) => {
      if (finished) return;
      if (data.samples) {
        received += data.samples.length;
        if (received > maxFrames) { fail(new Error('The recording exceeds its sample limit.')); return; }
        chunks.push(data.samples);
        opts.onLevel(data.level ?? 0, data.elapsed ?? 0);
      }
      if (data.done) {
        try {
          const bytes = encodePcmWav(chunks, sampleRate, limits.maxBytes);
          finished = true; cleanup(); chunks.length = 0; resolve(bytes);
        } catch (error) { fail(error); }
      }
    };
    const stop = (): void => {
      if (finished) return;
      microphone!.mute();
      port.postMessage({ stop: true });
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error('The microphone did not finish recording.')), 1000);
    };
    timer = setTimeout(stop, limits.maxDurationSeconds * 1000);
    return { result, stop };
  } catch (error) { fail(error); throw error; }
}
