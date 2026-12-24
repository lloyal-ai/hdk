import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'effection';
import { ClosedTurnRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import { attachmentId, asAttachment, composeVideo } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { liveVisualAttention, prepareSnapshot } from '../src/visual';
import type { PerceptionSnapshot } from '../src/hot-window';

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const png = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);

function storeAndRoots(): { store: FileAttachmentStore; roots: Attachment[]; detail: Attachment } {
  const folder = mkdtempSync(join(tmpdir(), 'live-visual-'));
  folders.push(folder);
  const store = new FileAttachmentStore(folder);
  const image = (): Attachment => store.putAttachment({ representations: [store.putBlob(png(), 'image/png')] });
  return { store, roots: [image(), image()], detail: image() };
}

const snapshotOf = (roots: readonly Attachment[], detail: Attachment): PerceptionSnapshot => ({
  source: 'screen',
  window: { startMs: 0, endMs: 2_000 },
  observations: [{
    id: 'obs-1', sequence: 1, source: 'screen', track: 'screen', timeMs: 1_000, endMs: 1_100,
    timesMs: roots.map((_, i) => 1_000 + i * 100), roots, detail,
  }],
  transcripts: [],
  moments: [],
});

describe('prepareSnapshot', () => {
  it('materializes a frame group as one relative-timeline video input', () => {
    const { store, roots, detail } = storeAndRoots();
    const prepared = prepareSnapshot(store, snapshotOf(roots, detail));
    expect(prepared.inputs).toHaveLength(1);
    expect(prepared.inputs[0]).toMatchObject({ kind: 'video', timestampsMs: [0, 100], timestampIntervalMs: 0 });
    expect(prepared.inputs[0]).toHaveProperty('frames');
    expect(prepared.roots).toEqual([...roots, detail]);
    expect(prepared.detailIds).toEqual([attachmentId(detail)]);
  });

  it('keeps a single frame as a plain image input', () => {
    const { store, roots, detail } = storeAndRoots();
    const prepared = prepareSnapshot(store, snapshotOf([roots[0]!], detail));
    expect(prepared.inputs).toHaveLength(1);
    expect(prepared.inputs[0]).toBeInstanceOf(Uint8Array);
    expect(prepared.roots).toEqual([roots[0]!, detail]);
  });

  it('throws when a root or detail root was not in the store', () => {
    const { store, roots, detail } = storeAndRoots();
    const missing = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'c'.repeat(64)}`, size: 1 })!;
    expect(() => prepareSnapshot(store, snapshotOf([missing], detail))).toThrow();
    expect(() => prepareSnapshot(store, snapshotOf(roots, missing))).toThrow();
  });

  it('rejects surplus timestamps even on a single-frame observation', () => {
    const { store, roots, detail } = storeAndRoots();
    const bad = snapshotOf([roots[0]!], detail);
    const surplus = { ...bad, observations: [{ ...bad.observations[0]!, timesMs: [1_000, 1_100] }] };
    expect(() => prepareSnapshot(store, surplus)).toThrow(/one time per root/);
  });
});

describe('liveVisualAttention', () => {
  it('rejects video manifests used as frame or detail roots', async () => {
    const { store, roots, detail } = storeAndRoots();
    const video = await composeVideo(store, {
      frames: [{ root: roots[0]!, tMs: 0 }, { root: roots[1]!, tMs: 100 }],
      sampling: { fps: 4, timestampIntervalMs: 0, maxFrames: 64 }, durationMs: 100,
    });
    expect(() => prepareSnapshot(store, snapshotOf([video], detail))).toThrow();
    expect(() => prepareSnapshot(store, snapshotOf(roots, video))).toThrow();
  });

  it('returns admitted/refused/empty outcomes and carries roots on the committed request', async () => {
    const { store, roots, detail } = storeAndRoots();
    const requests: Array<{ attachments?: readonly Attachment[]; mediaKey?: string }> = [];
    const live = new Set<string>();
    let refuse = false;
    const pool = {
      *appendClosedTurnToSpine(_content: string, _inputs: readonly unknown[], opts?: { attachments?: readonly Attachment[]; mediaKey?: string }) {
        if (refuse) throw new ClosedTurnRefused(10);
        if (opts?.mediaKey && live.has(opts.mediaKey)) return { moved: 0, alreadyLive: true };
        requests.push(opts ?? {});
        if (opts?.mediaKey) live.add(opts.mediaKey);
        return { moved: 4, alreadyLive: false };
      },
    } as unknown as PoolContext;

    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store });
      const admitted = yield* visual.admitSnapshot(snapshotOf(roots, detail), 'a frame');
      expect(admitted.kind).toBe('admitted');
      if (admitted.kind === 'admitted') {
        expect(admitted.moved).toBe(4);
        expect(admitted.roots).toEqual([...roots, detail]);
      }
      expect(requests).toEqual([{ attachments: [...roots, detail], mediaKey: expect.any(String) }]);
      expect((yield* visual.admitSnapshot(undefined, 'nothing')).kind).toBe('empty');
      refuse = true;
      const refused = yield* visual.admitSnapshot({ ...snapshotOf(roots, detail), observations: [{ ...snapshotOf(roots, detail).observations[0]!, id: 'obs-2', sequence: 2, timeMs: 2_000, endMs: 2_100, timesMs: [2_000, 2_100] }] }, 'a frame');
      expect(refused.kind).toBe('refused');
      expect(requests).toHaveLength(1);
    });
  });

  it('skips an already-live snapshot and re-admits after liveness clears', async () => {
    const { store, roots, detail } = storeAndRoots();
    const live = new Set<string>();
    let appends = 0;
    const pool = {
      *appendClosedTurnToSpine(_content: string, _inputs: readonly unknown[], opts?: { mediaKey?: string }) {
        if (opts?.mediaKey && live.has(opts.mediaKey)) return { moved: 0, alreadyLive: true };
        appends++;
        if (opts?.mediaKey) live.add(opts.mediaKey);
        return { moved: 8, alreadyLive: false };
      },
    } as unknown as PoolContext;
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store });
      const snap = snapshotOf(roots, detail);
      const first = yield* visual.admitSnapshot(snap, 'frame');
      const second = yield* visual.admitSnapshot(snap, 'frame');
      expect(first.kind).toBe('admitted');
      if (first.kind === 'admitted') expect(first.moved).toBe(8);
      expect(second.kind).toBe('admitted');
      if (second.kind === 'admitted') {
        expect(second.moved).toBe(0);
        expect(second.roots).toEqual([]);
        expect(second.detailIds).toEqual([]);
      }
      expect(appends).toBe(1);
      live.clear();
      const third = yield* visual.admitSnapshot(snap, 'frame');
      expect(third.kind).toBe('admitted');
      expect(appends).toBe(2);
    });
  });

});
