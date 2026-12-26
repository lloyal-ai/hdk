import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { withRgbImage } from '../src/image-pixels';
import type { RgbImageOps } from '../src/image-pixels';

const png = async (): Promise<Uint8Array> => new Uint8Array(await sharp({ create: { width: 32, height: 16, channels: 3, background: '#ffffff' } }).png().toBuffer());

describe('withRgbImage', () => {
  it('decodes once and resamples within the callback', async () => {
    const seen: { width: number; height: number; first: number } = { width: 0, height: 0, first: 0 };
    await withRgbImage(await png(), async (image, ops) => {
      seen.width = image.width;
      seen.height = image.height;
      seen.first = image.data[0]!;
      const resized = await ops.resample(16, 8);
      expect([resized.width, resized.height]).toEqual([16, 8]);
      const crop = await ops.resample(8, 8, { left: 0, top: 0, width: 16, height: 16 });
      expect([crop.width, crop.height]).toEqual([8, 8]);
    });
    expect(seen).toMatchObject({ width: 32, height: 16 });
  });

  it('closes ops and drains pending resamples before the callback settles', async () => {
    let retained: RgbImageOps | undefined;
    let settled = false;
    const drained = await withRgbImage(await png(), async (_image, ops) => {
      retained = ops;
      const pending = ops.resample(16, 16).then(() => { settled = true; });
      void pending;
      return true;
    });
    expect(drained).toBe(true);
    expect(settled).toBe(true);
    await expect(retained!.resample(8, 8)).rejects.toThrow(/closed/);
  });
});
