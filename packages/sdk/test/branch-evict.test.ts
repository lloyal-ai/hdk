/**
 * Branch eviction, ledger and revision surface on the SDK, and the mock's
 * matching refusal order/books.
 */
import { describe, it, expect } from 'vitest';
import { MockSessionContext } from '../src/testing';
import { Branch } from '../src/Branch';
import { MEDIA_MARKER } from '../src/deltas';
import type { MultimodalInput } from '../src/types';

const video = (frames: number, notes?: Array<{ atMs: number; text: string }>): MultimodalInput => ({
  kind: 'video',
  frames: Array.from({ length: frames }, (_, i) => new Uint8Array([i])),
  timestampsMs: Array.from({ length: frames }, (_, i) => i * 250),
  ...(notes ? { notes } : {}),
});

function rig() {
  const ctx = new MockSessionContext({ nCtx: 4096 });
  const parent = Branch.create(ctx as never, 0, {});
  return { ctx, parent };
}

describe('Branch evict / ledger / revision', () => {
  it('evicts an interior text range, books the cost, and exposes revision + ledger', async () => {
    const { ctx, parent } = rig();
    await parent.prefill([1, 2, 3, 4, 5]);
    const child = await parent.fork();
    await child.prefill([6, 7]);
    parent.fastForwardSync(child);

    const before = parent.revision;
    expect(parent.ledger).toEqual([]);
    parent.evictSync(1, 2);
    expect(parent.revision).toBe(before + 1);
    expect(ctx.cellsUsed).toBe(6);
    expect(parent.ledger).toEqual([
      { kind: 'evicted', p0: 1, p1: 2, runs: [] },
    ]);

    const keeper = Branch.create(ctx as never, 0, {});
    await keeper.prefill([9]);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(1);
    keeper.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('records media ledger entries and evicts image rows exactly', async () => {
    const { ctx, parent } = rig();
    await parent.prefill([1, 2]);
    const [r] = await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`look ${MEDIA_MARKER} done`], [[new Uint8Array([1])]],
    );
    expect(r.tokensDecoded).toBeGreaterThan(r.positionAdvance);
    const media = parent.ledger[0];
    expect(media.kind).toBe('media');
    expect(media.runs.length).toBe(1);
    expect(media.runs[0].cells).toBe(ctx.mockImageCells);

    const before = ctx.cellsUsed;
    parent.evictSync(media.p0, media.p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    expect(parent.ledger.map((x) => x.kind)).toEqual(['media', 'evicted']);
  });

  it('counts each marker-separated text fragment so trailing text keeps eviction interior', async () => {
    const { ctx, parent } = rig();
    const [r] = await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`a${MEDIA_MARKER}b`], [[new Uint8Array([1])]],
    );
    const media = parent.ledger.find((x) => x.kind === 'media')!;
    expect(media.p0).toBe(1);
    expect(media.p1).toBe(1 + ctx.mockImagePositions);
    expect(r.tokensDecoded).toBe(2 + ctx.mockImageCells);
    expect(r.positionAdvance).toBe(2 + ctx.mockImagePositions);

    const before = ctx.cellsUsed;
    parent.evictSync(media.p0, media.p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('gives each video frame chunk its own positions and refunds only the evicted chunk', async () => {
    const { ctx, parent } = rig();
    await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`watch ${MEDIA_MARKER} done`], [[video(4)]],
    );
    const media = parent.ledger.filter((x) => x.kind === 'media');
    expect(media).toHaveLength(3);
    expect(media.map((m) => m.runs[0].cells)).toEqual([ctx.mockImageCells, ctx.mockImageCells, ctx.mockImageCells]);
    expect(media[1].p0 - media[0].p0).toBe(ctx.mockImagePositions + Math.ceil('[0m0.00s]'.length / 4));

    const before = ctx.cellsUsed;
    parent.evictSync(media[0].p0, media[0].p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('allows an early video chunk without trailing text while refusing the tail chunk', async () => {
    const { ctx, parent } = rig();
    await ctx._storePrefillMultimodal([parent.handle], [[]], [MEDIA_MARKER], [[video(4)]]);
    const media = parent.ledger.filter((x) => x.kind === 'media');
    expect(media).toHaveLength(3);

    expect(() => parent.evictSync(media[2].p0, media[2].p0 + 1))
      .toThrow(/range reaches the tail of the sequence/);
    const before = ctx.cellsUsed;
    parent.evictSync(media[0].p0, media[0].p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('places a video note at its timestamp instead of after every frame chunk', async () => {
    const { ctx, parent } = rig();
    await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`watch ${MEDIA_MARKER}`],
      [[video(4, [{ atMs: 0, text: ' Speech: "one, two, three"' }])]],
    );
    const media = parent.ledger.filter((x) => x.kind === 'media');
    expect(media).toHaveLength(3);

    // The note joins the first timestamp after frame 0, before the later
    // chunks, so the last chunk is still the tail.
    expect(() => parent.evictSync(media[2].p0, media[2].p0 + 1))
      .toThrow(/range reaches the tail of the sequence/);
    const before = ctx.cellsUsed;
    parent.evictSync(media[0].p0, media[0].p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('keeps a closing video note after the last chunk so the last chunk is interior', async () => {
    const { ctx, parent } = rig();
    await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`watch ${MEDIA_MARKER}`],
      [[video(4, [{ atMs: 1000, text: ' Speech: "one, two, three"' }])]],
    );
    const media = parent.ledger.filter((x) => x.kind === 'media');
    expect(media).toHaveLength(3);

    const before = ctx.cellsUsed;
    parent.evictSync(media[2].p0, media[2].p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('counts the generated Video header and timestamp so a lone video frame is interior', async () => {
    const { ctx, parent } = rig();
    await ctx._storePrefillMultimodal([parent.handle], [[]], [MEDIA_MARKER], [[video(1)]]);
    const media = parent.ledger.find((x) => x.kind === 'media')!;
    expect(media.p0).toBe(Math.ceil('Video:'.length / 4));

    const before = ctx.cellsUsed;
    parent.evictSync(media.p0, media.p0 + 1);
    expect(ctx.cellsUsed).toBe(before - ctx.mockImageCells);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('refuses unmatched media markers before charging or recording media', async () => {
    const { ctx, parent } = rig();
    const before = [ctx.cellsUsed, parent.position, parent.revision, parent.ledger];
    const [tooMany] = await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`one ${MEDIA_MARKER} two ${MEDIA_MARKER}`], [[new Uint8Array([1])]],
    );
    expect(tooMany.error).toMatch(/marker count \(2\) does not match media count \(1\)/);
    expect(tooMany.tokensDecoded).toBe(0);
    expect(tooMany.positionAdvance).toBe(0);
    const [tooFew] = await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [MEDIA_MARKER], [
        [new Uint8Array([1]), new Uint8Array([2])],
      ],
    );
    expect(tooFew.error).toMatch(/marker count \(1\) does not match media count \(2\)/);
    expect([ctx.cellsUsed, parent.position, parent.revision, parent.ledger]).toEqual(before);
    parent.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('returns native defaults for disposed branches and suppresses whole-stream ledgers', async () => {
    const { ctx, parent } = rig();
    await parent.prefill([1, 2]);
    const loser = await parent.fork();
    await loser.prefill([3]);
    ctx._storeRetainOnly(loser.handle);
    expect(ctx._branchRevision(parent.handle)).toBe(0);
    expect(ctx._branchLedger(parent.handle)).toEqual([]);

    const whole = new MockSessionContext({ nCtx: 4096, embeddings: true });
    const h = whole._branchCreate(0);
    await whole._storePrefillMultimodal([h], [[]], [`look ${MEDIA_MARKER}`], [[new Uint8Array([1])]]);
    expect(whole._branchLedger(h)).toEqual([]);
    whole._branchPrune(h);
    expect(whole.cellsUsed).toBe(0);
  });

  it('treats an M-RoPE image at the tail as the tail cell, not position-1', async () => {
    const { ctx, parent } = rig();
    await parent.prefill([1, 2]);
    await ctx._storePrefillMultimodal(
      [parent.handle], [[]], [`look ${MEDIA_MARKER}`], [[new Uint8Array([1])]],
    );
    const media = parent.ledger[0];
    const before = [ctx.cellsUsed, parent.revision, parent.ledger];
    expect(() => parent.evictSync(media.p0, media.p0 + 1)).toThrow(/range reaches the tail of the sequence/);
    expect([ctx.cellsUsed, parent.revision, parent.ledger]).toEqual(before);

    const trailing = rig();
    await trailing.parent.prefill([1, 2]);
    const [r] = await trailing.ctx._storePrefillMultimodal(
      [trailing.parent.handle], [[]], [`look ${MEDIA_MARKER} done`], [[new Uint8Array([1])]],
    );
    const media2 = trailing.parent.ledger[0];
    const cellsBefore = trailing.ctx.cellsUsed;
    trailing.parent.evictSync(media2.p0, media2.p0 + 1);
    expect(trailing.ctx.cellsUsed).toBe(cellsBefore - media2.runs[0].cells);
    expect(r.tokensDecoded).toBeGreaterThan(0);
  });

  it('refuses non-integer, non-finite and out-of-range positions and handles', async () => {
    const { ctx, parent } = rig();
    await parent.prefill([1, 2, 3]);
    const bad: Array<[number, number]> = [
      [Number.NaN, 1],
      [0.5, 1],
      [1, 1.5],
      [4294967297, 4294967298],
      [0, Number.POSITIVE_INFINITY],
    ];
    for (const [p0, p1] of bad) {
      expect(() => parent.evictSync(p0, p1)).toThrow(/positions must be finite 32-bit integers/);
    }
    expect(() => (ctx as unknown as { _branchEvict(h: number, p0: number, p1: number): void })
      ._branchEvict(4294967297, 1, 2)).toThrow(/handle must be a 32-bit unsigned integer/);
    parent.pruneSync();
  });

  it('reports no maxPosition for an unoccupied branch at a nonzero floor and for a pruned branch', async () => {
    const ctx = new MockSessionContext({ nCtx: 4096 });
    const root = Branch.create(ctx as never, 7, {});
    expect(root.maxPosition).toBe(-1);
    await root.prefill([1, 2]);
    expect(root.maxPosition).toBe(8);
    const handle = root.handle;
    root.pruneSync();
    expect(ctx._branchMaxPosition(handle)).toBe(-1);
  });

  it('mirrors floor refusal and retainOnly books', async () => {
    const ctx = new MockSessionContext({ nCtx: 4096 });
    const root = Branch.create(ctx as never, 7, {});
    await root.prefill([1, 2]);
    expect(ctx.cellsUsed).toBe(2);
    expect(() => root.evictSync(6, 8)).toThrow(/below the branch's owned prefix/);
    root.evictSync(7, 8);
    expect(ctx.cellsUsed).toBe(1);

    const child = await root.fork();
    await child.prefill([3]);
    expect(ctx.cellsUsed).toBe(2);
    ctx._storeRetainOnly(child.handle);
    expect(ctx._branchIsActive(root.handle)).toBe(false);
    expect(root.children).toEqual([]);
    expect(child.forkHead).toBe(0);
    expect(ctx.cellsUsed).toBe(2);
    child.pruneSync();
    expect(ctx.cellsUsed).toBe(0);
  });

  it('mirrors the refusal order and changes nothing on refusal', async () => {
    const { ctx, parent } = rig();
    await parent.prefill([1, 2, 3, 4]);
    const child = await parent.fork();
    const before = [parent.revision, ctx.cellsUsed, parent.ledger];

    expect(() => parent.evictSync(-1, 1)).toThrow(/requires p0 >= 0 and p1 > p0/);
    expect(() => parent.evictSync(1, 1)).toThrow(/requires p0 >= 0 and p1 > p0/);
    expect(() => parent.evictSync(1, 2)).toThrow(/a live child shares cells in the range/);
    expect(() => parent.evictSync(4, 5)).toThrow(/range reaches the tail of the sequence/);
    expect([parent.revision, ctx.cellsUsed, parent.ledger]).toEqual(before);
    child.pruneSync();
    parent.pruneSync();
  });
});
