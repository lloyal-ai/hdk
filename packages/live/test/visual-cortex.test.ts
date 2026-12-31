import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQueue, race, run, scoped, sleep, withResolvers } from 'effection';
import type { Subscription } from 'effection';
import { ClosedTurnRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { useLiveVisualCortex } from '../src/visual-cortex';
import { prepareObservation } from '../src/visual';
import type { VisualCortexEvent } from '../src/visual-cortex';
import type { FrameObservation } from '../src/hot-window';
import { createTrackLifecycle } from '../src/track-lifecycle';

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const png = (marker = 0): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, marker]);

function storeAndObservation(): { store: FileAttachmentStore; observation: FrameObservation } {
  const folder = mkdtempSync(join(tmpdir(), 'live-cortex-'));
  folders.push(folder);
  const store = new FileAttachmentStore(folder);
  const image = (marker: number): Attachment => store.putAttachment({ representations: [store.putBlob(png(marker), 'image/png')] });
  const roots = [image(1), image(2)];
  const detail = image(3);
  return {
    store,
    observation: {
      id: 'obs-1', sequence: 1, source: 'screen', track: 'screen', timeMs: 1_000, endMs: 1_100,
      timesMs: [1_000, 1_100], roots, detail,
    },
  };
}

function keyOf(store: FileAttachmentStore, observation: FrameObservation): string {
  return prepareObservation(store, observation).key;
}

function observationStream(): { observations: Subscription<FrameObservation, void>; trackEnds: ReturnType<typeof createTrackLifecycle>; emit(observation: FrameObservation): void } {
  const queue = createQueue<FrameObservation, void>();
  return {
    observations: { next: queue.next },
    trackEnds: createTrackLifecycle(),
    emit(observation) { queue.add(observation); },
  };
}

const laterObservation = (observation: FrameObservation, over: Partial<FrameObservation> = {}): FrameObservation => ({
  ...observation,
  id: 'obs-2',
  sequence: 2,
  timeMs: 2_000,
  endMs: 2_100,
  timesMs: [2_000, 2_100],
  ...over,
});

