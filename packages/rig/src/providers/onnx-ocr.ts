/**
 * OCR on the ONNX runtime: PaddleOCR's small text detector and line recogniser over a detail image.
 *
 * The model arrives as a **bundle** the resolver already materialised: a directory whose `manifest.json` names
 * the detector, the recogniser, the recognition dictionary and the licence. The detector finds text regions on
 * the whole image; each line is cropped and read by the recogniser. The service returns lines in reading order;
 * how much of the text reaches a model is the caller's decision.
 *
 * @category Rig
 */
import { readFileSync } from 'node:fs';
import { ensure, resource } from 'effection';
import type { Operation } from 'effection';
import { materializeImages } from '@lloyal-labs/media';
import { waitUntilSettled } from '@lloyal-labs/lloyal-agents';
import type { Attachment } from '@lloyal-labs/media';
import { withRgbImage } from '@lloyal-labs/media/node';
import type { RgbImage, RgbImageOps } from '@lloyal-labs/media/node';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { at, readManifest } from '../model-files';
import type { FamilyServing } from '../model-files';
import type { AddonDeps } from './addon';
import { onnxModule, openOnnxSession } from './onnx';
import type { OnnxModule } from './onnx';
import type { Ocr, OcrLine, OcrReading } from '../ocr';
import type { ModelBlock } from './index';

export type OnnxOcrLoadOpts = Partial<ModelBlock<'ocr'>>;

export type OnnxOcrDeps = AddonDeps<OnnxModule>;

/** Every engine term that varies by OCR family: detector/recogniser preprocessing, thresholds, and CTC labels. */
const ENGINE_FAMILIES: Record<FamilyServing<'ocr'>, {
  readonly det: {
    readonly maxSide: number;
    readonly multiple: number;
    readonly threshold: number;
    readonly mean: readonly [number, number, number];
    readonly std: readonly [number, number, number];
    readonly minPixels: number;
    readonly lineOverlap: number;
    readonly lineGap: number;
    readonly minBox: number;
  };
  readonly rec: {
    readonly height: number;
    readonly maxWidth: number;
    readonly minWidth: number;
    readonly mean: number;
    readonly std: number;
    readonly minScore: number;
    readonly blankIndex: number;
    readonly space: string;
    readonly padRatio: number;
  };
}> = {
  'pp-ocrv6': {
    det: {
      maxSide: 1280, multiple: 32, threshold: 0.3,
      mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225],
      minPixels: 6, lineOverlap: 0.45, lineGap: 2.5, minBox: 4,
    },
    rec: {
      height: 48, maxWidth: 3200, minWidth: 8,
      mean: 0.5, std: 0.5, minScore: 0.35,
      blankIndex: 0, space: ' ', padRatio: 0.25,
    },
  },
};

interface Component { x0: number; y0: number; x1: number; y1: number; n: number; }
interface LineBox { x0: number; y0: number; x1: number; y1: number; }

