/**
 * `admitted(descriptors)` — the wire's attachment claims checked once, for
 * every product. A descriptor arrives from a client as JSON: a CLAIM about
 * content, not a fact. Three questions, in order: is it even the kind of thing
 * that can be a root (`asAttachment`); is the content really in the store
 * (`materialize`, the check no client can answer for itself); and, when any of
 * it is pixels, is the `vision` service configured — the one refusal every
 * unconfigured service gives. A fourth, when the harness sets one: does the
 * turn's media fit the share of the context it may fill. A refusal moves
 * nothing.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { run } from 'effection';
import { Attachments, Ctx } from '@lloyal-labs/lloyal-agents';
import { MockSessionContext } from '../../sdk/src/testing.js';
import { Services } from '../src/services';
import { FileAttachmentStore, createContentIngress } from '@lloyal-labs/media/node';
import { composeVideo } from '@lloyal-labs/media';
import { buildUserDeltaMultimodal, deltaCells } from '@lloyal-labs/sdk';
import { attachmentSettings } from '../src/config';
import { admitted } from '../src/admitted';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function plant() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'admitted-'));
  const store = new FileAttachmentStore(folder);
  const image = store.putAttachment({ representations: [store.putBlob(PNG, 'image/png')] });
  const document = store.putAttachment({
    representations: [store.putBlob(new TextEncoder().encode('page one'), 'text/plain')],
  });
  return { store, image, document, folder };
}

function* withContexts(store: FileAttachmentStore, vision: boolean) {
  yield* Attachments.set(store);
  yield* Services.set(vision ? { vision: { artifact: '/models/vision/projector.gguf' } } : {});
}

describe('admitted', () => {
  it('nothing claimed: nothing admitted, nothing refused', async () => {
    const { store } = plant();
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([]);
    });
    expect(out).toEqual({ roots: [], bitmaps: [], projected: [], videos: [] });
  });

  it('a descriptor that is not the kind of thing that can be a root is refused', async () => {
    const { store } = plant();
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([{ digest: 'not-a-digest', mediaType: 'image/png', size: 1 }]);
    });
    expect(out).toHaveProperty('refused');
    expect((out as { refused: string }).refused).toMatch(/admitted/);
  });

  it('a document whose text representation blob is gone is refused', async () => {
    const { store, document, folder } = plant();
    const manifest = store.getManifest(document.digest)!;
    const text = manifest.layers[0]!;
    const file = path.join(folder, 'blobs', 'sha256', text.digest.slice('sha256:'.length));
    fs.rmSync(file);
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([document]);
    });
    expect(out).toHaveProperty('refused');
    expect((out as { refused: string }).refused).toMatch(/read .* back/);
  });

  it('a document whose config blob is gone is refused', async () => {
    const { store, document, folder } = plant();
    const manifest = store.getManifest(document.digest)!;
    const file = path.join(folder, 'blobs', 'sha256', manifest.config.digest.slice('sha256:'.length));
    fs.rmSync(file);
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([document]);
    });
    expect(out).toHaveProperty('refused');
  });

  it('an audio root whose audio blob is gone is refused', async () => {
    const { store, folder } = plant();
    const audio = store.putAttachment({
      representations: [store.putBlob(new Uint8Array([1, 2, 3]), 'audio/wav')],
      config: { mediaType: 'application/vnd.lloyal.audio.v1+json', bytes: new TextEncoder().encode('{}') },
    });
    const manifest = store.getManifest(audio.digest)!;
    const file = path.join(folder, 'blobs', 'sha256', manifest.layers[0]!.digest.slice('sha256:'.length));
    fs.rmSync(file);
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([audio]);
    });
    expect(out).toHaveProperty('refused');
  });

  it('a well-formed root the store does not hold is refused, saying it could not be read back', async () => {
    const { store, image } = plant();
    const forged = { ...image, digest: 'sha256:' + '0'.repeat(64) };
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([forged]);
    });
    expect((out as { refused: string }).refused).toMatch(/read .* back/);
  });

  it('an image is a root, a bitmap and a projection; a document is a root only', async () => {
    const { store, image, document } = plant();
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([image, document]);
    });
    if ('refused' in out) throw new Error(out.refused);
    expect(out.roots.map((r) => r.digest)).toEqual([image.digest, document.digest]);
    expect(out.bitmaps).toHaveLength(1);
    expect(out.bitmaps[0]).toEqual(PNG);
    expect(out.projected.map((r) => r.digest)).toEqual([image.digest]);
  });

  it('a video is one input and named among the videos, so a harness can say how to cite it', async () => {
    const { store, image } = plant();
    const ingress = createContentIngress(store);
    const frames = await Promise.all(['frame-00.png', 'frame-01.png'].map(async (name, i) => ({
      root: await ingress.ingest(new Uint8Array(fs.readFileSync(path.join(__dirname, '../../media/test/fixtures/video', name)))),
      tMs: i * 250,
    })));
    const video = await composeVideo(store, { frames, sampling: { fps: 4, timestampIntervalMs: 5000, maxFrames: 64 }, durationMs: 500 });
    const out = await run(function* () {
      yield* withContexts(store, true);
      return yield* admitted([image, video]);
    });
    if ('refused' in out) throw new Error(out.refused);
    expect(out.bitmaps).toHaveLength(2);
    expect(out.bitmaps[1]).toMatchObject({ kind: 'video', timestampsMs: [0, 250] });
    expect(out.videos.map((r) => r.digest)).toEqual([video.digest]);
  });

  it('pixels need sight: an image is refused where vision is not configured, naming the block; a document is not', async () => {
    const { store, image, document } = plant();
    const [seen, blind] = await run(function* () {
      yield* withContexts(store, false);
      return [yield* admitted([document]), yield* admitted([image])];
    });
    if ('refused' in seen) throw new Error(seen.refused);
    expect(seen.roots).toHaveLength(1);
    expect(seen.bitmaps).toEqual([]);
    expect((blind as { refused: string }).refused).toBe('`vision` is not configured — add `model.vision` to harness.yml');
  });

  describe('the share of the context attachments may fill', () => {
    // The mock prices an image at `mockImageCells` and its prompt at a cell per character,
    // so the fixed cost of one image's turn is measured, not assumed.
    function* priced(store: FileAttachmentStore, ctx: MockSessionContext) {
      yield* withContexts(store, true);
      yield* Ctx.set(ctx);
    }

    it('a turn whose media fits within the share is admitted', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { context: 0.5 });
      });
      if ('refused' in out) throw new Error(out.refused);
      expect(out.bitmaps).toHaveLength(1);
    });

    it('a turn whose media would fill more than the share is refused, saying what it costs and what is allowed', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      ctx.mockImageCells = 6_000;
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { context: 0.5 });
      });
      expect((out as { refused: string }).refused).toMatch(/would take 6,\d{3} of the 10,000-token context; this harness lets attachments fill up to 50% of it/);
    });

    it('a turn within the share but larger than what the context has free is refused: it would overflow', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000, cellsUsed: 8_000 });
      ctx.mockImageCells = 3_000;
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { context: 0.5 });
      });
      expect((out as { refused: string }).refused).toMatch(/would take 3,\d{3} tokens, but only 2,000 of the 10,000-token context are free/);
    });

    it('judges the quote against what is free once it is known, not before: a prefill may land meanwhile', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      ctx.mockImageCells = 3_000;
      const price = ctx._cellsMultimodal.bind(ctx);
      // Another branch's prefill lands while this turn is being priced, leaving 2,000 cells free.
      ctx._cellsMultimodal = async (...args) => { ctx.cellsUsed = 8_000; return price(...args); };
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { context: 0.5 });
      });
      expect((out as { refused: string }).refused).toMatch(/but only 2,000 of the 10,000-token context are free/);
    });

    it('media the kernel cannot lay out is refused when priced, never thrown into the run', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      ctx._cellsMultimodal = async () => { throw new Error('MtmdSource - video timestamps must increase'); };
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { context: 0.5 });
      });
      expect((out as { refused: string }).refused).toBe("That attachment can't be read in: MtmdSource - video timestamps must increase");
    });

    it('a turn that fits what is free but would leave less than the run needs to work in is refused, saying so', async () => {
      // The run that follows the turn needs room of its own: an agent pool will not start an agent without its reserve.
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000, cellsUsed: 4_000 });
      ctx.mockImageCells = 3_000;
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { context: 0.5, reserve: 4_000 });
      });
      expect((out as { refused: string }).refused).toMatch(
        /^Not enough space for work after attachments \(3,\d{3} tokens\)\. Try smaller attachments or adjust budgets \(2,000 max allowed for attachments\)\.$/);
    });

    it('the reserve is inclusive: leaving exactly the reserve free is admitted, one cell less is not', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000, cellsUsed: 4_000 });
      ctx.mockImageCells = 0;
      const fixed = await deltaCells(ctx, buildUserDeltaMultimodal(ctx, '', [PNG]));
      const at = (cells: number) => {
        ctx.mockImageCells = cells;
        return run(function* () { yield* priced(store, ctx); return yield* admitted([image], { reserve: 4_000 }); });
      };
      expect(await at(2_000 - fixed)).not.toHaveProperty('refused');
      expect(await at(2_001 - fixed)).toHaveProperty('refused');
    });

    it('a reserve alone prices the media: the share is not what makes room matter', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000, cellsUsed: 9_000 });
      ctx.mockImageCells = 500;
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { reserve: 1_000 });
      });
      expect(out).toHaveProperty('refused');
    });

    it('a turn bound for a fresh context is judged by what will be free there, not by the context it leaves', async () => {
      // A full brief's trunk still holds 9,000 cells, but a new brief starts in an empty context.
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000, cellsUsed: 9_000 });
      ctx.mockImageCells = 3_000;
      const judged = (free?: number) => run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([image], { reserve: 4_000, ...(free !== undefined ? { free } : {}) });
      });
      expect(await judged()).toHaveProperty('refused');
      expect(await judged(10_000)).not.toHaveProperty('refused');
    });

    it('what will be free bounds the turn as what is free now did', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      ctx.mockImageCells = 3_000;
      const out = await run(function* () { yield* priced(store, ctx); return yield* admitted([image], { reserve: 4_000, free: 5_000 }); });
      expect((out as { refused: string }).refused).toMatch(/\(1,000 max allowed for attachments\)/);
    });

    it('at the widest share a harness may configure, an attachment larger than the context is still refused', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      ctx.mockImageCells = 12_000;
      const out = await run(function* () { yield* priced(store, ctx); return yield* admitted([image], { context: attachmentSettings['attachments.context'].max }); });
      expect(out).toHaveProperty('refused');
    });

    it('a free count that is not a whole number of cells, or more than the context holds, is the developer\'s mistake, thrown', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      for (const free of [-1, 1.5, 10_001]) {
        await expect(run(function* () { yield* priced(store, ctx); return yield* admitted([image], { reserve: 0, free }); })).rejects.toThrow(/free/);
      }
    });

    it('a reserve that is not a whole number of cells is the developer\'s mistake, thrown', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      for (const reserve of [-1, 1.5, Number.NaN]) {
        await expect(run(function* () {
          yield* priced(store, ctx);
          return yield* admitted([image], { reserve });
        })).rejects.toThrow(/reserve/);
      }
    });

    it('the limit is inclusive: exactly the share is admitted, one cell over is not', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      ctx.mockImageCells = 0;
      const fixed = await deltaCells(ctx, buildUserDeltaMultimodal(ctx, '', [PNG]));
      const at = (cells: number) => {
        ctx.mockImageCells = cells;
        return run(function* () { yield* priced(store, ctx); return yield* admitted([image], { context: 0.5 }); });
      };
      expect(await at(5_000 - fixed)).not.toHaveProperty('refused');
      expect(await at(5_001 - fixed)).toHaveProperty('refused');
    });

    it('without a share, nothing is priced: no context is needed', async () => {
      const { store, image } = plant();
      const out = await run(function* () {
        yield* withContexts(store, true);
        return yield* admitted([image]);
      });
      expect(out).not.toHaveProperty('refused');
    });

    it('a document alone is never priced: it is not prefilled', async () => {
      const { store, document } = plant();
      const ctx = new MockSessionContext({ nCtx: 10 });
      const out = await run(function* () {
        yield* priced(store, ctx);
        return yield* admitted([document], { context: 0.5 });
      });
      expect(out).not.toHaveProperty('refused');
    });

    it('a share outside (0, 1] is the developer\'s mistake, thrown rather than said to the reader', async () => {
      const { store, image } = plant();
      const ctx = new MockSessionContext({ nCtx: 10_000 });
      for (const context of [0, -0.5, 1.5, Number.NaN]) {
        await expect(run(function* () {
          yield* priced(store, ctx);
          return yield* admitted([image], { context });
        })).rejects.toThrow(/context.*between 0 and 1/);
      }
    });
  });
});
