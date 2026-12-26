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
import { run } from 'effection';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { createOnnxOcr } from '../src/providers/onnx-ocr';
import type { OnnxModule } from '../src/providers/onnx';

const FILES = { det: 'det.onnx', rec: 'rec.onnx', dict: 'dict.txt', licence: 'LICENCE' };

function materialised(): string {
  const dir = mkdtempSync(join(tmpdir(), 'onnx-ocr-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, family: 'pp-ocrv6', files: FILES }));
  for (const name of Object.values(FILES)) writeFileSync(join(dir, name), name === 'dict.txt' ? 'A\nB\n' : 'bytes');
  return dir;
}

class Tensor {
  constructor(readonly type: string, readonly data: Float32Array, readonly dims: readonly number[]) {}
}

/** A detector that marks one horizontal band, and a recogniser that answers "AB". */
function fakeEngine() {
  const opened: string[] = [];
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
              const data = new Float32Array(h * w);
              for (let y = Math.floor(h * 0.25); y < Math.floor(h * 0.5); y += 1) {
                for (let x = Math.floor(w * 0.2); x < Math.floor(w * 0.7); x += 1) data[y * w + x] = 0.9;
              }
              return { fetch_name_0: { data, dims: [1, 1, h, w] } };
            }
            const t = 4;
            const classes = 4;
            const data = new Float32Array(t * classes);
            [0, 1, 2, 0].forEach((label, step) => { data[step * classes + label] = 0.9; });
            return { fetch_name_0: { data, dims: [1, t, classes] } };
          },
          async release() {},
        };
      },
    },
  };
  return { module, opened, fed };
}

describe('OCR on the ONNX runtime', () => {
  it('reads an admitted image root through the media store and decodes the recognised line', async () => {
    const dir = materialised();
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const store = new FileAttachmentStore(mediaRoot);
      const png = await sharp({ create: { width: 32, height: 16, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const rep = store.putBlob(new Uint8Array(png), 'image/png');
      const image = store.putAttachment({ representations: [rep] });
      const engine = fakeEngine();
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { load: () => engine.module });
        const reading = yield* ocr.read(image);
        expect(reading.text).toBe('AB');
        expect(reading.lines).toHaveLength(1);
        expect(reading.lines[0]?.score).toBeCloseTo(0.9, 6);
      });
      expect(engine.opened.map((path) => path.split('/').pop())).toEqual(['det.onnx', 'rec.onnx']);
      expect(engine.fed[0]?.dims).toEqual([1, 3, 32, 32]);
      expect(engine.fed[1]?.dims.slice(0, 3)).toEqual([1, 3, 48]);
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
