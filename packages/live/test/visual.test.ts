import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'effection';
import { ClosedTurnRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import { attachmentId, asAttachment, composeVideo, representationsOf } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { liveVisualAttention, prepareObservation } from '../src/visual';
import type { FrameObservation } from '../src/hot-window';

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const png = (marker = 0): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, marker]);

function storeAndRoots(): { store: FileAttachmentStore; roots: Attachment[]; detail: Attachment } {
  const folder = mkdtempSync(join(tmpdir(), 'live-visual-'));
  folders.push(folder);
  const store = new FileAttachmentStore(folder);
  const image = (marker: number): Attachment => store.putAttachment({ representations: [store.putBlob(png(marker), 'image/png')] });
  return { store, roots: [image(1), image(2)], detail: image(3) };
}

const observationOf = (roots: readonly Attachment[], detail: Attachment, over: Partial<FrameObservation> = {}): FrameObservation => ({
  id: 'obs-1', sequence: 1, source: 'screen', track: 'screen', timeMs: 1_000, endMs: 1_100,
  timesMs: roots.map((_, i) => 1_000 + i * 100), roots, detail,
  ...over,
});

describe('prepareObservation', () => {
  it('materializes a frame group as one relative-timeline video input', () => {
    const { store, roots, detail } = storeAndRoots();
    const prepared = prepareObservation(store, observationOf(roots, detail));
    expect(prepared.input).toMatchObject({ kind: 'video', timestampsMs: [0, 100], timestampIntervalMs: 0 });
    expect(prepared.input).toHaveProperty('frames');
    expect((prepared.input as { frames: Uint8Array[] }).frames).toEqual([png(1), png(2)]);
    expect(prepared.attachments).toEqual([...roots, detail]);
    expect(prepared.detailId).toBe(attachmentId(detail));
  });

  it('reads each frame blob once while checking and materializing the observation', () => {
    const { store, roots, detail } = storeAndRoots();
    const reads = new Map<string, number>();
    const originalGet = store.get.bind(store);
    store.get = (digest: string) => {
      reads.set(digest, (reads.get(digest) ?? 0) + 1);
      return originalGet(digest);
    };
    prepareObservation(store, observationOf(roots, detail));
    for (const root of roots) {
      const rep = representationsOf(store.getManifest(root.digest)!).find((d) => d.mediaType === 'image/png')!;
      expect(reads.get(rep.digest)).toBe(1);
    }
  });

  it('keeps a single frame as a plain image input', () => {
    const { store, roots, detail } = storeAndRoots();
    const prepared = prepareObservation(store, observationOf([roots[0]!], detail));
    expect(prepared.input).toBeInstanceOf(Uint8Array);
    expect(prepared.attachments).toEqual([roots[0]!, detail]);
  });

  it('throws when a root or detail root was not in the store', () => {
    const { store, roots, detail } = storeAndRoots();
    const missing = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'c'.repeat(64)}`, size: 1 })!;
    expect(() => prepareObservation(store, observationOf([missing], detail))).toThrow();
    expect(() => prepareObservation(store, observationOf(roots, missing))).toThrow();
  });

  it('rejects surplus timestamps even on a single-frame observation', () => {
    const { store, roots, detail } = storeAndRoots();
    expect(() => prepareObservation(store, observationOf([roots[0]!], detail, { timesMs: [1_000, 1_100] }))).toThrow(/one time per root/);
  });

  it('rejects video manifests used as frame or detail roots', async () => {
    const { store, roots, detail } = storeAndRoots();
    const video = await composeVideo(store, {
      frames: [{ root: roots[0]!, tMs: 0 }, { root: roots[1]!, tMs: 100 }],
      sampling: { fps: 4, timestampIntervalMs: 0, maxFrames: 64 }, durationMs: 100,
    });
    expect(() => prepareObservation(store, observationOf([video], detail))).toThrow();
    expect(() => prepareObservation(store, observationOf(roots, video))).toThrow();
  });
});

describe('liveVisualAttention', () => {
  it('returns admitted/refused outcomes and carries the observation on the committed request', async () => {
    const { store, roots, detail } = storeAndRoots();
    const requests: Array<readonly { mediaKey?: string; attachments?: readonly Attachment[] }[]> = [];
    let refuse = false;
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string; attachments?: readonly Attachment[] }[]) {
        if (refuse) throw new ClosedTurnRefused(10, 'pressure_init');
        requests.push(entries);
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((e) => e.mediaKey ? [e.mediaKey] : []), media: [] };
      },
    } as unknown as PoolContext;

    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store });
      const admitted = yield* visual.admitObservation(observationOf(roots, detail), 'a frame');
      expect(admitted.kind).toBe('admitted');
      if (admitted.kind === 'admitted') {
        expect(admitted.moved).toBe(4);
        expect(admitted.roots).toEqual([...roots, detail]);
        expect(admitted.detailIds).toEqual([attachmentId(detail)]);
      }
      expect(requests).toHaveLength(1);
      expect(requests[0]).toHaveLength(1);
      expect(requests[0]![0]).toEqual({ input: expect.anything(), attachments: [...roots, detail], mediaKey: expect.any(String) });
      refuse = true;
      const refused = yield* visual.admitObservation(observationOf(roots, detail, { id: 'obs-2', sequence: 2, timeMs: 2_000, endMs: 2_100, timesMs: [2_000, 2_100] }), 'a frame');
      expect(refused).toEqual({ kind: 'refused', reason: 'pressure_init' });
      expect(requests).toHaveLength(1);
    });
  });

  it('reports an already-live observation without staging roots', async () => {
    const { store, roots, detail } = storeAndRoots();
    const pool = {
      *appendClosedTurnToSpine() {
        return { moved: 0, alreadyLive: true, admittedKeys: [], media: [] };
      },
    } as unknown as PoolContext;
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store });
      const outcome = yield* visual.admitObservation(observationOf(roots, detail), 'a frame');
      expect(outcome).toEqual({
        kind: 'admitted', alreadyLive: true, moved: 0, roots: [], detailIds: [], media: [],
      });
    });
  });

  it('uses one liveness key per observation and changes it with the observation content', async () => {
    const { store, roots, detail } = storeAndRoots();
    const keys: string[] = [];
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        keys.push(entries[0]!.mediaKey!);
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((e) => e.mediaKey ? [e.mediaKey] : []), media: [] };
      },
    } as unknown as PoolContext;
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store });
      yield* visual.admitObservation(observationOf(roots, detail), 'a frame');
      yield* visual.admitObservation(observationOf(roots, detail), 'a frame');
      yield* visual.admitObservation(observationOf(roots, detail, { id: 'obs-2', sequence: 2, timeMs: 2_000, endMs: 2_100, timesMs: [2_000, 2_100] }), 'a frame');
    });
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
