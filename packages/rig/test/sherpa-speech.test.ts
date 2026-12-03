/**
 * Speech on the sherpa runtime, on a fake engine: what it configures, whose voice speaks, how chunks reach a
 * listener, and what happens when the listener leaves.
 *
 * The addon is a peer dependency, so it is passed in, as the transcription provider's is, and CI needs no native
 * module.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, scoped } from 'effection';
import { createSherpaSpeech } from '../src/providers/sherpa-speech';
import type { SherpaSpeechModule } from '../src/providers/sherpa-speech';
import type { Attachment } from '@lloyal-labs/media';
import { Attachments } from '@lloyal-labs/lloyal-agents';
import { FileAttachmentStore } from '../../media/src/file-store';
import { createAudioIngress } from '../../media/src/audio-ingress';
import { pcmWav } from '../../media/test/fixtures/audio';

/** What a pocket bundle is made of: the model's seven files, the voice it speaks in and its licence. */
const POCKET = {
  lmFlow: 'lm_flow.onnx', lmMain: 'lm_main.onnx', encoder: 'encoder.onnx', decoder: 'decoder.onnx',
  textConditioner: 'text_conditioner.onnx', vocabJson: 'vocab.json', tokenScoresJson: 'token_scores.json',
  voice: 'voice.wav', licence: 'LICENSE',
};

/** A bundle on disk, as the resolver would have materialised it. */
function materialised(family: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sherpa-speech-'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, family, files }));
  for (const name of Object.values(files)) writeFileSync(join(dir, name), 'bytes');
  return dir;
}

interface Request {
  text: string;
  enableExternalBuffer?: boolean;
  generationConfig?: { referenceAudio?: Float32Array; referenceSampleRate?: number; extra?: Record<string, number | string> };
  onProgress?: (info: { samples: Float32Array; progress: number }) => number | boolean | void;
}

/** An engine that makes the chunks it is told to, one per turn of the event loop, and says what happened to it. */
function fakeEngine(opts: { chunks?: readonly number[]; fail?: Error } = {}) {
  const chunks = opts.chunks ?? [3, 2];
  const configs: unknown[] = [];
  const reads: unknown[][] = [];
  const requests: Request[] = [];
  const log: string[] = [];
  let made = 0;
  class Tts {
    readonly sampleRate = 24_000;
    constructor(config: unknown) { configs.push(config); }
    async generateAsync(request: Request): Promise<{ samples: Float32Array; sampleRate: number }> {
      requests.push(request);
      log.push(`start ${request.text}`);
      let total = 0;
      for (const size of chunks) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        made += 1;
        total += size;
        if (request.onProgress?.({ samples: new Float32Array(size).fill(made), progress: 0 }) === 0) {
          log.push(`stopped ${request.text}`);
          break;
        }
      }
      log.push(`settled ${request.text}`);
      if (opts.fail) throw opts.fail;
      return { samples: new Float32Array(total), sampleRate: 24_000 };
    }
  }
  const module: SherpaSpeechModule = {
    OfflineTts: Tts as unknown as SherpaSpeechModule['OfflineTts'],
    readWave: (...args: unknown[]) => {
      reads.push(args);
      return { samples: new Float32Array([reads.length]), sampleRate: 16_000 + reads.length };
    },
  };
  return { module, configs, reads, requests, log, made: () => made };
}

