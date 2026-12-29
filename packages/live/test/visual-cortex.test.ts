import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQueue, run, sleep, withResolvers } from 'effection';
import type { Subscription } from 'effection';
import { ClosedTurnRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { liveVisualCortex } from '../src/visual-cortex';
import { prepareObservation } from '../src/visual';
import type { VisualCortexEvent } from '../src/visual-cortex';
import type { FrameObservation } from '../src/hot-window';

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

function observationStream(): { observations: Subscription<FrameObservation, void>; emit(observation: FrameObservation): void } {
  const queue = createQueue<FrameObservation, void>();
  return {
    observations: { next: queue.next },
    emit(observation) { queue.add(observation); },
  };
}

describe('liveVisualCortex', () => {
  it('admits an observation from the perception stream, evicts to keep, and resolves waiters', async () => {
    const { store, observation } = storeAndObservation();
    const events: VisualCortexEvent[] = [];
    let appends = 0;
    const evictions: number[] = [];
    const pool = {
      *appendClosedTurnToSpine() {
        appends++;
        return { moved: 4, alreadyLive: false, admittedKeys: [keyOf(store, observation)], media: [] };
      },
      *evictOldMedia(keep: number) {
        evictions.push(keep);
        return { evicted: [], refused: [] };
      },
    } as unknown as PoolContext;
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* liveVisualCortex({
        pool,
        store,
        keep: 3,
        observations: stream.observations,
        note: function* (o) { return `note ${o.id}`; },
        onEvent: (event) => { events.push(event); },
      });
      stream.emit(observation);
      yield* cortex.waitFor(observation.endMs);
      expect(cortex.admittedThrough()).toBe(observation.endMs);
    });
    expect(appends).toBe(1);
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
      const cortex = yield* liveVisualCortex({
        pool,
        store,
        observations: stream.observations,
        note: function* () { return 'note'; },
        onEvent: (event) => { events.push(event); },
      });
      stream.emit(observation);
      yield* cortex.waitFor(observation.endMs);
    });
    expect(evictions).toBe(0);
    expect(events[0]).toMatchObject({ admission: { kind: 'admitted', alreadyLive: true, moved: 0 } });
  });

  it('validates keep and coalesces a refused observation until the pool safe point', async () => {
    const { store, observation } = storeAndObservation();
    const newerObservation = { ...observation, id: 'obs-2', sequence: 2, timeMs: 2_000, endMs: 2_100, timesMs: [2_000, 2_100] };
    let attempts = 0;
    let safe = withResolvers<void>();
    const events: VisualCortexEvent[] = [];
    const pool = {
      *whenSpineCommitSafe() { yield* safe.operation; },
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        attempts++;
        if (attempts === 1) throw new ClosedTurnRefused(4);
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
      *evictOldMedia() { return { evicted: [], refused: [] }; },
    } as unknown as PoolContext;
    await expect(run(function* () {
      yield* liveVisualCortex({
        pool,
        store,
        keep: -1,
        observations: observationStream().observations,
        note: function* () { return 'note'; },
      });
    })).rejects.toThrow(RangeError);
    const stream = observationStream();
    await run(function* () {
      const cortex = yield* liveVisualCortex({
        pool,
        store,
        observations: stream.observations,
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
      yield* cortex.waitFor(newerObservation.endMs);
    });
    expect(attempts).toBe(2);
    expect(events.map((event) => event.admission.kind)).toEqual(['refused', 'admitted']);
    expect(events[1]!.observation.id).toBe('obs-2');
  });
});
