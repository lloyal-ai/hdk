/**
 * Branch eviction, ledger and revision surface on the SDK, and the mock's
 * matching refusal order/books.
 */
import { describe, it, expect } from 'vitest';
import { MockSessionContext } from '../src/testing';
import { Branch } from '../src/Branch';
import { MEDIA_MARKER } from '../src/deltas';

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
      [parent.handle], [[]], [`look ${MEDIA_MARKER}`], [[new Uint8Array([1])]],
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
