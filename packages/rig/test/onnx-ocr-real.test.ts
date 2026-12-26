/**
 * The OCR provider against the **real** ONNX models and image decoder.
 *
 * Opt-in, because the models and addon are the developer's to install:
 *
 *   LLOYAL_OCR_BUNDLE=…/pp-ocrv6-small.tar.gz \
 *   LLOYAL_OCR_IMAGE=…/screen.jpg \
 *   LLOYAL_OCR_EXPECT='In Python' \
 *   LLOYAL_ONNX_MODULE=…/onnxruntime-node \
 *   npx vitest run packages/rig/test/onnx-ocr-real.test.ts
 *
 * The bundle is the same repack the catalog carries; the image is a real detail frame. No fixture is committed.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'effection';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { FileAttachmentStore } from '@lloyal-labs/media/node';
import { resolveModel } from '../src/models';
import { createOnnxOcr } from '../src/providers/onnx-ocr';

const { LLOYAL_OCR_BUNDLE: bundle, LLOYAL_OCR_IMAGE: imagePath, LLOYAL_OCR_EXPECT: expected } = process.env;

describe.skipIf(!bundle || !imagePath)('the OCR provider, for real', () => {
  it('opens a PP-OCRv6 bundle and reads the same image deterministically', async () => {
    const root = mkdtempSync(join(tmpdir(), 'onnx-ocr-'));
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const dir = await resolveModel({ projectRoot: root, role: 'ocr', spec: { path: bundle! }, format: 'bundle' });
      const store = new FileAttachmentStore(mediaRoot);
      const rep = store.putBlob(new Uint8Array(readFileSync(imagePath!)), 'image/jpeg');
      const image = store.putAttachment({ representations: [rep] });
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { env: process.env });
        const first = yield* ocr.read(image);
        const second = yield* ocr.read(image);
        expect(first.lines.length).toBeGreaterThan(0);
        expect(first.text.trim().length).toBeGreaterThan(0);
        expect(second.text).toBe(first.text);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(!expected)('recognises the expected text in the supplied image', async () => {
    const root = mkdtempSync(join(tmpdir(), 'onnx-ocr-'));
    const mediaRoot = mkdtempSync(join(tmpdir(), 'onnx-ocr-media-'));
    try {
      const dir = await resolveModel({ projectRoot: root, role: 'ocr', spec: { path: bundle! }, format: 'bundle' });
      const store = new FileAttachmentStore(mediaRoot);
      const rep = store.putBlob(new Uint8Array(readFileSync(imagePath!)), 'image/jpeg');
      const image = store.putAttachment({ representations: [rep] });
      await run(function* () {
        yield* Attachments.set(store);
        const ocr = yield* createOnnxOcr(dir, {}, { env: process.env });
        const reading = yield* ocr.read(image);
        expect(reading.text).toContain(expected!);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(mediaRoot, { recursive: true, force: true });
    }
  }, 15_000);
});
