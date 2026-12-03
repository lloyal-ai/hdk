/**
 * The ONNX runtime against the **real** addon: the one test that notices a pin change.
 *
 * `onnxruntime-node` is an optional peer, so every other ONNX test injects a fake module and stays honest about the
 * contract but blind to the engine. This one opens a real turn detection model and asks it about real sound.
 *
 * Opt-in, because the addon and a model bundle are the developer's to install:
 *
 *   LLOYAL_ONNX_TURN_BUNDLE=…/smart-turn-v3.2-cpu.tar.gz \
 *   LLOYAL_ONNX_SOUND=…/a-turn.f32 \
 *   npx vitest run packages/rig/test/onnx-real.test.ts
 *
 * `LLOYAL_ONNX_MODULE` names an addon installed outside this workspace. No fixture is committed: a clip is a voice
 * someone has to license. The sound is bare samples, mono at 16 kHz as 32-bit floats, which is what
 * `ffmpeg -i clip.wav -ar 16000 -ac 1 -f f32le a-turn.f32` writes. `LLOYAL_ONNX_EXPECT` is the probability the
 * model's own reference gives that sound, when one is known.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'effection';
import { resolveModel } from '../src/models';
import { createOnnxTurnDetector } from '../src/providers/onnx-turn-detection';

const { LLOYAL_ONNX_TURN_BUNDLE: bundle, LLOYAL_ONNX_SOUND: recorded, LLOYAL_ONNX_EXPECT: expected } = process.env;

/** Bare samples from a file of them. */
function samplesOf(path: string): Float32Array {
  const bytes = readFileSync(path);
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~3)));
}

describe.skipIf(!bundle || !recorded)('the ONNX runtime, for real', () => {
  it('opens a turn detection bundle and answers a probability for a turn, the same each time it is asked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'onnx-real-'));
    try {
      const dir = await resolveModel({ projectRoot: root, role: 'transcription-turn-detection', spec: { path: bundle! }, format: 'bundle' });
      await run(function* () {
        const turns = yield* createOnnxTurnDetector(dir, {}, { env: process.env });
        expect([turns.sampleRate, turns.window]).toEqual([16_000, 128_000]);
        const sound = samplesOf(recorded!);
        const first = yield* turns.ended(sound);
        const second = yield* turns.ended(sound);
        if (expected !== undefined) expect(first).toBeCloseTo(Number(expected), 3);
        expect(first).toBeGreaterThanOrEqual(0);
        expect(first).toBeLessThanOrEqual(1);
        expect(second).toBeCloseTo(first, 6);
        // Half of a turn is not the turn: what it answers depends on what it heard.
        expect(yield* turns.ended(sound.subarray(0, sound.length >> 1))).not.toBeCloseTo(first, 3);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
