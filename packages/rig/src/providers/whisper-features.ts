/**
 * The features a Whisper encoder hears with: sound as log-mel energies, a frame every hundredth of a second.
 *
 * A model built on Whisper's encoder takes these and not sound. They are made as the reference implementation
 * makes them (`transformers`' `WhisperFeatureExtractor` with `do_normalize`), because a model answers whatever it
 * is handed: the sound is brought to zero mean and unit variance, transformed a window at a time, gathered into
 * mel bands, and scaled to the eight decades under its loudest moment.
 *
 * @category Rig
 */

/** What the features are made at. */
export const WHISPER_FEATURES = {
  /** The rate of the sound they are made from. */
  sampleRate: 16_000,
  /** Mel bands a frame. */
  bands: 80,
  /** Samples from one frame to the next. */
  hop: 160,
} as const;

const { sampleRate: RATE, bands: BANDS, hop: HOP } = WHISPER_FEATURES;
/** Samples a frame is transformed from, and the frequencies that gives. */
const WINDOW = 400;
const BINS = WINDOW / 2 + 1;
/** The quietest energy a band is said to have, and how far under the loudest moment a feature may fall. */
const FLOOR = 1e-10;
const DECADES = 8;

/** The mel scale Whisper's filters are laid on: linear to 1 kHz, logarithmic above. */
const SLANEY = { linearTo: 1000, hzPerMel: 200 / 3, logStep: Math.log(6.4) / 27 } as const;
const melOf = (hz: number): number =>
  (hz < SLANEY.linearTo ? hz / SLANEY.hzPerMel : SLANEY.linearTo / SLANEY.hzPerMel + Math.log(hz / SLANEY.linearTo) / SLANEY.logStep);
const hzOf = (mel: number): number => {
  const knee = SLANEY.linearTo / SLANEY.hzPerMel;
  return mel < knee ? mel * SLANEY.hzPerMel : SLANEY.linearTo * Math.exp(SLANEY.logStep * (mel - knee));
};

/** One triangular filter a band, each of unit area: BANDS rows of BINS weights. */
const FILTERS = ((): Float64Array => {
  const top = melOf(RATE / 2);
  const edges = Array.from({ length: BANDS + 2 }, (_, i) => hzOf((top * i) / (BANDS + 1)));
  const filters = new Float64Array(BANDS * BINS);
  for (let band = 0; band < BANDS; band++) {
    const [low, peak, high] = [edges[band]!, edges[band + 1]!, edges[band + 2]!];
    for (let bin = 0; bin < BINS; bin++) {
      const hz = (bin * RATE) / WINDOW;
      const weight = Math.max(0, Math.min((hz - low) / (peak - low), (high - hz) / (high - peak)));
      filters[band * BINS + bin] = (weight * 2) / (high - low);
    }
  }
  return filters;
})();

/** The window a frame is weighed by, and the waves each frequency is measured against. */
const HANN = Float64Array.from({ length: WINDOW }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / WINDOW));
const [COS, SIN] = ((): [Float64Array, Float64Array] => {
  const cos = new Float64Array(BINS * WINDOW), sin = new Float64Array(BINS * WINDOW);
  for (let bin = 0; bin < BINS; bin++) {
    for (let n = 0; n < WINDOW; n++) {
      cos[bin * WINDOW + n] = Math.cos((2 * Math.PI * bin * n) / WINDOW);
      sin[bin * WINDOW + n] = Math.sin((2 * Math.PI * bin * n) / WINDOW);
    }
  }
  return [cos, sin];
})();

/**
 * The features of `sound`, mono at 16 kHz: eighty bands by one frame every 160 samples, one band after another.
 * The sound must be a whole number of frames long; a caller that pads or trims it says where.
 */
export function whisperFeatures(sound: Float32Array): Float32Array {
  const length = sound.length;
  if (length === 0 || length % HOP !== 0) throw new Error(`whisper features are made from a whole number of frames: ${length} samples is not a multiple of ${HOP}`);
  const frames = length / HOP;

  let mean = 0;
  for (let i = 0; i < length; i++) mean += sound[i]!;
  mean /= length;
  let variance = 0;
  for (let i = 0; i < length; i++) variance += (sound[i]! - mean) ** 2;
  const scale = 1 / Math.sqrt(variance / length + 1e-7);
  /** The sound brought to zero mean and unit variance, mirrored past each end as a centred transform reads it. */
  const at = (i: number): number => (sound[i < 0 ? -i : i >= length ? 2 * (length - 1) - i : i]! - mean) * scale;

  // Silence before the sound is one frame said many times: it is transformed once.
  let silent = 0;
  while (silent < length && sound[silent] === 0) silent++;
  let silence: Float64Array | undefined;

  const logs = new Float64Array(BANDS * frames);
  const frame = new Float64Array(WINDOW), power = new Float64Array(BINS), column = new Float64Array(BANDS);
  let loudest = -Infinity;
  for (let t = 0; t < frames; t++) {
    const start = t * HOP - WINDOW / 2;
    const allSilence = start >= 0 && start + WINDOW <= silent;
    if (!allSilence || !silence) {
      for (let n = 0; n < WINDOW; n++) frame[n] = at(start + n) * HANN[n]!;
      for (let bin = 0; bin < BINS; bin++) {
        const row = bin * WINDOW;
        let re = 0, im = 0;
        for (let n = 0; n < WINDOW; n++) {
          re += frame[n]! * COS[row + n]!;
          im -= frame[n]! * SIN[row + n]!;
        }
        power[bin] = re * re + im * im;
      }
      for (let band = 0; band < BANDS; band++) {
        const row = band * BINS;
        let energy = 0;
        for (let bin = 0; bin < BINS; bin++) energy += FILTERS[row + bin]! * power[bin]!;
        column[band] = Math.log10(Math.max(energy, FLOOR));
      }
      if (allSilence) silence = Float64Array.from(column);
    }
    const said = allSilence ? silence! : column;
    for (let band = 0; band < BANDS; band++) {
      logs[band * frames + t] = said[band]!;
      if (said[band]! > loudest) loudest = said[band]!;
    }
  }
  return Float32Array.from(logs, log => (Math.max(log, loudest - DECADES) + 4) / 4);
}
