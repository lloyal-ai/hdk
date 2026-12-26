/**
 * OCR on the ONNX runtime, on a fake engine: the bundle roles, the detector map -> line box grouping, the
 * recogniser CTC decode, and reading an admitted image root through the media store.
 *
 * The addon is a peer dependency, so it is passed in; CI needs no native ONNX module.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createScope, run, sleep, spawn, suspend, until } from 'effection';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { FileAttachmentStore, gate } from '@lloyal-labs/media/node';
import { createOnnxOcr } from '../src/providers/onnx-ocr';
import type { OnnxModule } from '../src/providers/onnx';
import type { Ocr } from '../src/ocr';

const FILES = { det: 'det.onnx', rec: 'rec.onnx', dict: 'dict.txt', licence: 'LICENCE' };

function materialised(): string {
  const dir = mkdtempSync(join(tmpdir(), 'onnx-ocr-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, family: 'pp-ocrv6', files: FILES }));
  for (const name of Object.values(FILES)) writeFileSync(join(dir, name), name === 'dict.txt' ? 'A\nB\nC\nD\n' : 'bytes');
  return dir;
}

class Tensor {
  constructor(readonly type: string, readonly data: Float32Array, readonly dims: readonly number[]) {}
}

/** A detector that marks one horizontal band, and a recogniser that answers "AB". */
function fakeEngine(opts: { recWait?: Promise<void>; mapStride?: { x?: number; y?: number }; regions?: 1 | 2 } = {}) {
  const opened: string[] = [];
  const released: string[] = [];
  let recCalls = 0;
  const fed: { path: string; dims: readonly number[] }[] = [];
  const module: OnnxModule = {
    Tensor,
    InferenceSession: {
      async create(path) {
        opened.push(path);
        const det = path.endsWith('det.onnx');
        return {
          inputNames: ['x'],
          outputNames: ['fetch_name_0'],
          async run(feeds) {
            const tensor = feeds.x as Tensor;
            fed.push({ path, dims: tensor.dims });
            if (det) {
              const [, , h, w] = tensor.dims as [number, number, number, number];
              const mw = Math.floor(w / (opts.mapStride?.x ?? 1));
              const mh = Math.floor(h / (opts.mapStride?.y ?? 1));
              const data = new Float32Array(mw * mh);
              // Two widely separated regions on the same visual row, with the right one a pixel higher, must stay
              // separate lines and still be ordered left then right.
              const bandH = Math.max(2, Math.round(mh * 0.125));
              const top = Math.round(mh * 0.25);
              const high = top - Math.max(1, Math.round(mh * 0.015625));
              const left0 = Math.max(1, Math.round(mw * 0.03125));
              const left1 = Math.max(left0 + 2, Math.round(mw * 0.15625));
              const right0 = Math.max(left1 + 2, mw - Math.max(2, Math.round(mw * 0.15625)));
              const right1 = mw - Math.max(1, Math.round(mw * 0.03125));
              for (let y = top; y < top + bandH; y += 1) for (let x = left0; x < left1; x += 1) data[y * mw + x] = 0.9;
              if (opts.regions !== 1) {
                for (let y = high; y < high + bandH; y += 1) for (let x = right0; x < right1; x += 1) data[y * mw + x] = 0.9;
              }
              return { fetch_name_0: { data, dims: [1, 1, mh, mw] } };
            }
            if (opts.recWait) await opts.recWait;
            const t = 4;
            const classes = 6;
            const data = new Float32Array(t * classes);
            const labels = recCalls === 0 ? [0, 1, 2, 0] : [0, 3, 4, 0];
            recCalls += 1;
            labels.forEach((label, step) => { data[step * classes + label] = 0.9; });
            return { fetch_name_0: { data, dims: [1, t, classes] } };
          },
          async release() { released.push(path); },
        };
      },
    },
  };
  return { module, opened, released, fed };
}