/** One OCR service on the ONNX runtime. A `resource()`: both sessions are released when the scope ends. */
export function createOnnxOcr(
  modelDir: string,
  _opts: OnnxOcrLoadOpts = {},
  deps: OnnxOcrDeps = {},
): Operation<Ocr> {
  return resource<Ocr>(function* (provide) {
    const manifest = readManifest(modelDir, 'ocr');
    if (manifest === null) throw new Error('onnx-ocr: this directory is not a materialised bundle, so there is nothing to load');
    const terms = ENGINE_FAMILIES[manifest.family];
    if (!terms) throw new Error(`onnx-ocr: unsupported OCR family "${String(manifest.family)}"`);
    const onnx = onnxModule(deps);
    const dict = readFileSync(at(modelDir, manifest.files, 'dict'), 'utf8').split(/\r?\n/);
    if (dict.at(-1) === '') dict.pop();
    // PaddleOCR's CTC head: the blank, the dictionary, and the space class, all named by the family.
    const labels = [...dict];
    labels.splice(terms.rec.blankIndex, 0, '');
    labels.push(terms.rec.space);
    const det = yield* openOnnxSession(onnx, at(modelDir, manifest.files, 'det'));
    const rec = yield* openOnnxSession(onnx, at(modelDir, manifest.files, 'rec'));
    const detInput = det.inputNames[0]!;
    const detOutput = det.outputNames[0]!;
    const recInput = rec.inputNames[0]!;
    const recOutput = rec.outputNames[0]!;
    let closing = false;
    const active = new Set<Promise<OcrReading>>();
    // Registered after both acquisitions, so owner teardown drains reads before the sessions are released.
    yield* ensure(() => {
      closing = true;
      return waitUntilSettled(Promise.allSettled([...active]));
    });

    /** RGB pixels to the BGR CHW float tensor the PaddleOCR models take, normalized by the family's mean/std. */
    function chwTensor(data: Uint8Array, width: number, height: number, mean: readonly [number, number, number], std: readonly [number, number, number]): Float32Array {
      const tensor = new Float32Array(3 * width * height);
      for (let i = 0; i < width * height; i += 1) {
        const r = data[i * 3]! / 255;
        const g = data[i * 3 + 1]! / 255;
        const b = data[i * 3 + 2]! / 255;
        tensor[i] = (b - mean[0]) / std[0];
        tensor[width * height + i] = (g - mean[1]) / std[1];
        tensor[2 * width * height + i] = (r - mean[2]) / std[2];
      }
      return tensor;
    }

    async function detect(rgb: RgbImage, pixels: RgbImageOps, width: number, height: number): Promise<LineBox[]> {
      const scale = Math.min(1, terms.det.maxSide / Math.max(width, height));
      const multiple = terms.det.multiple;
      const dw = Math.max(multiple, Math.round((width * scale) / multiple) * multiple);
      const dh = Math.max(multiple, Math.round((height * scale) / multiple) * multiple);
      const resized = await pixels.resample(dw, dh);
      const tensor = chwTensor(resized.data, dw, dh, terms.det.mean, terms.det.std);
      const out = await det.run({ [detInput]: new onnx.Tensor('float32', tensor, [1, 3, dh, dw]) });
      const map = out[detOutput];
      const dims = map?.dims;
      if (!map || !dims || dims.length !== 4 || dims[1] !== 1) throw new Error('onnx-ocr: detector returned an unexpected shape');
      const mw = dims[3]!;
      const mh = dims[2]!;
      const prob = map.data as ArrayLike<number>;
      const seen = new Uint8Array(mw * mh);
      const components: Component[] = [];
      const stack: number[] = [];
      for (let y = 0; y < mh; y += 1) {
        for (let x = 0; x < mw; x += 1) {
          const start = y * mw + x;
          if (seen[start] || prob[start]! <= terms.det.threshold) continue;
          seen[start] = 1;
          stack.push(start);
          let x0 = x, x1 = x + 1, y0 = y, y1 = y + 1, n = 0;
          while (stack.length > 0) {
            const q = stack.pop()!;
            const qx = q % mw;
            const qy = (q - qx) / mw;
            n += 1;
            if (qx < x0) x0 = qx;
            if (qx + 1 > x1) x1 = qx + 1;
            if (qy < y0) y0 = qy;
            if (qy + 1 > y1) y1 = qy + 1;
            for (let dy = -1; dy <= 1; dy += 1) {
              for (let dx = -1; dx <= 1; dx += 1) {
                const nx = qx + dx;
                const ny = qy + dy;
                if (nx < 0 || ny < 0 || nx >= mw || ny >= mh) continue;
                const ni = ny * mw + nx;
                if (!seen[ni] && prob[ni]! > terms.det.threshold) {
                  seen[ni] = 1;
                  stack.push(ni);
                }
              }
            }
          }
          if (n >= terms.det.minPixels) components.push({ x0, y0, x1, y1, n });
        }
      }
      // Group character/word regions into horizontal text lines by vertical overlap.
      components.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
      const groups: Component[][] = [];
      for (const c of components) {
        const cHeight = c.y1 - c.y0;
        let best: Component[] | undefined;
        let bestOverlap = 0;
        for (const group of groups) {
          const gy0 = Math.min(...group.map((b) => b.y0));
          const gy1 = Math.max(...group.map((b) => b.y1));
          const gx0 = Math.min(...group.map((b) => b.x0));
          const gx1 = Math.max(...group.map((b) => b.x1));
          const overlap = Math.min(c.y1, gy1) - Math.max(c.y0, gy0);
          const minHeight = Math.min(cHeight, gy1 - gy0);
          const gap = Math.max(c.x0 - gx1, gx0 - c.x1, 0);
          const near = gap <= Math.max(cHeight, gy1 - gy0) * terms.det.lineGap;
          if (near && overlap > minHeight * terms.det.lineOverlap && overlap > bestOverlap) {
            best = group;
            bestOverlap = overlap;
          }
        }
        if (best) best.push(c);
        else groups.push([c]);
      }
      const sx = width / dw;
      const sy = height / dh;
      return groups.map((group) => {
        const x0 = Math.min(...group.map((b) => b.x0)) * sx;
        const x1 = Math.max(...group.map((b) => b.x1)) * sx;
        const y0 = Math.min(...group.map((b) => b.y0)) * sy;
        const y1 = Math.max(...group.map((b) => b.y1)) * sy;
        return { x0, y0, x1, y1 };
      }).filter((b) => b.x1 - b.x0 >= terms.det.minBox && b.y1 - b.y0 >= terms.det.minBox);
    }

    function decode(data: ArrayLike<number>, dims: readonly number[]): { text: string; score: number } {
      if (dims.length !== 3 || dims[0] !== 1) throw new Error('onnx-ocr: recogniser returned an unexpected shape');
      const t = dims[1]!;
      const classes = dims[2]!;
      if (classes !== labels.length) {
        throw new Error(`onnx-ocr: recogniser has ${classes} classes but the dictionary has ${labels.length} labels`);
      }
      let text = '';
      let score = 0;
      let kept = 0;
      let previous = -1;
      for (let step = 0; step < t; step += 1) {
        let best = 0;
        let bestValue = -Infinity;
        for (let c = 0; c < classes; c += 1) {
          const value = data[step * classes + c]!;
          if (value > bestValue) {
            bestValue = value;
            best = c;
          }
        }
        if (best !== terms.rec.blankIndex && best !== previous) {
          text += labels[best] ?? '';
          score += bestValue;
          kept += 1;
        }
        previous = best;
      }
      return { text, score: kept > 0 ? score / kept : 0 };
    }

    async function recognize(bytes: Uint8Array, signal: AbortSignal): Promise<OcrReading> {
      return withRgbImage(bytes, async (rgb, pixels) => {
        const { width, height } = rgb;
        signal.throwIfAborted();
        const boxes = await detect(rgb, pixels, width, height);
        signal.throwIfAborted();
        boxes.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
        const lines: OcrLine[] = [];
        for (const box of boxes) {
          const pad = Math.max(2, Math.round((box.y1 - box.y0) * terms.rec.padRatio));
          const left = Math.max(0, Math.floor(box.x0 - pad));
          const top = Math.max(0, Math.floor(box.y0 - pad));
          const right = Math.min(width, Math.ceil(box.x1 + pad));
          const bottom = Math.min(height, Math.ceil(box.y1 + pad));
          const cropW = right - left;
          const cropH = bottom - top;
          if (cropW < 2 || cropH < 2) continue;
          const targetW = Math.max(terms.rec.minWidth, Math.min(terms.rec.maxWidth, Math.round((terms.rec.height * cropW) / cropH)));
          signal.throwIfAborted();
          const crop = await pixels.resample(targetW, terms.rec.height, { left, top, width: cropW, height: cropH });
          const tensor = chwTensor(
            crop.data, targetW, terms.rec.height,
            [terms.rec.mean, terms.rec.mean, terms.rec.mean],
            [terms.rec.std, terms.rec.std, terms.rec.std],
          );
          const out = await rec.run({ [recInput]: new onnx.Tensor('float32', tensor, [1, 3, terms.rec.height, targetW]) });
          const result = out[recOutput];
          const dims = result?.dims;
          if (!result || !dims) throw new Error('onnx-ocr: recogniser returned no output shape');
          const read = decode(result.data as ArrayLike<number>, dims);
          const text = read.text.trim();
          if (text.length > 0 && read.score >= terms.rec.minScore) lines.push({ text, score: read.score });
        }
        return { text: lines.map((line) => line.text).join('\n'), lines };
      }, { signal });
    }

    yield* provide({
      *read(image: Attachment): Operation<OcrReading> {
        if (closing) throw new Error('onnx-ocr: the service is closing');
        const store = yield* Attachments.expect();
        const [bytes] = materializeImages(store, [image]);
        const controller = new AbortController();
        const promise = recognize(bytes, controller.signal);
        active.add(promise);
        void promise.then(() => active.delete(promise), () => active.delete(promise));
        return yield* waitUntilSettled(promise, () => controller.abort());
      },
    });
  });
}
