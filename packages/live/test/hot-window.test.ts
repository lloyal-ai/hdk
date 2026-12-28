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

  it('orders current by stream time, not arrival order, and keeps ring order by arrival', () => {
    const w = new HotWindow({ maxObservations: 2 });
    w.observeFrames('camera', frame([2_000]), 0, 'camera');
    w.observeFrames('camera', frame([1_000]), 0, 'camera'); // delayed older frame arrives second
    expect(w.current('camera')?.timeMs).toBe(2_000);
    expect(w.recentObservations().map((o) => o.timeMs)).toEqual([2_000, 1_000]);
  });

  it('latestThrough includes retained current frames after ring eviction', () => {
    const w = new HotWindow({ maxObservations: 1 });
    w.observeFrames('camera', frame([500]), 0, 'camera');
    w.observeFrames('screen', frame([1000]), 0, 'screen');
    expect(w.recentObservations().map((o) => o.source)).toEqual(['screen']);
    expect(w.current('camera')?.endMs).toBe(500);
    expect(w.latestThrough(1000, 'camera', 'camera')?.endMs).toBe(500);
    expect(w.latestThrough(400, 'camera', 'camera')).toBeUndefined();
  });

  it('recomputes source observedThrough from remaining tracks when a generation ends', () => {
    const w = new HotWindow({ maxObservations: 1 });
    w.observeFrames('camera', frame([1000]), 0, 'camera-1');
    w.observeFrames('camera', frame([2000]), 0, 'camera-2');
    expect(w.observedThrough('camera')).toBe(2000);
    w.forgetTrack('camera-2');
    expect(w.observedThrough('camera')).toBe(1000);
    w.forgetTrack('camera-1');
    expect(w.observedThrough('camera')).toBe(-Infinity);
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

  it('bounds ring, callbacks and transcripts over arbitrary fact sequences', () => {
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
      },
    ), { numRuns: 100 });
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

  it('removes ended track observations from the ring as well as its fallback state', () => {
    const w = new HotWindow({ maxObservations: 4 });
    w.observeFrames('camera', frame([1_000]), 0, 'camera');
    expect(w.current('camera')?.id).toBeDefined();
    w.forgetTrack('camera');
    expect(w.current('camera')).toBeUndefined();
    expect(w.recentObservations()).toEqual([]);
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
