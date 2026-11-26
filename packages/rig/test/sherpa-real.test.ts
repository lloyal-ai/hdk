/**
 * The sherpa runtime against the **real** addon: the one test that notices a pin change.
 *
 * `sherpa-onnx-node` is an optional peer, so every other sherpa test injects a fake module and stays honest about the
 * contract but blind to the engine. That blindness has a price: a major pin can keep the contract and quietly change
 * what the engine does with a bundled transducer — a renamed config key, a vocabulary that stops loading, hotword
 * biasing that stops applying — and no fake would show it.
 *
 * Opt-in, because the addon and a model bundle are the developer's to install:
 *
 *   LLOYAL_SHERPA_BUNDLE=…/parakeet-tdt-0.6b-v2-int8 \
 *   LLOYAL_SHERPA_WAV=…/speech.wav \
 *   npx vitest run packages/rig/test/sherpa-real.test.ts
 *
 * No fixture is committed: a bundle is hundreds of megabytes and a clip is a voice someone has to license.
 *
 * Speech opts in the same way, with the archive itself, so the test takes the path a boot takes: resolve, then bind.
 *
 *   LLOYAL_SHERPA_SPEECH_BUNDLE=…/pocket-tts-int8.tar.gz \
 *   npx vitest run packages/rig/test/sherpa-real.test.ts
 *
 * With `LLOYAL_SHERPA_WAV` set too, that recording is also used as a voice.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { run } from 'effection';
import { Attachments } from '../../agents/src';
import { FileAttachmentStore } from '../../media/src/file-store';
import { createAudioIngress } from '../../media/src/audio-ingress';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scoped } from 'effection';
import type { Operation, Subscription } from 'effection';
import { createSherpaTranscriber } from '../src/providers/sherpa-transcription';
import { createSherpaSpeech } from '../src/providers/sherpa-speech';
import { resolveModel } from '../src/models';

const bundle = process.env.LLOYAL_SHERPA_BUNDLE;
const wav = process.env.LLOYAL_SHERPA_WAV;
const speechBundle = process.env.LLOYAL_SHERPA_SPEECH_BUNDLE;

/** An utterance heard to its end: each chunk's length, and what it closed with. */
function* heardWhole(heard: Subscription<Float32Array, { samples: number }>): Operation<{ sizes: number[]; loudest: number; samples: number }> {
  const sizes: number[] = [];
  let loudest = 0;
  let next = yield* heard.next();
  while (!next.done) {
    sizes.push(next.value.length);
    for (const sample of next.value) loudest = Math.max(loudest, Math.abs(sample));
    next = yield* heard.next();
  }
  return { sizes, loudest, samples: next.value.samples };
}

describe.skipIf(!speechBundle)('speech on the sherpa runtime, with the real addon', () => {
  it('resolves the archive, speaks in the bundle\'s voice chunk by chunk, stops when its listener leaves, and takes a recording as a voice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-real-speech-'));
    try {
      const content = new FileAttachmentStore(dir);
      const recording = wav ? await createAudioIngress(content).ingest(new Uint8Array(readFileSync(wav))) : undefined;
      const model = await resolveModel({ projectRoot: dir, role: 'speech', spec: { path: speechBundle! }, format: 'bundle' });

      const said = await run(function* () {
        yield* Attachments.set(content);
        const speech = yield* createSherpaSpeech(model);
        const whole = yield* heardWhole(yield* speech.speak('A latte has more steamed milk than a flat white, making it creamier.'));
        // A listener that leaves after one chunk of a long utterance: the engine must be free for the next.
        const began = performance.now();
        yield* scoped(function* () {
          const heard = yield* speech.speak('First, set a specific time to start your work. Second, put your phone in another room. Third, write down the one thing you will finish today, and begin with that.');
          expect((yield* heard.next()).done).toBe(false);
        });
        const leftAfterMs = performance.now() - began;
        const after = yield* heardWhole(yield* speech.speak('Done.'));
        const borrowed = recording ? yield* heardWhole(yield* speech.speak('This is another voice.', recording)) : undefined;
        return { rate: speech.sampleRate, whole, leftAfterMs, after, borrowed };
      });

      expect(said.rate).toBe(24_000);
      expect(said.whole.sizes.length).toBeGreaterThan(1);
      expect(said.whole.samples).toBe(said.whole.sizes.reduce((a, b) => a + b, 0));
      expect(said.whole.loudest).toBeGreaterThan(0.01);
      expect(said.after.samples).toBeGreaterThan(0);
      if (said.borrowed) expect(said.borrowed.samples).toBeGreaterThan(0);
      process.stdout.write(`speech: ${said.whole.sizes.length} chunks, ${said.whole.samples} samples; left a long utterance after ${Math.round(said.leftAfterMs)} ms\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.skipIf(!bundle || !wav)('the sherpa runtime, with the real addon', () => {
  it('transcribes admitted audio and reports the bias it applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-real-'));
    try {
      const content = new FileAttachmentStore(dir);
      const root = await createAudioIngress(content).ingest(new Uint8Array(readFileSync(wav!)));

      const { heard, biased } = await run(function* () {
        yield* Attachments.set(content);
        // The provider's own loader: this test's job is the real addon, not a second rule for finding it.
        const tr = yield* createSherpaTranscriber(bundle!);
        expect(tr.bias).toBe('decode');
        const heard = yield* tr.transcribe(root);
        const biased = yield* tr.transcribe(root, { terms: ['Kubernetes'] });
        return { heard, biased };
      });

      expect(heard.text.length).toBeGreaterThan(0);
      expect(heard.provenance.sampleRate).toBe(16_000);
      expect(heard.bias).toBeUndefined(); // no bias passed, none claimed
      // `terms` is how many were applied, not which: a transcript says what changed, not what might have.
      expect(biased.bias).toEqual({ applied: 'decode', terms: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
