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
 *
 * Listening live opts in with the detector's archive beside the transcription bundle and a recording of speech:
 *
 *   LLOYAL_SHERPA_BUNDLE=…/parakeet-tdt-0.6b-v2-int8 \
 *   LLOYAL_SHERPA_DETECTOR=…/silero-vad.tar.gz \
 *   LLOYAL_SHERPA_WAV=…/speech.wav \
 *   npx vitest run packages/rig/test/sherpa-real.test.ts
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { run } from 'effection';
import { Attachments } from '../../agents/src';
import { FileAttachmentStore } from '../../media/src/file-store';
import { createAudioIngress } from '../../media/src/audio-ingress';
import { decodePcmWav } from '../../media/src/audio';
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
const detectorBundle = process.env.LLOYAL_SHERPA_DETECTOR;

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

/** A recording's samples at the rate a live transcriber hears, with quiet before and after so its edges are real.
 *  Media owns the WAV layout and PCM widths; this helper only resamples its decoded mono samples. */
function at16k(wavBytes: Uint8Array): Float32Array {
  const { meta, samples } = decodePcmWav(wavBytes, { maxBytes: wavBytes.byteLength, maxDurationSeconds: 600, maxChannels: 2, maxSampleRate: 192_000 });
  const rate = meta.sampleRate;
  const spoken = Math.floor(samples.length * 16_000 / rate);
  const out = new Float32Array(16_000 + spoken + 16_000);
  for (let i = 0; i < spoken; i += 1) {
    const x = i * rate / 16_000;
    const a = Math.floor(x);
    out[16_000 + i] = (samples[a] ?? 0) * (1 - (x - a)) + (samples[a + 1] ?? samples[a] ?? 0) * (x - a);
  }
  return out;
}

describe.skipIf(!bundle || !wav || !detectorBundle)('the sherpa runtime listening live, with the real addon', () => {
  it('finds where a recording\'s speech starts and stops, and reads what was said between', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-real-live-'));
    try {
      const detector = await resolveModel({ projectRoot: dir, role: 'transcription.detector', spec: { path: detectorBundle! }, format: 'bundle' });
      const sound = at16k(new Uint8Array(readFileSync(wav!)));
      const heard = await run(function* () {
        const transcriber = yield* createSherpaTranscriber(bundle!, {}, {}, detector);
        const live = yield* transcriber.live!.listen();
        // As a microphone hands it over: a little at a time.
        const edges = [];
        for (let at = 0; at < sound.length; at += 2048) edges.push(...live.hear(sound.subarray(at, at + 2048)));
        const began = edges[0] as { speaking: true; startSample: number };
        const ended = edges.filter((edge) => !edge.speaking).at(-1) as { speaking: false; endSample: number };
        // A recording with a pause in it stops more than once; what was said runs to the last stop.
        const started = performance.now();
        const reading = yield* live.read(began.startSample, ended.endSample);
        return { began, ended, reading, ms: Math.round(performance.now() - started), seconds: sound.length / 16_000 };
      });
      expect(heard.began.speaking).toBe(true);
      // The recording has a second of quiet before its speech: the start is found near the end of that second.
      expect(heard.began.startSample).toBeGreaterThan(8_000);
      expect(heard.began.startSample).toBeLessThan(24_000);
      expect(heard.ended.endSample).toBeGreaterThan(heard.began.startSample);
      expect(heard.reading.text.length).toBeGreaterThan(0);
      process.stdout.write(`live: speech from ${heard.began.startSample} to ${heard.ended.endSample} of ${Math.round(heard.seconds * 16_000)}; read in ${heard.ms} ms: ${heard.reading.text}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
