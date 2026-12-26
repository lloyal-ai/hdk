/**
 * Decode and resample RGB pixels for consumers that read an image directly rather than hand its bytes to a
 * projector. `sharp` stays behind the media boundary, and the decoded pixels and every crop remain under one
 * process-wide decode permit for the callback's lifetime.
 *
 * @category Media
 */
import { abortError } from './gate';
import { SHARP_MISSING } from './sharp';
import { createInFlight } from './in-flight';
import { withGatedImage, sharpPipeline, MAX_INPUT_PIXELS } from './gated-image';

/** Decoded 8-bit RGB pixels, row-major. */
export interface RgbImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** A rectangle in pixel coordinates. */
export interface ImageRegion {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Resampling operations that stay under the same decode permit as the image they came from. */
export interface RgbImageOps {
  resample(width: number, height: number, region?: ImageRegion): Promise<RgbImage>;
}

function rgbOf(data: Buffer, info: { width: number; height: number; channels: number }): RgbImage {
  if (info.channels !== 3) throw new Error(`image pixels: expected RGB, got ${info.channels} channels`);
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) };
}

/** Decode one image and run `use` while its pixels and crops remain under the process-wide gate. */
export async function withRgbImage<T>(
  bytes: Uint8Array,
  use: (image: RgbImage, ops: RgbImageOps) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  return withGatedImage(bytes, {
    ...(opts.signal ? { signal: opts.signal } : {}),
    missing: SHARP_MISSING,
  }, async (sharp, input) => {
    const { data, info } = await input
      .rotate()
      .toColourspace('srgb')
      .flatten({ background: '#ffffff' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (opts.signal?.aborted) throw abortError('withRgbImage');
    const image = rgbOf(data, info);
    const decoded = data;
    let closed = false;
    let pixelBudget = MAX_INPUT_PIXELS;
    const inFlight = createInFlight();
    const ops: RgbImageOps = {
      resample(width, height, region) {
        if (closed) return Promise.reject(new Error('withRgbImage: resample after the image was closed'));
        if (opts.signal?.aborted) return Promise.reject(abortError('withRgbImage'));
        if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
          return Promise.reject(new RangeError('resample: width and height must be positive safe integers'));
        }
        const pixels = width * height;
        if (pixels > MAX_INPUT_PIXELS) {
          return Promise.reject(new RangeError(`resample: ${width}x${height} exceeds the ${MAX_INPUT_PIXELS}-pixel ceiling`));
        }
        if (region !== undefined) {
          const { left, top } = region;
          if (![left, top, region.width, region.height].every((n) => Number.isSafeInteger(n) && n >= 0) ||
              region.width === 0 || region.height === 0 ||
              left + region.width > image.width || top + region.height > image.height) {
            return Promise.reject(new RangeError('resample: region must lie within the image'));
          }
        }
        if (pixels > pixelBudget) {
          return Promise.reject(new RangeError(`resample: this callback's ${MAX_INPUT_PIXELS}-pixel output budget is exhausted`));
        }
        pixelBudget -= pixels;
        const work = (async () => {
          try {
            let pipeline = sharpPipeline(sharp, decoded, { raw: { width: image.width, height: image.height, channels: 3 } });
            if (region !== undefined) pipeline = pipeline.extract(region);
            const resized = await pipeline.resize(width, height, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
            if (opts.signal?.aborted) throw abortError('withRgbImage');
            return rgbOf(resized.data, resized.info);
          } catch (error) {
            pixelBudget += pixels;
            throw error;
          }
        })();
        return inFlight.track(work);
      },
    };
    try {
      return await use(image, ops);
    } finally {
      closed = true;
      await inFlight.drain();
    }
  });
}