describe('speech on the sherpa runtime', () => {
  it('takes a pocket bundle as one whose flags name its seven model files, and reads its rate from the model', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine();

    const rate = await run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      return speech.sampleRate;
    });

    const config = engine.configs[0] as { model: { pocket: Record<string, string> } };
    expect(config.model.pocket).toEqual({
      lmFlow: join(dir, 'lm_flow.onnx'), lmMain: join(dir, 'lm_main.onnx'), encoder: join(dir, 'encoder.onnx'),
      decoder: join(dir, 'decoder.onnx'), textConditioner: join(dir, 'text_conditioner.onnx'),
      vocabJson: join(dir, 'vocab.json'), tokenScoresJson: join(dir, 'token_scores.json'),
    });
    expect(rate).toBe(24_000);
  });

  it('speaks in the bundle\'s own voice, and asks the engine for memory the runtime owns in both directions', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine();

    await run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      const heard = yield* speech.speak('hello');
      while (!(yield* heard.next()).done) { /* to the end */ }
    });

    // The addon hands back external buffers unless told otherwise, and Electron refuses one outright.
    expect(engine.reads).toEqual([[join(dir, 'voice.wav'), false]]);
    const request = engine.requests[0]!;
    expect(request.enableExternalBuffer).toBe(false);
    expect(request.generationConfig?.referenceAudio).toEqual(new Float32Array([1]));
    expect(request.generationConfig?.referenceSampleRate).toBe(16_001);
  });

  it('samples at the temperature the model\'s makers evaluate it at, which the engine\'s own default is not', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine();

    await run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      const heard = yield* speech.speak('hello');
      while (!(yield* heard.next()).done) { /* to the end */ }
    });

    expect(engine.requests[0]!.generationConfig?.extra).toEqual({ temperature: 0.3 });
  });

  it('hands over each chunk as it is made, and closes with how many samples were spoken', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine({ chunks: [3, 2, 4] });

    const seen = await run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      const heard = yield* speech.speak('hello');
      const sizes: number[] = [];
      let next = yield* heard.next();
      while (!next.done) {
        sizes.push(next.value.length);
        next = yield* heard.next();
      }
      return { sizes, closed: next.value };
    });

    expect(seen.sizes).toEqual([3, 2, 4]);
    expect(seen.closed).toEqual({ samples: 9 });
  });

  it('a developer\'s own recording, named by path, replaces the bundle\'s voice', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine();

    await run(function* () {
      yield* createSherpaSpeech(dir, { voice: { path: '/a/developer/voice.wav' } }, { load: () => engine.module });
    });

    expect(engine.reads).toEqual([['/a/developer/voice.wav', false]]);
  });

  it('a voice given to speak is a recording in the store, used for that utterance alone', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine();
    const store = new FileAttachmentStore(mkdtempSync(join(tmpdir(), 'sherpa-speech-store-')));
    const recording = await createAudioIngress(store).ingest(pcmWav());

    await run(function* () {
      yield* Attachments.set(store);
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      for (const voice of [recording as Attachment, undefined]) {
        const heard = yield* speech.speak('hello', voice);
        while (!(yield* heard.next()).done) { /* to the end */ }
      }
    });

    // The bundle's voice was read once at bind; the recording once, for its own utterance.
    expect(engine.reads).toHaveLength(2);
    expect(engine.reads[1]![1]).toBe(false);
    expect(engine.requests[0]!.generationConfig?.referenceAudio).toEqual(new Float32Array([2]));
    expect(engine.requests[1]!.generationConfig?.referenceAudio).toEqual(new Float32Array([1]));
  });

  it('a listener that leaves stops the engine at its next chunk, and the engine has settled before the leaving ends', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine({ chunks: [1, 1, 1, 1, 1, 1] });

    await run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      yield* scoped(function* () {
        const heard = yield* speech.speak('long');
        expect((yield* heard.next()).done).toBe(false);
      });
      engine.log.push('left');
    });

    expect(engine.log).toEqual(['start long', 'stopped long', 'settled long', 'left']);
    expect(engine.made()).toBe(2);
  });

  it('two utterances are spoken one after the other, in the order they were asked for', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine();

    await run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      const first = yield* speech.speak('one');
      const second = yield* speech.speak('two');
      while (!(yield* second.next()).done) { /* to the end */ }
      while (!(yield* first.next()).done) { /* to the end */ }
    });

    expect(engine.log).toEqual(['start one', 'settled one', 'start two', 'settled two']);
  });

  it('an engine that fails says so to the listener', async () => {
    const dir = materialised('pocket', POCKET);
    const engine = fakeEngine({ chunks: [1], fail: new Error('the engine fell over') });

    await expect(run(function* () {
      const speech = yield* createSherpaSpeech(dir, {}, { load: () => engine.module });
      const heard = yield* speech.speak('hello');
      while (!(yield* heard.next()).done) { /* to the end */ }
    })).rejects.toThrow(/the engine fell over/);
  });

  it('refuses a bundle whose family serves another service', async () => {
    const dir = materialised('whisper', { encoder: 'e.onnx', decoder: 'd.onnx', tokens: 't.txt' });
    await expect(run(function* () {
      return yield* createSherpaSpeech(dir, {}, { load: () => fakeEngine().module });
    })).rejects.toThrow(/a whisper bundle serves transcription, not speech/);
  });

  it('refuses a directory that is not a materialised bundle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sherpa-speech-none-'));
    await expect(run(function* () {
      return yield* createSherpaSpeech(dir, {}, { load: () => fakeEngine().module });
    })).rejects.toThrow(/not a materialised bundle/);
  });
});
