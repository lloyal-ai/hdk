import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'effection';
import { SpineCommitRefused } from '@lloyal-labs/lloyal-agents';
import type { PoolContext } from '@lloyal-labs/lloyal-agents';
import { attachmentId, asAttachment, composeVideo, representationsOf } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { liveVisualAttention, prepareSnapshot } from '../src/visual';
import type { PerceptionSnapshot } from '../src/hot-window';
import { VisualEvidence } from '../src/evidence';
import { HotWindow } from '../src/hot-window';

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
    expect(prepared.entries).toHaveLength(1);
    expect(prepared.entries[0]!.input).toMatchObject({ kind: 'video', timestampsMs: [0, 100], timestampIntervalMs: 0 });
    expect(prepared.entries[0]!.input).toHaveProperty('frames');
    expect((prepared.entries[0]!.input as { frames: Uint8Array[] }).frames).toEqual([png(1), png(2)]);
    expect(prepared.entries[0]!.attachments).toEqual([...roots, detail]);
    expect(prepared.entries[0]!.detailId).toBe(attachmentId(detail));
  });

  it('reads each frame blob once while checking and materializing the snapshot', () => {
    const { store, roots, detail } = storeAndRoots();
    const reads = new Map<string, number>();
    const originalGet = store.get.bind(store);
    store.get = (digest: string) => {
      reads.set(digest, (reads.get(digest) ?? 0) + 1);
      return originalGet(digest);
    };
    prepareSnapshot(store, snapshotOf(roots, detail));
    for (const root of roots) {
      const rep = representationsOf(store.getManifest(root.digest)!).find((d) => d.mediaType === 'image/png')!;
      expect(reads.get(rep.digest)).toBe(1);
    }
  });

  it('keeps a single frame as a plain image input', () => {
    const { store, roots, detail } = storeAndRoots();
    const prepared = prepareSnapshot(store, snapshotOf([roots[0]!], detail));
    expect(prepared.entries).toHaveLength(1);
    expect(prepared.entries[0]!.input).toBeInstanceOf(Uint8Array);
    expect(prepared.entries[0]!.attachments).toEqual([roots[0]!, detail]);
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

const reportingEvidence = new VisualEvidence(new HotWindow());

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

  it('reports staged roots and detail ids once when a snapshot repeats a key', async () => {
    const { store, roots, detail } = storeAndRoots();
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string; attachments?: readonly Attachment[] }[]) {
        return { moved: 4, alreadyLive: false, admittedKeys: [entries[0]!.mediaKey!], media: [] };
      },
    } as unknown as PoolContext;
    const snap = snapshotOf(roots, detail);
    const repeated = { ...snap, observations: [snap.observations[0]!, snap.observations[0]!] };
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store, evidence: reportingEvidence });
      const admitted = yield* visual.admitSnapshot(repeated, 'a frame');
      expect(admitted.kind).toBe('admitted');
      if (admitted.kind === 'admitted') {
        expect(admitted.roots).toEqual([...roots, detail]);
        expect(admitted.detailIds).toEqual([attachmentId(detail)]);
      }
    });
  });

  it('returns admitted/refused/empty outcomes and carries entries on the committed request', async () => {
    const { store, roots, detail } = storeAndRoots();
    const requests: Array<readonly { mediaKey?: string; attachments?: readonly Attachment[] }[]> = [];
    let refuse = false;
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string; attachments?: readonly Attachment[] }[]) {
        if (refuse) throw new SpineCommitRefused('pressure');
        requests.push(entries);
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((e) => e.mediaKey ? [e.mediaKey] : []), media: [] };
      },
    } as unknown as PoolContext;

    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store, evidence: reportingEvidence });
      const admitted = yield* visual.admitSnapshot(snapshotOf(roots, detail), 'a frame');
      expect(admitted.kind).toBe('admitted');
      if (admitted.kind === 'admitted') {
        expect(admitted.moved).toBe(4);
        expect(admitted.roots).toEqual([...roots, detail]);
      }
      expect(requests).toHaveLength(1);
      expect(requests[0]).toHaveLength(1);
      expect(requests[0]![0]).toEqual({ input: expect.anything(), attachments: [...roots, detail], mediaKey: expect.any(String) });
      expect((yield* visual.admitSnapshot(undefined, 'nothing')).kind).toBe('empty');
      refuse = true;
      const refused = yield* visual.admitSnapshot({ ...snapshotOf(roots, detail), observations: [{ ...snapshotOf(roots, detail).observations[0]!, id: 'obs-2', sequence: 2, timeMs: 2_000, endMs: 2_100, timesMs: [2_000, 2_100] }] }, 'a frame');
      expect(refused.kind).toBe('refused');
      expect(requests).toHaveLength(1);
    });
  });

  it('reports admitted snapshots to the evidence lifecycle for cursor advancement', async () => {
    const { store, roots, detail } = storeAndRoots();
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        return { moved: 4, alreadyLive: false, admittedKeys: entries.flatMap((e) => e.mediaKey ? [e.mediaKey] : []), media: [] };
      },
    } as unknown as PoolContext;
    let committed: PerceptionSnapshot | undefined;
    const evidence = new VisualEvidence(new HotWindow());
    const commit = evidence.commit.bind(evidence);
    evidence.commit = (snapshot: PerceptionSnapshot) => { committed = snapshot; commit(snapshot); };
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store, evidence });
      const snap = snapshotOf(roots, detail);
      yield* visual.admitSnapshot(snap, 'a frame');
      expect(committed).toBe(snap);
    });
  });

  it('skips an already-live snapshot and re-admits after liveness clears', async () => {
    const { store, roots, detail } = storeAndRoots();
    const live = new Set<string>();
    let appends = 0;
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        const fresh = entries.filter((entry) => !entry.mediaKey || !live.has(entry.mediaKey));
        if (fresh.length === 0) return { moved: 2, alreadyLive: true, admittedKeys: [], media: [] };
        appends++;
        for (const entry of fresh) if (entry.mediaKey) live.add(entry.mediaKey);
        return { moved: 8, alreadyLive: false, admittedKeys: fresh.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
    } as unknown as PoolContext;
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store, evidence: reportingEvidence });
      const snap = snapshotOf(roots, detail);
      const first = yield* visual.admitSnapshot(snap, 'frame');
      const second = yield* visual.admitSnapshot(snap, 'frame');
      expect(first.kind).toBe('admitted');
      if (first.kind === 'admitted') expect(first.moved).toBe(8);
      expect(second.kind).toBe('admitted');
      if (second.kind === 'admitted') {
        expect(second.moved).toBe(2);
        expect(second.alreadyLive).toBe(true);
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

  it('lets the pool dedupe per observation across overlapping snapshots and stage only fresh observations', async () => {
    const { store, roots, detail } = storeAndRoots();
    const live = new Set<string>();
    let appends = 0;
    const pool = {
      *appendClosedTurnToSpine(_content: string, entries: readonly { mediaKey?: string }[]) {
        const fresh = entries.filter((entry) => !entry.mediaKey || !live.has(entry.mediaKey));
        if (fresh.length === 0) return { moved: 3, alreadyLive: true, admittedKeys: [], media: [] };
        appends++;
        for (const entry of fresh) if (entry.mediaKey) live.add(entry.mediaKey);
        return { moved: 9, alreadyLive: false, admittedKeys: fresh.flatMap((entry) => entry.mediaKey ? [entry.mediaKey] : []), media: [] };
      },
    } as unknown as PoolContext;
    const first = snapshotOf(roots, detail);
    const second = {
      ...first,
      observations: [{
        ...first.observations[0]!,
        id: 'obs-2', sequence: 2, timeMs: 2_000, endMs: 2_100,
        timesMs: [2_000, 2_100], roots: [roots[1]!, roots[0]!], detail,
      }],
    } satisfies PerceptionSnapshot;
    const both = { ...first, observations: [first.observations[0]!, second.observations[0]!] } satisfies PerceptionSnapshot;

    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store, evidence: reportingEvidence });
      expect((yield* visual.admitSnapshot(both, 'both')).kind).toBe('admitted');
      expect(appends).toBe(1);
      const overlapping = yield* visual.admitSnapshot(second, 'reused');
      expect(overlapping.kind).toBe('admitted');
      if (overlapping.kind === 'admitted') {
        expect(overlapping.alreadyLive).toBe(true);
        expect(overlapping.moved).toBe(3);
        expect(overlapping.roots).toEqual([]);
        expect(overlapping.detailIds).toEqual([]);
      }
      expect(appends).toBe(1);
    });
  });

  it('passes the reused note to the pool when every observation is already live', async () => {
    const { store, roots, detail } = storeAndRoots();
    let seen: { content: string; reused?: string } | undefined;
    const pool = {
      *appendClosedTurnToSpine(content: string, _entries: unknown, opts?: { alreadyLiveContent?: string }) {
        seen = { content, ...(opts?.alreadyLiveContent !== undefined ? { reused: opts.alreadyLiveContent } : {}) };
        return { moved: 2, alreadyLive: true, admittedKeys: [], media: [] };
      },
    } as unknown as PoolContext;
    await run(function* () {
      const visual = yield* liveVisualAttention({ pool, store, evidence: reportingEvidence });
      yield* visual.admitSnapshot(snapshotOf(roots, detail), 'full note', { alreadyLiveNote: 'short note' });
    });
    expect(seen).toEqual({ content: 'full note', reused: 'short note' });
  });

});
