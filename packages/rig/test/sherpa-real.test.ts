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
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { run } from 'effection';
import { Attachments } from '../../agents/src';
import { FileAttachmentStore } from '../../media/src/file-store';
import { createAudioIngress } from '../../media/src/audio-ingress';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSherpaTranscriber } from '../src/providers/sherpa-transcription';

const bundle = process.env.LLOYAL_SHERPA_BUNDLE;
const wav = process.env.LLOYAL_SHERPA_WAV;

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
