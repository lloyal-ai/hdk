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
import { materializeImages, sniffMediaType } from '@lloyal-labs/media';
import { Attachments, makePermits, waitUntilSettled } from '@lloyal-labs/lloyal-agents';
import type { Attachment } from '@lloyal-labs/media';
import { createInFlight, withRgbImage } from '@lloyal-labs/media/node';
import type { RgbImage, RgbImageOps } from '@lloyal-labs/media/node';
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

interface Bounds { x0: number; y0: number; x1: number; y1: number; }
interface VerticalGroup<T extends Bounds> extends Bounds { items: T[]; }

/** One vertical-overlap sweep: components/boxes are sorted by top edge and grouped while their vertical bands
 *  overlap, with an optional horizontal join test. Groups above the current top retire; bounds update incrementally. */
function verticalGroups<T extends Bounds>(
  items: readonly T[],
  overlapRatio: number,
  join?: (item: T, group: VerticalGroup<T>) => boolean,
): VerticalGroup<T>[] {
  const active: VerticalGroup<T>[] = [];
  const done: VerticalGroup<T>[] = [];
  for (const item of [...items].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)) {
    for (let i = active.length - 1; i >= 0; i -= 1) {
      if (active[i]!.y1 <= item.y0) done.push(active.splice(i, 1)[0]!);
    }
    const height = item.y1 - item.y0;
    let best: VerticalGroup<T> | undefined;
    let bestOverlap = 0;
    for (const group of active) {
      const overlap = Math.min(item.y1, group.y1) - Math.max(item.y0, group.y0);
      const minHeight = Math.min(height, group.y1 - group.y0);
      if (overlap > minHeight * overlapRatio && overlap > bestOverlap && (!join || join(item, group))) {
        best = group;
        bestOverlap = overlap;
      }
    }
    if (best) {
      best.items.push(item);
      best.x0 = Math.min(best.x0, item.x0);
      best.x1 = Math.max(best.x1, item.x1);
      best.y0 = Math.min(best.y0, item.y0);
      best.y1 = Math.max(best.y1, item.y1);
    } else {
      active.push({ x0: item.x0, y0: item.y0, x1: item.x1, y1: item.y1, items: [item] });
    }
  }
  return [...done, ...active].sort((a, b) => a.y0 - b.y0);
}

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
    const gate = makePermits(1);
    let closing = false;
    const active = createInFlight();
    const controllers = new Set<AbortController>();
    // Registered after both acquisitions, so owner teardown drains reads before the sessions are released.
    // Reads are serialized within this OCR service: one read holds at most one media decode permit across its
    // ONNX inference, leaving the rest of the process-wide gate for live frame uploads and document work.
    yield* ensure(() => {
      closing = true;
      for (const controller of controllers) controller.abort();
      return waitUntilSettled(active.drain());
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
      if (!map || !dims || dims.length !== 4 || dims[0] !== 1 || dims[1] !== 1) throw new Error('onnx-ocr: detector returned an unexpected shape');
      const mw = dims[3]!;
      const mh = dims[2]!;
      if (!Number.isSafeInteger(mw) || !Number.isSafeInteger(mh) || mw <= 0 || mh <= 0) throw new Error('onnx-ocr: detector returned an empty map');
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
      // Group character/word regions into horizontal text lines by vertical overlap and horizontal proximity.
      const groups = verticalGroups(components, terms.det.lineOverlap, (c, group) => {
        const gap = Math.max(c.x0 - group.x1, group.x0 - c.x1, 0);
        return gap <= Math.max(c.y1 - c.y0, group.y1 - group.y0) * terms.det.lineGap;
      });
      const sx = width / mw;
      const sy = height / mh;
      return groups.map((group) => ({
        x0: group.x0 * sx, y0: group.y0 * sy, x1: group.x1 * sx, y1: group.y1 * sy,
      })).filter((b) => b.x1 - b.x0 >= terms.det.minBox && b.y1 - b.y0 >= terms.det.minBox);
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

    /** Order lines by visual row (vertical overlap), then left-to-right within a row. */
    function orderLines(boxes: LineBox[]): LineBox[] {
      return verticalGroups(boxes, 0.5).flatMap((row) => row.items.sort((a, b) => a.x0 - b.x0));
    }

    async function recognize(bytes: Uint8Array, signal: AbortSignal): Promise<OcrReading> {
      return withRgbImage(bytes, async (rgb, pixels) => {
        const { width, height } = rgb;
        signal.throwIfAborted();
        const boxes = orderLines(await detect(rgb, pixels, width, height));
        signal.throwIfAborted();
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
          signal.throwIfAborted();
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
        return yield* gate.hold(function* () {
          if (closing) throw new Error('onnx-ocr: the service is closing');
          const store = yield* Attachments.expect();
          const [bytes] = materializeImages(store, [image]);
          const mediaType = sniffMediaType(bytes);
          if (mediaType !== 'image/jpeg' && mediaType !== 'image/png') {
            throw new Error(`ocr: ${mediaType} is not an OCR image format; use JPEG or PNG`);
          }
          const controller = new AbortController();
          controllers.add(controller);
          try {
            const promise = active.track(recognize(bytes, controller.signal));
            return yield* waitUntilSettled(promise, () => controller.abort());
          } finally {
            controllers.delete(controller);
          }
        });
      },
    });
  });
}
