import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { Attachment } from '@lloyal-labs/media';
import { HotWindow } from '../src/hot-window';
import type { FrameObservation, TranscriptObservation } from '../src/hot-window';

const root = (name: string): Attachment => ({
  digest: `sha256:${name.padEnd(64, '0').slice(0, 64)}`,
  mediaType: 'application/vnd.lloyal.manifest.v2+json',
  size: 1,
}) as unknown as Attachment;

const frame = (times: number[], detail = 'd'): { roots: Attachment[]; times: number[]; detail: Attachment } => ({
  roots: times.map((t) => root(`f-${t}`)),
  times,
  detail: root(detail),
});

describe('HotWindow bounds and retention', () => {
  it.each([-1, 1.5, NaN, Infinity])('rejects invalid observation capacity %s', (n) => {
    expect(() => new HotWindow({ maxObservations: n })).toThrow(RangeError);
  });

  it.each([-1, 1.5, NaN, Infinity])('rejects invalid transcript capacity %s', (n) => {
    expect(() => new HotWindow({ maxTranscripts: n })).toThrow(RangeError);
  });

  it.each([0, -1, 2.5, NaN, Infinity])('rejects invalid default slots %s', (n) => {
    expect(() => new HotWindow({ slots: n })).toThrow(RangeError);
  });

  it('accepts capacity zero without spinning, and trims positive capacities', () => {
    const zero = new HotWindow({ maxObservations: 0, maxTranscripts: 0 });
    zero.observeFrames('camera', frame([0]), 0, 'camera');
    zero.observeHeard({ id: 'h', text: 'x', startSample: 0, endSample: 1, sampleRate: 1_000, startedAt: 0 });
    expect(zero.recentObservations()).toEqual([]);
    expect(zero.recentTranscripts()).toEqual([]);

    const one = new HotWindow({ maxObservations: 1, maxTranscripts: 1 });
    one.observeFrames('camera', frame([0]), 0, 'camera');
    one.observeFrames('camera', frame([1_000]), 0, 'camera');
    expect(one.recentObservations().map((o) => o.timeMs)).toEqual([1_000]);
    expect(() => one.snapshotForUtterance({ startMs: 0, endMs: 1_000, slots: 0 })).toThrow();
  });

  it('reports every observation and transcript once to handoff callbacks, including shifted ones', () => {
    const observations: FrameObservation[] = [];
    const transcripts: TranscriptObservation[] = [];
    const w = new HotWindow({ maxObservations: 1, maxTranscripts: 1, onObservation: (o) => observations.push(o), onTranscript: (t) => transcripts.push(t) });
    w.observeFrames('camera', frame([0]), 0, 'camera');
    w.observeFrames('screen', frame([100]), 10_000, 'screen');
    w.observeHeard({ id: 'h1', text: 'one', startSample: 0, endSample: 100, sampleRate: 1_000, startedAt: 0 });
    w.observeHeard({ id: 'h2', text: 'two', startSample: 100, endSample: 200, sampleRate: 1_000, startedAt: 0 });
    expect(observations.map((o) => o.track)).toEqual(['camera', 'screen']);
    expect(transcripts.map((t) => t.id)).toEqual(['h1', 'h2']);
  });

  it('contains rejected async handoff callbacks and async error hooks', async () => {
    const errors: unknown[] = [];
    const w = new HotWindow({
      onObservation: async () => { throw new Error('async observer'); },
      onHandoffError: async (error) => { errors.push(error); throw new Error('hook failed'); },
    });
    w.observeFrames('camera', frame([0]), 0, 'camera');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toHaveLength(1);
  });

  it('orders current and snapshot selection by stream time, not arrival order', () => {
    const w = new HotWindow({ maxObservations: 2, slots: 6 });
    w.observeFrames('camera', frame([2_000]), 0, 'camera');
    w.observeFrames('camera', frame([1_000]), 0, 'camera'); // delayed older frame arrives second
    expect(w.current('camera')?.timeMs).toBe(2_000);
    const snap = w.snapshotForUtterance({ source: 'camera', track: 'camera', startMs: 0, endMs: 2_500 });
    expect(snap?.current?.timeMs).toBe(2_000);
    expect(snap?.observations.map((o) => o.timeMs)).toEqual([1_000, 2_000]);
  });

  it('forgets retained fallback and watermarks for ended generations', () => {
    const w = new HotWindow({ maxObservations: 1 });
    w.observeFrames('camera', frame([0]), 0, 'camera');
    w.observeFrames('screen', frame([0]), 10_000, 'screen');
    expect(w.observedThrough('camera', 'camera')).toBe(0);
    expect(w.current('camera')).toBeDefined();
    w.forgetTrack('camera');
    expect(w.observedThrough('camera', 'camera')).toBe(-Infinity);
    expect(w.current('camera')).toBeUndefined();
    expect(w.current('screen')).toBeDefined();
  });

  it('bounds ring, callbacks, snapshot slots and fallback times over arbitrary fact sequences', () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 4 }),
      fc.array(fc.record({
        source: fc.constantFrom('camera', 'screen'),
        track: fc.constantFrom('camera', 'screen', 'screen-2'),
        timeMs: fc.integer({ min: 0, max: 10_000 }),
        duration: fc.integer({ min: 0, max: 500 }),
        heard: fc.boolean(),
      }), { maxLength: 40 }),
      (max, steps) => {
        const observed: FrameObservation[] = [];
        const heard: TranscriptObservation[] = [];
        const w = new HotWindow({ maxObservations: max, maxTranscripts: 3, onObservation: (o) => observed.push(o), onTranscript: (t) => heard.push(t) });
        let frames = 0;
        let transcripts = 0;
        for (const step of steps) {
          if (step.heard) {
            w.observeHeard({ id: `h${transcripts}`, text: 'x', startSample: 0, endSample: step.duration, sampleRate: 1_000, startedAt: step.timeMs });
            transcripts++;
          } else {
            w.observeFrames(step.source, frame([0, Math.max(1, step.duration)]), step.timeMs, step.track);
            frames++;
          }
        }
        expect(w.recentObservations().length).toBeLessThanOrEqual(max);
        expect(w.recentTranscripts().length).toBeLessThanOrEqual(3);
        expect(observed).toHaveLength(frames);
        expect(heard).toHaveLength(transcripts);
        for (const source of ['camera', 'screen']) {
          const snap = w.snapshotForUtterance({ source, startMs: 5_000, endMs: 7_000, slots: 4 });
          if (!snap) continue;
          expect(snap.observations.length).toBeLessThanOrEqual(4);
          expect(snap.observations.every((o) => o.timeMs <= 7_000)).toBe(true);
          for (let i = 1; i < snap.observations.length; i++) expect(snap.observations[i]!.timeMs).toBeGreaterThanOrEqual(snap.observations[i - 1]!.timeMs);
          if (snap.current) expect(snap.current.timeMs).toBeLessThanOrEqual(7_000);
        }
      },
    ), { numRuns: 100 });
  });

  it('excludes frame groups that cross the utterance cutoff and never selects future groups as current', () => {
    const w = new HotWindow({ maxObservations: 4 });
    w.observeFrames('screen', frame([1_000, 1_200]), 0, 'screen');
    w.observeFrames('camera', frame([5_000, 5_200]), 0, 'camera');
    const snap = w.snapshotForUtterance({ source: 'camera', startMs: 5_000, endMs: 5_100 });
    expect(snap?.observations).toEqual([]);
    expect(snap?.current).toBeUndefined();
    const before = w.snapshotForUtterance({ source: 'screen', startMs: 1_000, endMs: 1_200 });
    expect(before?.observations.map((o) => o.id)).toHaveLength(1);
  });

  it('attributes transcripts only to the moment whose own span they overlap', () => {
    const w = new HotWindow({ maxObservations: 4, lookbackMs: 5_000 });
    w.observeFrames('camera', frame([4_000]), 0, 'camera');
    w.observeFrames('camera', frame([7_000, 8_000]), 0, 'camera');
    w.observeHeard({ id: 'early', text: 'before both', startSample: 0, endSample: 1_000, sampleRate: 1_000, startedAt: 0 });
    w.observeHeard({ id: 'between', text: 'between them', startSample: 6_000, endSample: 7_000, sampleRate: 1_000, startedAt: 0 });
    const snap = w.snapshotForUtterance({ source: 'camera', startMs: 8_000, endMs: 8_500, lookbackMs: 8_000 });
    const first = snap!.moments.find((m) => m.t0 === 4_000)!;
    const second = snap!.moments.find((m) => m.t0 === 7_000)!;
    expect(first.transcripts).toEqual([]);
    expect(second.transcripts.map((t) => t.id)).toEqual(['between']);
    expect(snap!.transcripts.map((t) => t.id)).toEqual(['early', 'between']);
  });

  it('drops all fallback and watermark state when many track generations end', () => {
    const w = new HotWindow({ maxObservations: 2 });
    for (let i = 0; i < 200; i++) {
      w.observeFrames('camera', frame([i * 100]), 0, `camera-${i}`);
      w.forgetTrack(`camera-${i}`);
      expect(w.current('camera', `camera-${i}`)).toBeUndefined();
      expect(w.observedThrough('camera', `camera-${i}`)).toBe(-Infinity);
    }
    expect(w.current('camera')).toBeUndefined();
    expect(w.observedThrough('camera')).toBe(-Infinity);
    expect(w.recentObservations().length).toBeLessThanOrEqual(2);
  });


  it('excludes transcript text that runs past the snapshot cutoff', () => {
    const w = new HotWindow({ maxObservations: 4, lookbackMs: 5_000 });
    w.observeFrames('camera', frame([1_000, 2_000]), 0, 'camera');
    w.observeHeard({ id: 'inside', text: 'inside', startSample: 500, endSample: 1_500, sampleRate: 1_000, startedAt: 0 });
    w.observeHeard({ id: 'past', text: 'past', startSample: 1_500, endSample: 2_500, sampleRate: 1_000, startedAt: 0 });
    const snap = w.snapshotForUtterance({ source: 'camera', startMs: 1_000, endMs: 2_000 });
    expect(snap?.transcripts.map((t) => t.id)).toEqual(['inside']);
  });


  it('preserves arrival order when equal-time observations cross obs-9 to obs-10', () => {
    const w = new HotWindow({ maxObservations: 20 });
    for (let i = 0; i < 10; i++) w.observeFrames('camera', { roots: [root('same')], times: [1_000], detail: root('detail') }, 0, 'camera');
    const snap = w.snapshotForUtterance({ source: 'camera', startMs: 0, endMs: 2_000, slots: 10 });
    expect(snap?.current?.id).toBe('obs-10');
    expect(snap?.observations.map((o) => o.id)).toEqual(Array.from({ length: 10 }, (_, i) => `obs-${i + 1}`));
  });


  it('removes ended track observations from the ring as well as its fallback state', () => {
    const w = new HotWindow({ maxObservations: 4 });
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    expect(w.snapshotForUtterance({ source: 'camera', startMs: 1_000, endMs: 1_500 })?.current?.id).toBeDefined();
    w.forgetTrack('camera');
    expect(w.snapshotForUtterance({ source: 'camera', startMs: 1_000, endMs: 1_500 })?.current).toBeUndefined();
    expect(w.recentObservations()).toEqual([]);
  });

  it('rejects invalid per-call snapshot times and lookback', () => {
    const w = new HotWindow();
    expect(() => w.snapshotForUtterance({ startMs: Number.NaN, endMs: 1 })).toThrow(RangeError);
    expect(() => w.snapshotForUtterance({ startMs: 2, endMs: 1 })).toThrow(RangeError);
    expect(() => w.snapshotForUtterance({ startMs: 0, endMs: 1, lookbackMs: -1 })).toThrow(RangeError);
    expect(() => w.snapshotForUtterance({ startMs: -0.0625, endMs: 1 })).toThrow(RangeError);
    expect(() => w.snapshotForUtterance({ startMs: 1_000.0625, endMs: 1_500.5 })).not.toThrow();
  });


  it('isolates returned descriptor annotations from later mutation', () => {
    const annotated = { ...root('annotated'), annotations: { role: 'frame' } };
    const w = new HotWindow();
    w.observeFrames('camera', { roots: [annotated], times: [0], detail: annotated }, 0, 'camera');
    const observed = w.recentObservations()[0]!;
    observed.roots[0]!.annotations!.role = 'mutated';
    observed.detail.annotations!.role = 'mutated';
    expect(w.recentObservations()[0]!.roots[0]!.annotations?.role).toBe('frame');
    expect(w.recentObservations()[0]!.detail.annotations?.role).toBe('frame');
  });

  it('rejects frame times that overflow safe integers after track translation', () => {
    const w = new HotWindow();
    expect(() => w.observeFrames('camera', frame([1_000]), Number.MAX_SAFE_INTEGER - 10, 'camera')).toThrow(RangeError);
  });

});
