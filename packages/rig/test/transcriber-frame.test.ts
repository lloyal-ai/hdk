/**
 * Listening live, as the frame every runtime shares builds it: a runtime gives its detector's verdict on a window
 * and a reading of samples, and the frame does the rest.
 */
import { describe, it, expect } from 'vitest';
import { all, run, sleep } from 'effection';
import { transcriberOf } from '../src/providers/transcriber-frame';
import type { LiveFrame } from '../src/providers/transcriber-frame';

/** An engine that hears at 1,000 samples a second in windows of 100, calls a window speech when its first sample is
 *  not zero, and reads a stretch as how long it was. */
function engine() {
  const log: string[] = [];
  const live: LiveFrame = {
    sampleRate: 1000,
    window: 100,
    maxReadSamples: 15_000,
    quietSeconds: 0.2,
    detect: () => (window) => window[0] !== 0,
    *read(samples, bias) {
      log.push(`start ${samples.length}`);
      yield* sleep(2);
      log.push(`settled ${samples.length}`);
      return { text: `${samples.length} samples${bias?.terms?.length ? `, biased to ${bias.terms.join(' ')}` : ''}` };
    },
  };
  const transcriber = transcriberOf({
    tuning: {},
    bias: 'decode',
    provenance: Object.freeze({ model: 'fake', projector: 'none', sampleRate: 1000, context: 0, maxTokens: 0 }),
    *decode() { return { text: 'a recording' }; },
    live,
  });
  return { transcriber, log };
}

const sound = (...windows: number[]): Float32Array => {
  const out = new Float32Array(windows.length * 100);
  windows.forEach((value, at) => out.fill(value, at * 100, (at + 1) * 100));
  return out;
};

describe('listening live, from the frame', () => {
  it('a runtime that gives no live frame makes a transcriber that does not listen', () => {
    const plain = transcriberOf({
      tuning: {}, bias: 'none',
      provenance: Object.freeze({ model: 'fake', projector: 'none', sampleRate: 1000, context: 0, maxTokens: 0 }),
      *decode() { return { text: '' }; },
    });
    expect(plain.live).toBeUndefined();
  });

  it('places a start before speech was noticed and a stop where the quiet began, never out of order', async () => {
    const { transcriber } = engine();
    const edges = await run(function* () {
      const live = yield* transcriber.live!.listen();
      // Ten quiet windows, three of speech, four quiet; handed over in pieces that fit no window.
      const track = sound(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0);
      const found = [];
      for (let at = 0; at < track.length; at += 70) found.push(...live.hear(track.subarray(at, at + 70)));
      return found;
    });
    expect(edges).toEqual([
      // Noticed at 1,100 samples; placed 0.4 s before that.
      { speaking: true, startSample: 700 },
      // Quiet was noticed at 1,400; the stop is placed 0.2 s before that.
      { speaking: false, endSample: 1200 },
    ]);
  });

  it('says how late a start can be: every start placed before a position has been said once that much more is heard', async () => {
    const { transcriber } = engine();
    // A start is placed up to 0.4 s before the sound it was noticed at, and noticed in whole windows.
    expect(transcriber.live!.lead).toBe(400 + 100);
    await run(function* () {
      const live = yield* transcriber.live!.listen();
      const track = sound(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1);
      let heard = 0;
      const saidAt: number[] = [];
      for (let at = 0; at < track.length; at += 70) {
        const found = live.hear(track.subarray(at, at + 70));
        heard = Math.min(track.length, at + 70);
        for (const edge of found) if (edge.speaking) saidAt.push(heard - edge.startSample);
      }
      expect(saidAt).toHaveLength(1);
      expect(saidAt[0]).toBeLessThanOrEqual(transcriber.live!.lead);
    });
  });

  it('reads what is held between two positions, with the bias it was opened with, one reading at a time', async () => {
    const { transcriber, log } = engine();
    const readings = await run(function* () {
      const live = yield* transcriber.live!.listen({ terms: ['lloyal'], strength: 'hint' });
      live.hear(sound(1, 1, 1, 1, 1));
      // A stretch that runs past what has been heard is read to where the sound ends.
      return yield* all([live.read(0, 200), live.read(200, 9000)]);
    });
    expect(readings.map((reading) => reading.text)).toEqual(['200 samples, biased to lloyal', '300 samples, biased to lloyal']);
    expect(log).toEqual(['start 200', 'settled 200', 'start 300', 'settled 300']);
  });

  it('bounds a long live reading into recognizer chunks, cutting in the quiet tail where one exists', async () => {
    const { transcriber, log } = engine();
    const readings = await run(function* () {
      const live = yield* transcriber.live!.listen();
      // 16 s of speech at 1 kHz, with a quiet tail before the 15 s cap.
      const track = new Float32Array(16_000).fill(1);
      track.fill(0, 14_800, 15_000);
      for (let at = 0; at < track.length; at += 100) live.hear(track.subarray(at, at + 100));
      return yield* live.read(0, 16_000);
    });
    const starts = log.filter((line) => line.startsWith('start ')).map((line) => Number(line.slice(6)));
    expect(starts.length).toBeGreaterThan(1);
    expect(Math.max(...starts)).toBeLessThanOrEqual(15_000);
    expect(starts.reduce((a, b) => a + b, 0)).toBe(16_000);
    expect(starts[0]).toBe(14_820);
    expect(readings.text).toBe('14820 samples 1180 samples');
  });

  it('hands over the sound it holds between two positions, as it reads it, and nothing it was not handed', async () => {
    const { transcriber } = engine();
    await run(function* () {
      const live = yield* transcriber.live!.listen();
      const track = sound(0, 1, 0, 1, 1);
      for (let at = 0; at < track.length; at += 70) live.hear(track.subarray(at, at + 70));
      // The stretch asked for, sample for sample.
      expect([...live.sound(50, 250)]).toEqual([...track.subarray(50, 250)]);
      // A stretch that runs past what has been heard ends where the sound ends.
      expect(live.sound(300, 9000).length).toBe(200);
      // What is handed over is a copy: writing to it changes nothing that is held.
      live.sound(0, 500).fill(7);
      expect([...live.sound(0, 500)]).toEqual([...track]);
    });
  });
});
