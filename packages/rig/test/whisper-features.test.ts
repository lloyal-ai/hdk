/**
 * The features a Whisper encoder hears with, made here from sound: the numbers are the reference's.
 *
 * The expected values were made by `transformers`' `WhisperFeatureExtractor(chunk_length=8)` with
 * `do_normalize=True`, on the sound this file makes. A front end that drifts from them hands a model something it
 * was never trained on, and the model answers anyway.
 */
import { describe, it, expect } from 'vitest';
import { WHISPER_FEATURES, whisperFeatures } from '../src/providers/whisper-features';

const { sampleRate, bands, hop } = WHISPER_FEATURES;
const SECONDS = 8;
const frames = (SECONDS * sampleRate) / hop;

/** Six seconds of silence, then two tones, the higher one swelling. */
function sound(): Float32Array {
  return Float32Array.from({ length: SECONDS * sampleRate }, (_, i) => {
    const t = i / sampleRate;
    return t >= 6 ? 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * Math.sin(2 * Math.PI * 1330 * t + 0.5) * ((t - 6) / 2) : 0;
  });
}

describe('whisper features', () => {
  it('are eighty bands by a frame every hundredth of a second, one band after another', () => {
    expect([sampleRate, bands, hop]).toEqual([16_000, 80, 160]);
    expect(whisperFeatures(sound())).toHaveLength(bands * frames);
  });

  it('are the reference\'s, in silence and in sound', () => {
    const features = whisperFeatures(sound());
    const at = (band: number, frame: number): number => features[band * frames + frame]!;
    const reference: readonly [band: number, frame: number, value: number][] = [
      [0, 0, -0.225928], [5, 100, -0.225928], [60, 640, -0.225928],
      [0, 650, 0.507548], [10, 700, 0.580614], [22, 601, 0.268863], [40, 750, -0.11702], [79, 799, -0.016493], [3, 799, 1.398364],
    ];
    for (const [band, frame, value] of reference) expect(at(band, frame), `band ${band}, frame ${frame}`).toBeCloseTo(value, 4);
    const mean = features.reduce((sum, value) => sum + value, 0) / features.length;
    expect(mean).toBeCloseTo(-0.135961, 4);
    expect(Math.min(...features)).toBeCloseTo(-0.225928, 4);
    expect(Math.max(...features)).toBeCloseTo(1.774072, 4);
  });

  it('refuses sound that is not a whole number of frames', () => {
    expect(() => whisperFeatures(new Float32Array(hop * 3 + 1))).toThrow(/whole number of frames/);
  });
});