describe('useLiveVisualCortex', () => {
  it('admits an observation from the perception stream, evicts to keep, and resolves waiters', async () => {
    const { store, observation } = storeAndObservation();
    const events: VisualCortexEvent[] = [];
    let appends = 0;
    let seenOpts: { admission?: 'foreground' } | undefined;
    const evictions: number[] = [];
    const evicted = withResolvers<void>();
    const pool = {
      *appendClosedTurnToSpine(_content: string, _entries: unknown, opts?: { admission?: 'foreground' }) {
        appends++;
        seenOpts = opts;
        return { moved: 4, alreadyLive: false, admittedKeys: [keyOf(store, observation)], media: [] };
      },
      *evictOldMedia(keep: number) {
        evictions.push(keep);
        evicted.resolve();
        return { evicted: [], refused: [] };
      },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        keep: 3,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* (o) { return `note ${o.id}`; },
        onEvent: (event) => { events.push(event); },
      });
      stream.emit(observation);
      yield* cortex.waitFor(observation.endMs, observation.track);
      expect(cortex.admittedThrough()).toBe(observation.endMs);
      expect(cortex.admittedThrough(observation.track)).toBe(observation.endMs);
      yield* evicted.operation;
    });
    expect(appends).toBe(1);
    expect(seenOpts).toEqual({ admission: 'foreground' });
    expect(evictions).toEqual([3]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ admission: { kind: 'admitted', alreadyLive: false, moved: 4 }, note: 'note obs-1' });
  });

  it('skips duplicate admission work and still marks the watermark', async () => {
    const { store, observation } = storeAndObservation();
    let evictions = 0;
    const pool = {
      *appendClosedTurnToSpine() {
        return { moved: 0, alreadyLive: true, admittedKeys: [], media: [] };
      },
      *evictOldMedia() {
        evictions++;
        return { evicted: [], refused: [] };
      },
    } as unknown as PoolContext;
    const events: VisualCortexEvent[] = [];
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
        onEvent: (event) => { events.push(event); },
      });
      stream.emit(observation);
      yield* cortex.waitFor(observation.endMs, observation.track);
    });
    expect(evictions).toBe(0);
    expect(events[0]).toMatchObject({ admission: { kind: 'admitted', alreadyLive: true, moved: 0 } });
  });

  it('reports a refused observation, coalesces until the pool commit-safe point, and admits the newest', async () => {
    const { store, observation } = storeAndObservation();
    const newerObservation = laterObservation(observation);
    let attempts = 0;
    const safe = withResolvers<void>();
    const events: VisualCortexEvent[] = [];
    const pool = {
      *whenSpineCommitSafe() { yield* safe.operation; },
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        attempts++;
        if (attempts === 1) throw new ClosedTurnRefused(4, 'spine_held');
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
        onEvent: (event) => { events.push(event); },
      });
      stream.emit(observation);
      for (let i = 0; i < 50 && events.length === 0; i++) yield* sleep(1);
      expect(attempts).toBe(1);
      stream.emit(newerObservation);
      yield* sleep(5);
      expect(attempts).toBe(1);
      safe.resolve();
      yield* cortex.waitFor(newerObservation.endMs, newerObservation.track);
    });
    expect(attempts).toBe(2);
    expect(events.map((event) => event.admission.kind)).toEqual(['refused', 'admitted']);
    expect(events[1]!.observation.id).toBe('obs-2');
  });

  it('forgets track watermarks when the track ends and resolves its waiters as not admitted', async () => {
    const { store, observation } = storeAndObservation();
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
      });
      stream.emit(observation);
      yield* cortex.waitFor(observation.endMs, observation.track);
      expect(cortex.admittedThrough(observation.track)).toBe(observation.endMs);
      stream.trackEnds.end(observation.track);
      for (let i = 0; i < 50 && cortex.admittedThrough(observation.track) !== -Infinity; i++) yield* sleep(1);
      expect(cortex.admittedThrough(observation.track)).toBe(-Infinity);
      const later = laterObservation(observation, { endMs: 3_000, timeMs: 2_900, timesMs: [2_900, 3_000] });
      expect(yield* cortex.waitFor(later.endMs, later.track)).toBe(false);
    });
  });

  it('marks admission before eviction completes', async () => {
    const { store, observation } = storeAndObservation();
    const evictStarted = withResolvers<void>();
    const releaseEvict = withResolvers<void>();
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() {
        evictStarted.resolve();
        yield* releaseEvict.operation;
        return { evicted: [], refused: [] };
      },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
      });
      stream.emit(observation);
      yield* evictStarted.operation;
      const outcome = yield* race([
        scoped(function* () { return yield* cortex.waitFor(observation.endMs, observation.track); }),
        scoped(function* () { yield* sleep(20); return 'timeout' as const; }),
      ]);
      expect(outcome).toBe(true);
      releaseEvict.resolve();
    });
  });

  it('waits on the requested track watermark rather than another track', async () => {
    const { store, observation } = storeAndObservation();
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    const stream = observationStream();
    const cameraLater = laterObservation(observation, { id: 'obs-3', sequence: 3, source: 'camera', track: 'camera', timeMs: 1_500, endMs: 1_600, timesMs: [1_500, 1_600] });
    const screen = laterObservation(observation, { id: 'obs-2', sequence: 2, source: 'screen', track: 'screen', timeMs: 2_000, endMs: 2_100, timesMs: [2_000, 2_100] });
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
      });
      stream.emit(observation);
      stream.emit(screen);
      yield* cortex.waitFor(screen.endMs, screen.track);
      expect(cortex.admittedThrough()).toBe(screen.endMs);
      const blocked = yield* race([
        scoped(function* () { return yield* cortex.waitFor(cameraLater.endMs, cameraLater.track); }),
        scoped(function* () { yield* sleep(20); return 'timeout' as const; }),
      ]);
      expect(blocked).toBe('timeout');
      stream.emit(cameraLater);
      yield* cortex.waitFor(cameraLater.endMs, cameraLater.track);
    });
  });

  it('does not admit an observation for an ended track', async () => {
    const { store, observation } = storeAndObservation();
    let appends = 0;
    const pool = {
      *appendClosedTurnToSpine() {
        appends++;
        return { moved: 4, alreadyLive: false, admittedKeys: [keyOf(store, observation)], media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
      });
      stream.trackEnds.end(observation.track);
      stream.emit(observation);
      const outcome = yield* race([
        scoped(function* () { return yield* cortex.waitFor(observation.endMs, observation.track); }),
        scoped(function* () { yield* sleep(20); return 'timeout' as const; }),
      ]);
      expect(outcome).toBe(false);
    });
    expect(appends).toBe(0);
  });

  it('publishes committed state only for new admissions and closes it on teardown', async () => {
    const { store, observation } = storeAndObservation();
    const newer = laterObservation(observation);
    let calls = 0;
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        calls++;
        if (calls === 1) return { moved: 0, alreadyLive: true, admittedKeys: [], media: [] };
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      let cortex: import('../src/visual-cortex').VisualCortex | undefined;
      yield* scoped(function* () {
        cortex = yield* useLiveVisualCortex({
          pool,
          store,
          observations: stream.observations,
          trackEnds: stream.trackEnds,
          note: function* () { return 'note'; },
        });
        stream.emit(observation);
        yield* cortex.waitFor(observation.endMs, observation.track);
        const quiet = yield* race([
          scoped(function* () { return yield* cortex!.committed.next(); }),
          scoped(function* () { yield* sleep(5); return 'timeout' as const; }),
        ]);
        expect(quiet).toBe('timeout');
        stream.emit(newer);
        yield* cortex.waitFor(newer.endMs, newer.track);
        const committed = yield* cortex.committed.next();
        expect(committed.done).toBe(false);
        if (!committed.done) expect(committed.value.observation.id).toBe(newer.id);
      });
      expect((yield* cortex!.committed.next()).done).toBe(true);
      expect(yield* cortex!.waitFor(9_999, newer.track)).toBe(false);
    });
  });

  it('keeps only the latest unread committed observation per track', async () => {
    const { store, observation } = storeAndObservation();
    const second = laterObservation(observation);
    const third = laterObservation(observation, { id: 'obs-3', sequence: 3, timeMs: 3_000, endMs: 3_100, timesMs: [3_000, 3_100] });
    const camera = laterObservation(observation, { id: 'obs-4', sequence: 4, source: 'camera', track: 'camera', timeMs: 4_000, endMs: 4_100, timesMs: [4_000, 4_100] });
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* useLiveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        trackEnds: stream.trackEnds,
        note: function* () { return 'note'; },
      });
      stream.emit(observation);
      yield* cortex.waitFor(observation.endMs, observation.track);
      stream.emit(second);
      yield* cortex.waitFor(second.endMs, second.track);
      stream.emit(third);
      yield* cortex.waitFor(third.endMs, third.track);
      stream.emit(camera);
      yield* cortex.waitFor(camera.endMs, camera.track);
      const first = yield* cortex.committed.next();
      expect(first.done).toBe(false);
      if (!first.done) expect(first.value.observation.id).toBe(third.id);
      const next = yield* cortex.committed.next();
      expect(next.done).toBe(false);
      if (!next.done) expect(next.value.observation.id).toBe(camera.id);
    });
  });
});
