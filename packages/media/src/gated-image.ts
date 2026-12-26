/**
 * The one sharp decode boundary under the process-wide permit: callers get a configured sharp input for the
 * callback's lifetime, so decoded pixels and resamples stay inside the memory bound and a halted caller stops
 * waiting for a permit.
 *
 * @category Media
 */
import { loadSharp } from './sharp';
import { abortError, gate } from './gate';
import type { Sharp, SharpOptions } from 'sharp';

/** The decompression-bomb ceiling — what we are willing to DECODE, as opposed to what we admit. */
export const MAX_INPUT_PIXELS = 100_000_000;

/** How long one sharp decode or resample may take. */
export const NORMALIZE_TIMEOUT_SECONDS = 20;

/** One sharp pipeline with media's timeout applied; every decode/resample constructs through this. */
export function sharpPipeline(sharp: typeof import('sharp').default, input: Buffer | Uint8Array, options?: SharpOptions): Sharp {
  return sharp(input, options).timeout({ seconds: NORMALIZE_TIMEOUT_SECONDS });
}

/** Run one sharp decode under the process-wide permit. */
export async function withGatedImage<T>(
  bytes: Uint8Array,
  opts: { signal?: AbortSignal; missing: string },
  use: (sharp: typeof import('sharp').default, input: Sharp) => Promise<T>,
): Promise<T> {
  const sharp = loadSharp(opts.missing);
  const release = await gate.acquire(opts.signal);
  try {
    if (opts.signal?.aborted) throw abortError('image decode');
    const input = sharpPipeline(sharp, bytes, { animated: false, limitInputPixels: MAX_INPUT_PIXELS });
    return await use(sharp, input);
  } finally {
    release();
  }
}
