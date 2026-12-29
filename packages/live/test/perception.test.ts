import { describe, expect, it } from 'vitest';
import { createQueue, run, sleep } from 'effection';
import type { Attachment } from '@lloyal-labs/media';
import { openLivePerception, perceptionView } from '../src/perception';
import type { LiveFact, LiveStream } from '../src/stream';

const root = (name: string): Attachment => ({
  digest: `sha256:${name.padEnd(64, '0').slice(0, 64)}`,
  mediaType: 'application/vnd.lloyal.manifest.v2+json',
  size: 1,
}) as unknown as Attachment;

function streamOf(
  tracks: Record<string, { source: string; startedAt: number; sampleRate: number }>,
  active: Record<string, { source: string; startedAt: number; sampleRate: number }>,
) {
  const queue = createQueue<LiveFact, void>();
  const videoTracks = new Map(Object.entries(active).map(([name, info]) => [name, { ...info, track: name }]));
  const trackMap = new Map(Object.entries(tracks).map(([name, info]) => [name, { ...info, track: name }]));
  const facts = { next: queue.next } as unknown as Parameters<typeof openLivePerception>[1];
  const stream = { tracks: trackMap, videoTracks: () => [...videoTracks.values()] } as unknown as LiveStream;
  return { stream, facts, videoTracks, emit(fact: LiveFact) { queue.add(fact); } };
}

const flush = function* () { yield* sleep(1); };

describe('LivePerception', () => {
  it('observes facts through the stream boundary and isolates track generations', async () => {
    const h = streamOf(
      {
        screen: { source: 'screen', startedAt: 0, sampleRate: 16_000 },
        'screen-2': { source: 'screen', startedAt: 10_000, sampleRate: 16_000 },
      },
      {
        screen: { source: 'screen', startedAt: 0, sampleRate: 16_000 },
        'screen-2': { source: 'screen', startedAt: 10_000, sampleRate: 16_000 },
      },
    );
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, {});
      h.emit({ type: 'frames', track: 'screen', roots: [root('old')], times: [0], detail: root('old-detail') } as LiveFact);
      h.videoTracks.delete('screen');
      h.emit({ type: 'frames', track: 'screen-2', roots: [root('new')], times: [100], detail: root('new-detail') } as LiveFact);
      yield* flush();
      yield* flush();
      expect(p.current('screen', 'screen')?.track).toBe('screen');
      expect(p.current('screen', 'screen-2')?.track).toBe('screen-2');
      expect(p.current('screen', 'screen-2')?.roots[0]!.digest).toBe(root('new').digest);
      expect(p.recentObservations().map((o) => o.track)).toEqual(['screen', 'screen-2']);
    });
  });

  it('exposes a read-only perception view without mutators', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, {});
      const view = perceptionView(p);
      expect(Object.keys(view).sort()).toEqual([
        'current', 'latestThrough', 'observedThrough', 'recentObservations', 'recentTranscripts',
      ]);
      h.emit({ type: 'frames', track: 'camera', roots: [root('cam')], times: [0], detail: root('cam-detail') } as LiveFact);
      yield* flush();
      expect(view.current('camera')?.source).toBe('camera');
    });
  });

  it('keeps the newest current frame by stream time and observes transcripts', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const user = { source: 'audio', startedAt: 1_000, sampleRate: 16_000 };
    const h = streamOf({ camera, user }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, {});
      h.emit({ type: 'frames', track: 'camera', roots: [root('newer')], times: [2_000], detail: root('newer-detail') } as LiveFact);
      h.emit({ type: 'frames', track: 'camera', roots: [root('older')], times: [1_000], detail: root('older-detail') } as LiveFact);
      h.emit({ type: 'heard', id: 'heard-1', track: 'user', text: 'hello', startSample: 16_000, endSample: 32_000 } as LiveFact);
      yield* flush();
      yield* flush();
      expect(p.current('camera')?.timeMs).toBe(2_000);
      expect(p.observedThrough('camera', 'camera')).toBe(2_000);
      expect(perceptionView(p).latestThrough(2_500)?.timeMs).toBe(2_000);
      expect(perceptionView(p).latestThrough(1_500)?.timeMs).toBe(1_000);
      expect(p.recentTranscripts()).toEqual([{ id: 'heard-1', text: 'hello', startMs: 2_000, endMs: 3_000 }]);
    });
  });

  it('forgets ended track generations and clears watermarks', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, {});
      h.emit({ type: 'frames', track: 'camera', roots: [root('cam')], times: [1_000], detail: root('detail') } as LiveFact);
      yield* flush();
      expect(p.current('camera')).toBeDefined();
      h.videoTracks.delete('camera');
      h.emit({ type: 'end', track: 'camera' } as LiveFact);
      yield* flush();
      expect(p.observedThrough('camera', 'camera')).toBe(-Infinity);
      expect(p.current('camera')).toBeUndefined();
      expect(p.recentObservations()).toEqual([]);
    });
  });

  it('keeps retained last frames after they leave the hot ring', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const screen = { source: 'screen', startedAt: 10_000, sampleRate: 16_000 };
    const h = streamOf({ camera, screen }, { camera, screen });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, { maxObservations: 1 });
      h.emit({ type: 'frames', track: 'camera', roots: [root('cam')], times: [0], detail: root('cam-detail') } as LiveFact);
      h.emit({ type: 'frames', track: 'screen', roots: [root('scr')], times: [0], detail: root('scr-detail') } as LiveFact);
      yield* flush();
      yield* flush();
      expect(p.recentObservations().map((o) => o.track)).toEqual(['screen']);
      expect(p.current('camera', 'camera')?.track).toBe('camera');
    });
  });
  it('clears a track when its end fact is replayed after buffered frames', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    h.emit({ type: 'frames', track: 'camera', roots: [root('cam')], times: [1_000], detail: root('detail') } as LiveFact);
    h.emit({ type: 'end', track: 'camera' } as LiveFact);
    h.videoTracks.delete('camera');
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, {});
      yield* flush();
      yield* flush();
      expect(p.current('camera')).toBeUndefined();
      expect(p.recentObservations()).toEqual([]);
      expect(p.observedThrough('camera', 'camera')).toBe(-Infinity);
    });
  });

});