describe('OCR on the ONNX runtime', () => {
  it('reads an admitted image root through the media store and decodes the recognised line', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const rep = store.putBlob(new Uint8Array(png), 'image/png');
      const image = store.putAttachment({ representations: [rep] });
      const engine = fakeEngine();
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
        const reading = yield* ocr.read(image);
        expect(reading.text).toBe('AB\nCD');
        expect(reading.lines).toHaveLength(2);
        expect(reading.lines[0]?.score).toBeCloseTo(0.9, 6);
      });
      expect(engine.opened.map((path) => path.split('/').pop())).toEqual(['det.onnx', 'rec.onnx']);
      expect(engine.fed[0]?.dims).toEqual([1, 3, 64, 64]);
      expect(engine.fed.slice(1).every((f) => f.dims.slice(0, 3).join(',') === '1,3,48')).toBe(true);
      expect(engine.fed).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('scales detector boxes from the returned map dimensions, not the resized input', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const rep = store.putBlob(new Uint8Array(png), 'image/png');
      const image = store.putAttachment({ representations: [rep] });
      const engine = fakeEngine({ mapStride: { x: 2 } });
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
        const reading = yield* ocr.read(image);
        expect(reading.text).toBe('AB\nCD');
      });
      // A half-width map doubles the crop width when scaled back, so the recogniser's target width reflects the map.
      expect(engine.fed[1]?.dims).toEqual([1, 3, 48, 48]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('aborts a read waiting for a decode permit when halted, before the permit is returned', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    const releases: (() => void)[] = [];
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const rep = store.putBlob(new Uint8Array(png), 'image/png');
      const image = store.putAttachment({ representations: [rep] });
      const engine = fakeEngine();
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
        for (let i = 0; i < 4; i += 1) releases.push(yield* until(gate.acquire()));
        let ended = false;
        const read = yield* spawn(function* () {
          try { yield* ocr.read(image); } finally { ended = true; }
        });
        yield* sleep(5);
        yield* read.halt();
        expect(ended).toBe(true);
      });
      expect(engine.fed).toEqual([]);
    } finally {
      for (const release of releases) release();
      rmSync(dir, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('serializes reads so only one OCR inference holds a media decode permit at a time', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const rep = store.putBlob(new Uint8Array(png), 'image/png');
      const image = store.putAttachment({ representations: [rep] });
      let release!: () => void;
      const recWait = new Promise<void>((done) => { release = done; });
      const engine = fakeEngine({ recWait });
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
        const first = yield* spawn(function* () { return yield* ocr.read(image); });
        try {
          for (let i = 0; i < 200 && engine.fed.length < 2; i += 1) yield* sleep(1);
          expect(engine.fed).toHaveLength(2);
          const second = yield* spawn(function* () { return yield* ocr.read(image); });
          yield* sleep(10);
          expect(engine.fed).toHaveLength(2);
          release();
          const [a, b] = [yield* first, yield* second];
          expect(a.text).toBe('AB\nCD');
          expect(b.lines).toHaveLength(2);
        } finally {
          release();
        }
      });
      expect(engine.fed).toHaveLength(6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('drains and aborts a final recognizer read before releasing sessions when the owner closes', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const rep = store.putBlob(new Uint8Array(png), 'image/png');
      const image = store.putAttachment({ representations: [rep] });
      let release!: () => void;
      const recWait = new Promise<void>((done) => { release = done; });
      const engine = fakeEngine({ recWait, regions: 1 });
      const [scope, destroy] = createScope();
      let ocr!: Ocr;
      await new Promise<void>((ready) => {
        scope.run(function* () {
          ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
          ready();
          yield* suspend();
        });
      });
      const read = run(function* () {
        yield* Attachments.set(store);
        return yield* ocr.read(image);
      });
      try {
        for (let i = 0; i < 200 && engine.fed.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
        expect(engine.fed).toHaveLength(2);
        let ended = false;
        const ending = destroy().then(() => { ended = true; });
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(ended).toBe(false);
        expect(engine.released).toEqual([]);
        release();
        const error = await read.catch((e: unknown) => e);
        expect(error).toMatchObject({ name: 'AbortError' });
        await ending;
        expect(engine.released.map((path) => path.split('/').pop()).sort()).toEqual(['det.onnx', 'rec.onnx']);
      } finally {
        release();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('refuses an admitted image format the OCR decoder does not read', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const bmp = new Uint8Array([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 24, 0]);
      const image = store.putAttachment({ representations: [store.putBlob(bmp, 'image/bmp')] });
      const engine = fakeEngine();
      await expect(run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
        yield* ocr.read(image);
      })).rejects.toThrow(/image\/bmp is not an OCR image format/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  });

  it('refuses a directory that is not a bundle, and a bundle of another family', async () => {
    const dir = materialised();
    const bare = mkdtempSync(join(tmpdir(), 'onnx-ocr-bare-'));
    const wrong = mkdtempSync(join(tmpdir(), 'onnx-ocr-wrong-'));
    try {
      const engine = fakeEngine();
      await expect(run(function* () {
        yield* createOnnxOcr(bare, {}, { load: () => engine.module });
      })).rejects.toThrow(/not a materialised bundle/);
      writeFileSync(join(wrong, 'manifest.json'), JSON.stringify({ version: 1, family: 'smart-turn', files: { model: 'm', licence: 'l' } }));
      writeFileSync(join(wrong, 'm'), 'x');
      writeFileSync(join(wrong, 'l'), 'x');
      await expect(run(function* () {
        yield* createOnnxOcr(wrong, {}, { load: () => engine.module });
      })).rejects.toThrow(/serves transcription-turn-detection, not ocr/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
      rmSync(wrong, { recursive: true, force: true });
    }
  });
});
