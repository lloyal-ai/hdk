/**
 * Turn detection on the ONNX runtime, on a fake engine: which file it opens, what it hands the model for a turn of
 * any length, and what it answers.
 *
 * The addon is a peer dependency, so it is passed in, as the sherpa providers' is, and CI needs no native module.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'effection';
import { createOnnxTurnDetector } from '../src/providers/onnx-turn-detection';
import type { OnnxModule } from '../src/providers/onnx-turn-detection';
import { whisperFeatures } from '../src/providers/whisper-features';

/** A bundle on disk, as the resolver would have materialised it. */
function materialised(family: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'onnx-turn-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, family, files }));
  for (const name of Object.values(files)) writeFileSync(join(dir, name), 'bytes');
  return dir;
}
const SMART_TURN = { model: 'smart-turn.onnx', licence: 'LICENSE' };

interface Fed { data: Float32Array; dims: readonly number[] }

/** An engine that answers what it is told to and keeps what it was given. A session is made once `made` settles. */
function fakeEngine(answer = 0.25, made: Promise<void> = Promise.resolve()) {
  const opened: { path: string; options: unknown }[] = [];
  const fed: Fed[] = [];
  const log: string[] = [];
  class Tensor {
    constructor(readonly type: string, readonly data: Float32Array, readonly dims: readonly number[]) {}
  }
  const module: OnnxModule = {
    Tensor,
    InferenceSession: {
      async create(path, options) {
        opened.push({ path, options });
        await made;
        return {
          inputNames: ['input_features'],
          outputNames: ['logits'],
          async run(feeds) {
            const tensor = feeds.input_features as Tensor;
            fed.push({ data: tensor.data, dims: tensor.dims });
            return { logits: { data: Float32Array.of(answer) } };
          },
          async release() { log.push('released'); },
        };
      },
    },
  };
  return { module, opened, fed, log };
}

const tone = (samples: number, level = 0.4): Float32Array => Float32Array.from({ length: samples }, (_, i) => level * Math.sin(i / 7));

describe('turn detection on the ONNX runtime', () => {
  it('opens the model its bundle names, and says the sound it judges: eight seconds at 16 kHz', async () => {
    const dir = materialised('smart-turn', SMART_TURN);
    const engine = fakeEngine();
    await run(function* () {
      const turns = yield* createOnnxTurnDetector(dir, {}, { load: () => engine.module });
      expect(engine.opened.map(o => o.path)).toEqual([join(dir, 'smart-turn.onnx')]);
      expect([turns.sampleRate, turns.window]).toEqual([16_000, 128_000]);
    });
    // The engine is let go with the scope that bound it.
    expect(engine.log).toEqual(['released']);
  });

  it('lets go of a session the engine makes after whoever asked for it has gone, once it is made', async () => {
    let make!: () => void;
    const engine = fakeEngine(0.25, new Promise<void>((resolve) => { make = resolve; }));
    const binding = run(function* () {
      yield* createOnnxTurnDetector(materialised('smart-turn', SMART_TURN), {}, { load: () => engine.module });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(engine.opened).toHaveLength(1);
    // Cancelled while the engine is still making the session, which it then finishes making.
    const halted = binding.halt();
    make();
    await halted;
    expect(engine.log).toEqual(['released']);
  });

  it('answers the model\'s probability that the turn has ended', async () => {
    const engine = fakeEngine(0.875);
    await run(function* () {
      const turns = yield* createOnnxTurnDetector(materialised('smart-turn', SMART_TURN), {}, { load: () => engine.module });
      expect(yield* turns.ended(tone(16_000))).toBeCloseTo(0.875, 6);
    });
    expect(engine.fed.map(f => f.dims)).toEqual([[1, 80, 800]]);
  });

  it('puts a short turn at the end of the window, with silence before it', async () => {
    const engine = fakeEngine();
    const turn = tone(32_000);
    await run(function* () {
      const turns = yield* createOnnxTurnDetector(materialised('smart-turn', SMART_TURN), {}, { load: () => engine.module });
      yield* turns.ended(turn);
    });
    const padded = new Float32Array(128_000);
    padded.set(turn, 128_000 - turn.length);
    expect(Array.from(engine.fed[0]!.data)).toEqual(Array.from(whisperFeatures(padded)));
  });

  it('hears the end of a turn longer than the window', async () => {
    const engine = fakeEngine();
    const turn = tone(160_000);
    await run(function* () {
      const turns = yield* createOnnxTurnDetector(materialised('smart-turn', SMART_TURN), {}, { load: () => engine.module });
      yield* turns.ended(turn);
    });
    expect(Array.from(engine.fed[0]!.data)).toEqual(Array.from(whisperFeatures(turn.subarray(32_000))));
  });

  it('refuses a directory that is not a bundle, and a bundle of something else', async () => {
    const engine = fakeEngine();
    const bare = mkdtempSync(join(tmpdir(), 'onnx-turn-'));
    await expect(run(() => createOnnxTurnDetector(bare, {}, { load: () => engine.module }))).rejects.toThrow(/not a materialised bundle/);
    const detector = materialised('silero', { model: 'silero_vad.onnx', licence: 'LICENSE' });
    await expect(run(() => createOnnxTurnDetector(detector, {}, { load: () => engine.module }))).rejects.toThrow();
    expect(engine.opened).toEqual([]);
  });
});
