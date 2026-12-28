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
      const p = yield* openLivePerception(h.stream, h.facts);
      h.emit({ type: 'frames', track: 'screen', roots: [root('old')], times: [0], detail: root('old-detail') } as LiveFact);
      h.videoTracks.delete('screen');
      h.emit({ type: 'frames', track: 'screen-2', roots: [root('new')], times: [100], detail: root('new-detail') } as LiveFact);
      yield* flush();
      yield* flush();
      const old = p.snapshotForUtterance({ source: 'screen', track: 'screen', startMs: 10_000, endMs: 11_000, lookbackMs: 2_000 });
      const fresh = p.snapshotForUtterance({ source: 'screen', track: 'screen-2', startMs: 10_000, endMs: 11_000, lookbackMs: 2_000 });
      expect(old?.observations.map((o) => o.track)).toEqual(['screen']);
      expect(fresh?.observations.map((o) => o.track)).toEqual(['screen-2']);
      expect(fresh?.observations[0]!.roots[0]!.digest).toBe(root('new').digest);
    });
  });

  it('owns change evidence on the perception evidence lifecycle, separate from the read-only view', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      const view = perceptionView(p);
      h.emit({ type: 'frames', track: 'camera', roots: [root('one')], times: [1_000], detail: root('one-detail') } as LiveFact);
      h.emit({ type: 'frames', track: 'camera', roots: [root('two')], times: [2_000], detail: root('two-detail') } as LiveFact);
      yield* flush(); yield* flush();
      const first = p.snapshotForUtterance({ source: 'camera', track: 'camera', startMs: 1_000, endMs: 1_000, lookbackMs: 0 });
      if (!first) throw new Error('expected first observation');
      p.evidence.commit(first);
      const trigger = { kind: 'change' as const, atMs: 2_000, observationId: 'obs-2', source: 'camera', track: 'camera', reason: 'changed' as const };
      const resolved = p.evidence.resolveChange({ source: 'camera', track: 'camera', triggers: [trigger], slots: 2 });
      expect(resolved.kind).toBe('resolved');
      if (resolved.kind !== 'resolved') throw new Error('expected resolved evidence');
      expect(resolved.snapshot.observations.map((o) => o.id)).toEqual(['obs-2']);
      expect(resolved.selection.included).toEqual(['obs-2']);
      expect(resolved.triggers).toEqual([trigger]);
      expect(resolved.through).toEqual({ source: 'camera', track: 'camera', timeMs: 2_000, endMs: 2_000, sequence: 2 });
      expect('resolveChange' in view).toBe(false);
      expect('commit' in view).toBe(false);
    });
  });

  it('validates snapshot options before returning undefined on an empty stream', async () => {
    const h = streamOf({ camera: { source: 'camera', startedAt: 0, sampleRate: 16_000 } }, {});
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      expect(() => p.snapshotForUtterance({ startMs: 0, endMs: NaN })).toThrow(RangeError);
      expect(() => p.snapshotForUtterance({ startMs: 0, endMs: 1000, slots: 0 })).toThrow(RangeError);
      expect(() => p.snapshotForUtterance({ startMs: 0, endMs: 1000, lookbackMs: -1 })).toThrow(RangeError);
    });
  });

  it('selects the active stream video track when source and track are omitted', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const screen = { source: 'screen', startedAt: 5_000, sampleRate: 16_000 };
    const h = streamOf({ camera, screen }, { camera, screen });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      h.emit({ type: 'frames', track: 'camera', roots: [root('cam')], times: [0], detail: root('cam-detail') } as LiveFact);
      h.emit({ type: 'frames', track: 'screen', roots: [root('scr')], times: [0], detail: root('scr-detail') } as LiveFact);
      yield* flush();
      yield* flush();
      expect(p.snapshotForUtterance({ startMs: 5_500, endMs: 6_000 })?.observations.map((o) => o.track)).toEqual(['screen']);
      h.videoTracks.delete('screen');
      expect(p.snapshotForUtterance({ startMs: 5_500, endMs: 6_000 })?.observations.map((o) => o.track)).toEqual(['camera']);
    });
  });

  it('keeps a retained last frame available after it leaves the hot ring', async () => {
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
      expect(p.snapshotForUtterance({ source: 'camera', track: 'camera', startMs: 500, endMs: 1_000 })?.current?.track).toBe('camera');
    });
  });

  it('exposes a read-only perception view without mutators', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      const view = perceptionView(p);
      expect(Object.keys(view).sort()).toEqual([
        'current', 'observedThrough', 'recentObservations', 'recentTranscripts', 'snapshotForUtterance', 'utteranceWindow',
      ]);
      h.emit({ type: 'frames', track: 'camera', roots: [root('cam')], times: [0], detail: root('cam-detail') } as LiveFact);
      yield* flush();
      expect(view.current('camera')?.source).toBe('camera');
    });
  });

  it('converts a heard span to stream milliseconds and call-relative offset', async () => {
    const user = { source: 'audio', startedAt: 1_000, sampleRate: 16_000 };
    const h = streamOf({ user }, {});
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      expect(p.utteranceWindow({ track: 'user', startSample: 16_000, endSample: 32_000 })).toEqual({
        startMs: 2_000, endMs: 3_000, offsetMs: 1_000,
      });
      expect(p.utteranceWindow({ track: 'user', startSample: 16_000, endSample: 32_000 }, { startSample: 8_000, endSample: 24_000 })).toEqual({
        startMs: 1_500, endMs: 2_500, offsetMs: 500,
      });
      expect(p.utteranceWindow({ track: 'missing', startSample: 0, endSample: 0 })).toBeUndefined();
    });
  });

  it('forgets ended track generations and chooses newest frames by stream time', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      h.emit({ type: 'frames', track: 'camera', roots: [root('newer')], times: [2_000], detail: root('newer-detail') } as LiveFact);
      h.emit({ type: 'frames', track: 'camera', roots: [root('older')], times: [1_000], detail: root('older-detail') } as LiveFact);
      yield* flush();
      yield* flush();
      expect(p.current('camera')?.timeMs).toBe(2_000);
      expect(p.snapshotForUtterance({ startMs: 0, endMs: 2_500 })?.current?.timeMs).toBe(2_000);
      expect(p.observedThrough('camera', 'camera')).toBe(2_000);
      h.videoTracks.delete('camera');
      h.emit({ type: 'end', track: 'camera' } as LiveFact);
      yield* flush();
      expect(p.observedThrough('camera', 'camera')).toBe(-Infinity);
      expect(p.current('camera')).toBeUndefined();
    });
  });

  it('excludes groups crossing the utterance cutoff and competes ring entries with retained frames', async () => {
    const h = streamOf(
      { camera: { source: 'camera', startedAt: 0, sampleRate: 16_000 }, screen: { source: 'screen', startedAt: 5_000, sampleRate: 16_000 } },
      { camera: { source: 'camera', startedAt: 0, sampleRate: 16_000 }, screen: { source: 'screen', startedAt: 5_000, sampleRate: 16_000 } },
    );
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts, { maxObservations: 1 });
      // Newer screen frame is retained; delayed older camera frame enters ring.
      h.emit({ type: 'frames', track: 'screen', roots: [root('screen')], times: [0], detail: root('screen-detail') } as LiveFact);
      h.emit({ type: 'frames', track: 'camera', roots: [root('camera')], times: [0], detail: root('camera-detail') } as LiveFact);
      yield* flush(); yield* flush();
      expect(p.snapshotForUtterance({ startMs: 5_000, endMs: 6_000 })?.observations.map((o) => o.track)).toEqual(['screen']);
      // Group starting before cutoff and ending after cutoff is not eligible.
      h.emit({ type: 'frames', track: 'camera', roots: [root('late-1'), root('late-2')], times: [5_900, 6_200], detail: root('late-detail') } as LiveFact);
      yield* flush(); yield* flush();
      expect(p.snapshotForUtterance({ startMs: 5_000, endMs: 6_000 })?.observations.map((o) => o.track)).toEqual(['screen']);
    });
  });

  it('does not resurrect an ended track when snapshot is requested by source alone', async () => {
    const camera = { source: 'camera', startedAt: 0, sampleRate: 16_000 };
    const h = streamOf({ camera }, { camera });
    await run(function* () {
      const p = yield* openLivePerception(h.stream, h.facts);
      h.emit({ type: 'frames', track: 'camera', roots: [root('old')], times: [1_000], detail: root('detail') } as LiveFact);
      yield* flush();
      expect(p.snapshotForUtterance({ source: 'camera', startMs: 1_000, endMs: 1_500 })?.current).toBeDefined();
      h.videoTracks.delete('camera');
      h.emit({ type: 'end', track: 'camera' } as LiveFact);
      yield* flush();
      expect(p.snapshotForUtterance({ source: 'camera', startMs: 1_000, endMs: 1_500 })).toBeUndefined();
    });
  });

});
